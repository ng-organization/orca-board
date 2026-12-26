import ts from "typescript";
import { ALLOWED_LOCAL_BIN_NAMES } from "./external-script-paths.ts";
import {
  LOCAL_BIN_ALLOWLIST_FILE,
  RULES_DEFINITION_FILE,
  SOURCE_PREFILTER_RE,
  createJoinedLocalBinHit,
  deduplicateHits,
  isPathsModuleFile,
  isPython3AllowedFile,
  scanLineForHardcodedLocations,
  type HardcodedLocationHit,
} from "./hardcoded-location-rules.ts";

const PATH_JOIN_CALLEES = new Set(["join", "resolve"]);
const KEPT_TEMPLATE_ENV_RE = /^(?:HOME|XDG_[A-Z]+_HOME)$/u;
const HEX_DIGIT_RE = /^[0-9a-fA-F]+$/u;
const OCTAL_DIGIT_RE = /^[0-7]$/u;
const DECIMAL_DIGIT_RE = /^[0-9]$/u;
const DECODED_LINE_BREAK_RE = /\r\n|\r|\n|\u2028|\u2029/gu;

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

interface DecodedBuffer {
  text: string;
  readonly offsets: number[];
}

interface EscapeResult {
  readonly value: string;
  readonly consumed: number;
}

function resolveScriptKind(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".js") || file.endsWith(".mjs") || file.endsWith(".cjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function getLineCol(sf: ts.SourceFile, pos: number): { readonly line: number; readonly colOffset: number } {
  const lc = sf.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, colOffset: lc.character };
}

function getStaticStringText(node: ts.Node | undefined): string | null {
  if (node === undefined) return null;
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : null;
}

function getCalleeName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function isStandalonePython3InNewSet(node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral): boolean {
  if (node.text !== "python3") return false;
  const { parent } = node;
  if (!ts.isArrayLiteralExpression(parent)) return false;
  const grandParent = parent.parent;
  return (
    ts.isNewExpression(grandParent) &&
    ts.isIdentifier(grandParent.expression) &&
    grandParent.expression.text === "Set"
  );
}

function appendMapped(out: DecodedBuffer, value: string, rawPos: number): void {
  if (value.length === 0) return;
  out.text += value;
  for (let i = 0; i < value.length; i += 1) {
    out.offsets.push(rawPos);
  }
}

function appendRawSlice(out: DecodedBuffer, rawText: string, start: number, end: number): void {
  for (let i = start; i < end; i += 1) {
    out.text += rawText[i] ?? "";
    out.offsets.push(i);
  }
}

function parseFixedHexEscape(
  rawText: string,
  escapeStart: number,
  end: number,
  digits: number,
): EscapeResult | null {
  const hexEnd = escapeStart + 2 + digits;
  if (hexEnd > end) return null;
  const hex = rawText.slice(escapeStart + 2, hexEnd);
  if (!HEX_DIGIT_RE.test(hex)) return null;
  return { value: String.fromCharCode(Number.parseInt(hex, 16)), consumed: 2 + digits };
}

function parseCodePointEscape(rawText: string, escapeStart: number, end: number): EscapeResult | null {
  if (rawText[escapeStart + 2] !== "{") return null;
  const close = rawText.indexOf("}", escapeStart + 3);
  if (close < 0 || close >= end) return null;
  const hex = rawText.slice(escapeStart + 3, close);
  if (hex.length === 0 || !HEX_DIGIT_RE.test(hex)) return null;
  const codePoint = Number.parseInt(hex, 16);
  if (codePoint > 0x10ffff) return null;
  return { value: String.fromCodePoint(codePoint), consumed: close - escapeStart + 1 };
}

function parseOctalEscape(rawText: string, escapeStart: number, end: number): EscapeResult | null {
  const first = rawText[escapeStart + 1] ?? "";
  if (!OCTAL_DIGIT_RE.test(first)) return null;
  const maxDigits = first <= "3" ? 3 : 2;
  let count = 1;
  while (
    count < maxDigits &&
    escapeStart + 1 + count < end &&
    OCTAL_DIGIT_RE.test(rawText[escapeStart + 1 + count] ?? "")
  ) {
    count += 1;
  }
  const octal = rawText.slice(escapeStart + 1, escapeStart + 1 + count);
  return { value: String.fromCharCode(Number.parseInt(octal, 8)), consumed: 1 + count };
}

function decodeEscapeSequence(
  rawText: string,
  pos: number,
  end: number,
  isTemplate: boolean,
): EscapeResult {
  const next = rawText[pos + 1];
  if (next === undefined || pos + 1 >= end) return { value: "\\", consumed: 1 };
  if (next === "\r") {
    const consumed = pos + 2 < end && rawText[pos + 2] === "\n" ? 3 : 2;
    return { value: "", consumed };
  }
  if (next === "\n" || next === "\u2028" || next === "\u2029") return { value: "", consumed: 2 };
  const simple = SIMPLE_ESCAPES[next];
  if (simple !== undefined) return { value: simple, consumed: 2 };
  if (next === "x") return parseFixedHexEscape(rawText, pos, end, 2) ?? { value: next, consumed: 2 };
  if (next === "u") {
    return (
      parseCodePointEscape(rawText, pos, end) ??
      parseFixedHexEscape(rawText, pos, end, 4) ?? { value: next, consumed: 2 }
    );
  }
  if (next === "0" && (pos + 2 >= end || !DECIMAL_DIGIT_RE.test(rawText[pos + 2] ?? ""))) {
    return { value: "\0", consumed: 2 };
  }
  if (!isTemplate) {
    const octal = parseOctalEscape(rawText, pos, end);
    if (octal !== null) return octal;
  }
  return { value: next, consumed: 2 };
}

function decodeRawRange(
  rawText: string,
  start: number,
  end: number,
  isTemplate: boolean,
  out: DecodedBuffer,
): void {
  let i = start;
  while (i < end) {
    const ch = rawText[i] ?? "";
    if (ch === "\\") {
      const result = decodeEscapeSequence(rawText, i, end, isTemplate);
      appendMapped(out, result.value, i);
      i += result.consumed;
      continue;
    }
    if (isTemplate && ch === "\r") {
      appendMapped(out, "\n", i);
      i += i + 1 < end && rawText[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    appendMapped(out, ch, i);
    i += 1;
  }
}

function appendTemplateInterpolation(
  sf: ts.SourceFile,
  span: ts.TemplateSpan,
  out: DecodedBuffer,
): void {
  const fullExprStart = span.expression.pos;
  const exprEnd = span.literal.getStart(sf);
  const fullInner = sf.text.slice(fullExprStart, exprEnd).trim();
  const relOpen = fullExprStart - 2;
  const relClose = exprEnd + 1;
  if (KEPT_TEMPLATE_ENV_RE.test(fullInner)) {
    appendRawSlice(out, sf.text, relOpen, relClose);
    return;
  }
  for (let i = relOpen; i < relClose; i += 1) {
    const ch = sf.text[i] ?? "";
    out.text += ch === "\r" || ch === "\n" ? ch : "x";
    out.offsets.push(i);
  }
}

function decodeTemplateExpression(sf: ts.SourceFile, node: ts.TemplateExpression): DecodedBuffer {
  const out: DecodedBuffer = { text: "", offsets: [] };
  const headStart = node.head.getStart(sf) + 1;
  const headEnd = node.head.getEnd() - 2;
  if (headEnd > headStart) decodeRawRange(sf.text, headStart, headEnd, true, out);
  for (const span of node.templateSpans) {
    appendTemplateInterpolation(sf, span, out);
    const litStart = span.literal.getStart(sf) + 1;
    const litEnd = span.literal.getEnd() - (ts.isTemplateMiddle(span.literal) ? 2 : 1);
    if (litEnd > litStart) decodeRawRange(sf.text, litStart, litEnd, true, out);
  }
  out.offsets.push(node.getEnd() - 1);
  return out;
}

function splitDecodedLines(decoded: string): readonly { readonly text: string; readonly start: number }[] {
  const lines: { text: string; start: number }[] = [];
  DECODED_LINE_BREAK_RE.lastIndex = 0;
  let cursor = 0;
  for (const match of decoded.matchAll(DECODED_LINE_BREAK_RE)) {
    lines.push({ text: decoded.slice(cursor, match.index), start: cursor });
    cursor = match.index + match[0].length;
  }
  lines.push({ text: decoded.slice(cursor), start: cursor });
  return lines;
}

interface ScanFragmentOptions {
  readonly allowDefaultDirs: boolean;
  readonly allowLocalBin: boolean;
  readonly checkBarePython3: boolean;
}

function scanDecodedBuffer(
  buffer: DecodedBuffer,
  sf: ts.SourceFile,
  options: ScanFragmentOptions,
  out: HardcodedLocationHit[],
): void {
  const segments = splitDecodedLines(buffer.text);
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment === undefined) continue;
    const hits = scanLineForHardcodedLocations(segment.text, 1, {
      allowDefaultDirs: options.allowDefaultDirs,
      allowLocalBin: options.allowLocalBin,
      allowRelativeLocalBin: true,
      checkBarePython3: options.checkBarePython3,
      preserveShebang: i === 0,
      colOffset: 0,
    });
    for (const hit of hits) {
      const decodedIdx = segment.start + hit.column - 1;
      const rawPos = buffer.offsets[decodedIdx] ?? buffer.offsets.at(-1) ?? 0;
      const loc = getLineCol(sf, rawPos);
      out.push({ ...hit, line: loc.line, column: loc.colOffset + 1 });
    }
  }
}

function trimSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/gu, "");
}

function checkJoinLocalBinNode(sf: ts.SourceFile, node: ts.CallExpression, out: HardcodedLocationHit[]): void {
  const callee = getCalleeName(node.expression);
  if (callee === null || !PATH_JOIN_CALLEES.has(callee)) return;
  const args = node.arguments;
  for (let i = 0; i < args.length; i += 1) {
    const current = getStaticStringText(args[i]);
    if (current === null) continue;
    const seg = trimSlashes(current);
    let programIndex = -1;
    if (seg === ".local" && trimSlashes(getStaticStringText(args[i + 1]) ?? "") === "bin") {
      programIndex = i + 2;
    } else if (seg === ".local/bin") {
      programIndex = i + 1;
    }
    if (programIndex < 0 || programIndex >= args.length) continue;
    const programArg = args[programIndex];
    if (programArg === undefined) continue;
    const programText = getStaticStringText(programArg);
    const isExactAllowed =
      programText !== null &&
      programIndex === args.length - 1 &&
      ALLOWED_LOCAL_BIN_NAMES.has(programText);
    if (isExactAllowed) continue;
    const loc = getLineCol(sf, programArg.getStart(sf));
    out.push(createJoinedLocalBinHit(loc.line, loc.colOffset + 1, programText ?? programArg.getText(sf)));
    return;
  }
}

export function scanSourceCodeForHardcodedLocations(
  file: string,
  content: string,
): readonly HardcodedLocationHit[] {
  if (!SOURCE_PREFILTER_RE.test(content)) return [];
  const allowDefaultDirs = isPathsModuleFile(file) || file === RULES_DEFINITION_FILE;
  const allowLocalBin = file === LOCAL_BIN_ALLOWLIST_FILE || file === RULES_DEFINITION_FILE;
  const allowBarePython3 = isPython3AllowedFile(file);
  const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, resolveScriptKind(file));
  const hits: HardcodedLocationHit[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isRegularExpressionLiteral(node)) return;

    if (!allowLocalBin && ts.isCallExpression(node)) {
      checkJoinLocalBinNode(sf, node, hits);
    }

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const innerStart = node.getStart(sf) + 1;
      const innerEnd = node.getEnd() - 1;
      if (innerEnd > innerStart) {
        const buffer: DecodedBuffer = { text: "", offsets: [] };
        decodeRawRange(sf.text, innerStart, innerEnd, ts.isNoSubstitutionTemplateLiteral(node), buffer);
        buffer.offsets.push(innerEnd);
        scanDecodedBuffer(
          buffer,
          sf,
          {
            allowDefaultDirs,
            allowLocalBin,
            checkBarePython3: !allowBarePython3 && !isStandalonePython3InNewSet(node),
          },
          hits,
        );
      }
      return;
    }

    if (ts.isTemplateExpression(node)) {
      const innerStart = node.getStart(sf) + 1;
      const innerEnd = node.getEnd() - 1;
      if (innerEnd > innerStart) {
        scanDecodedBuffer(
          decodeTemplateExpression(sf, node),
          sf,
          {
            allowDefaultDirs,
            allowLocalBin,
            checkBarePython3: !allowBarePython3,
          },
          hits,
        );
      }
      for (const span of node.templateSpans) {
        visit(span.expression);
      }
      return;
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return deduplicateHits(hits);
}
