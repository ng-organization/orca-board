import ts from "typescript";
import { scanSingleLineSegment } from "./segment-scanner.ts";
import {
  getGlossaryMatcher,
  isPureAsciiTerm,
  maskPreservingNewlines,
  stripHtmlCommentsPreservingLayout,
  type CompiledGlossaryMatcher,
  type GlossaryViolation,
  type ParsedGlossary,
  type TextSpan,
} from "./types.ts";

const TECHNICAL_JSX_ATTRIBUTES = new Set<string>([
  "action", "as", "autoComplete", "class", "className", "d", "encType", "fill", "for", "href",
  "htmlFor", "id", "inputMode", "key", "method", "name", "points", "ref", "rel", "role",
  "src", "srcSet", "stroke", "target", "to", "transform", "type", "viewBox", "xmlns",
]);

const HUMAN_FACING_ARIA_ATTRIBUTES = new Set<string>([
  "aria-description", "aria-label", "aria-placeholder", "aria-roledescription", "aria-valuetext",
]);

const HUMAN_FACING_HTML_ATTRIBUTES = new Set<string>([
  "alt", "aria-description", "aria-label", "aria-placeholder",
  "aria-roledescription", "aria-valuetext", "label", "placeholder", "title",
]);

function maskJsStringEscapesPreservingOffsets(rawSlice: string): string {
  return rawSlice.replace(/\\(?:["'`\\bfnrtv0])/gu, "  ");
}

function resolveScriptKind(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (filePath.endsWith(".js")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function isTechnicalJsxAttributeName(attrName: string): boolean {
  if (TECHNICAL_JSX_ATTRIBUTES.has(attrName) || attrName.startsWith("data-")) {
    return true;
  }
  return attrName.startsWith("aria-") && !HUMAN_FACING_ARIA_ATTRIBUTES.has(attrName);
}

function isSkippedAstSubtree(node: ts.Node, sourceFile: ts.SourceFile): boolean {
  if (
    ts.isImportDeclaration(node) ||
    ts.isExportDeclaration(node) ||
    ts.isExternalModuleReference(node) ||
    ts.isImportTypeNode(node) ||
    ts.isTypeNode(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isInterfaceDeclaration(node)
  ) {
    return true;
  }
  if (ts.isJsxAttribute(node)) {
    const attrName = ts.isIdentifier(node.name) ? node.name.text : node.name.getText(sourceFile);
    if (isTechnicalJsxAttributeName(attrName)) return true;
  }
  if (ts.isCallExpression(node)) {
    const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
    const isRequireCall = ts.isIdentifier(node.expression) && node.expression.text === "require";
    if (isDynamicImport || isRequireCall) return true;
  }
  return false;
}

function prepareCodeSlice(
  params: {
    readonly content: string;
    readonly matcher: CompiledGlossaryMatcher;
    readonly sliceStart: number;
    readonly sliceEnd: number;
    readonly maskStringEscapes: boolean;
  },
): string | null {
  if (params.sliceEnd <= params.sliceStart) return null;
  const rawSlice = params.content.slice(params.sliceStart, params.sliceEnd);
  if (params.matcher.canPrefilterRawText && !params.matcher.mayContainAvoid(rawSlice, false)) {
    return null;
  }
  const prepared = params.maskStringEscapes
    ? maskJsStringEscapesPreservingOffsets(rawSlice)
    : rawSlice;
  return params.matcher.mayContainAvoid(prepared, false) ? prepared : null;
}

function scanCodeSourceSlice(params: {
  readonly file: string;
  readonly content: string;
  readonly sourceFile: ts.SourceFile;
  readonly glossary: ParsedGlossary;
  readonly matcher: CompiledGlossaryMatcher;
  readonly sliceStart: number;
  readonly sliceEnd: number;
  readonly maskStringEscapes: boolean;
  readonly out: GlossaryViolation[];
}): void {
  const prepared = prepareCodeSlice(params);
  if (prepared === null) return;

  let pos = 0;
  while (pos <= prepared.length) {
    const lfIndex = prepared.indexOf("\n", pos);
    const lineEnd = lfIndex === -1 ? prepared.length : lfIndex;
    const cleanEnd = lineEnd > pos && prepared[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
    const segment = prepared.slice(pos, cleanEnd);

    if (segment.trim().length > 0 && params.matcher.mayContainAvoid(segment, false)) {
      const lc = params.sourceFile.getLineAndCharacterOfPosition(params.sliceStart + pos);
      params.out.push(
        ...scanSingleLineSegment({
          file: params.file,
          lineNumber: lc.line + 1,
          columnOffset: lc.character,
          text: segment,
          glossary: params.glossary,
          allowStrikethroughMention: false,
          skipPureAsciiAvoid: false,
        }),
      );
    }
    if (lfIndex === -1) break;
    pos = lfIndex + 1;
  }
}

function sortByPosition(violations: GlossaryViolation[]): readonly GlossaryViolation[] {
  return violations.sort((a, b) => (a.line !== b.line ? a.line - b.line : a.column - b.column));
}

function extractTextSliceRange(
  node: ts.Node,
  parent: ts.Node | undefined,
  sourceFile: ts.SourceFile,
): { readonly start: number; readonly end: number; readonly maskEscapes: boolean } | null {
  if (ts.isJsxText(node)) {
    return { start: node.getFullStart(), end: node.getEnd(), maskEscapes: false };
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    const isObjectKey =
      parent !== undefined &&
      (ts.isPropertyAssignment(parent) ||
        ts.isPropertySignature(parent) ||
        ts.isMethodDeclaration(parent)) &&
      parent.name === node;
    if (isObjectKey && isPureAsciiTerm(node.text)) return null;
    return { start: node.getStart(sourceFile) + 1, end: node.getEnd() - 1, maskEscapes: true };
  }
  if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node)) {
    return { start: node.getStart(sourceFile) + 1, end: node.getEnd() - 2, maskEscapes: true };
  }
  if (ts.isTemplateTail(node)) {
    return { start: node.getStart(sourceFile) + 1, end: node.getEnd() - 1, maskEscapes: true };
  }
  return null;
}

export function scanCodeContent(
  file: string,
  content: string,
  glossary: ParsedGlossary,
): readonly GlossaryViolation[] {
  const matcher = getGlossaryMatcher(glossary);
  if (matcher.canPrefilterRawText && !matcher.mayContainAvoid(content, false)) {
    return [];
  }

  const sourceFile = ts.createSourceFile(
    file,
    content,
    ts.ScriptTarget.Latest,
    false,
    resolveScriptKind(file),
  );
  const rawViolations: GlossaryViolation[] = [];

  function visit(node: ts.Node, parent: ts.Node | undefined): void {
    if (isSkippedAstSubtree(node, sourceFile)) return;
    const range = extractTextSliceRange(node, parent, sourceFile);
    if (range !== null) {
      scanCodeSourceSlice({
        file,
        content,
        sourceFile,
        glossary,
        matcher,
        sliceStart: range.start,
        sliceEnd: range.end,
        maskStringEscapes: range.maskEscapes,
        out: rawViolations,
      });
      return;
    }
    ts.forEachChild(node, (child) => {
      visit(child, node);
    });
  }

  visit(sourceFile, undefined);
  return sortByPosition(rawViolations);
}

function maskHtmlTagKeepingHumanAttributes(tagText: string): string {
  const maskedBase = maskPreservingNewlines(tagText);
  const attrPattern = /\b([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
  const isMetaDescription =
    /^<\s*meta\b/iu.test(tagText) &&
    /\bname\s*=\s*(?:"description"|'description')/iu.test(tagText);

  const keepSpans: TextSpan[] = [];
  for (const match of tagText.matchAll(attrPattern)) {
    const rawAttrName = match[1]?.toLowerCase() ?? "";
    const isHumanAttr =
      HUMAN_FACING_HTML_ATTRIBUTES.has(rawAttrName) ||
      (isMetaDescription && rawAttrName === "content");
    if (!isHumanAttr) continue;

    const quoteChar = match[2] !== undefined ? '"' : "'";
    const valueText = match[2] ?? match[3] ?? "";
    const quoteOffset = match[0].indexOf(quoteChar);
    if (quoteOffset === -1 || valueText.length === 0) continue;

    const valueStart = match.index + quoteOffset + 1;
    keepSpans.push({ start: valueStart, end: valueStart + valueText.length });
  }
  if (keepSpans.length === 0) return maskedBase;

  let out = "";
  let cursor = 0;
  for (const span of keepSpans) {
    out += maskedBase.slice(cursor, span.start);
    out += tagText.slice(span.start, span.end);
    cursor = span.end;
  }
  return out + maskedBase.slice(cursor);
}

export function scanHtmlContent(
  file: string,
  rawContent: string,
  glossary: ParsedGlossary,
): readonly GlossaryViolation[] {
  const matcher = getGlossaryMatcher(glossary);
  if (matcher.canPrefilterRawText && !matcher.mayContainAvoid(rawContent, false)) {
    return [];
  }
  const withoutComments = stripHtmlCommentsPreservingLayout(rawContent);
  const violations: GlossaryViolation[] = [];

  for (const match of withoutComments.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/giu)) {
    const body = match[1] ?? "";
    if (body.trim().length === 0) continue;
    const bodyStart = match.index + match[0].indexOf(">") + 1;
    const prefixMasked = maskPreservingNewlines(withoutComments.slice(0, bodyStart));
    const suffixMasked = maskPreservingNewlines(withoutComments.slice(bodyStart + body.length));
    violations.push(
      ...scanCodeContent(`${file}.inline.tsx`, `${prefixMasked}${body}${suffixMasked}`, glossary).map(
        (v) => ({ ...v, file }),
      ),
    );
  }

  const visibleOnly = withoutComments
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, maskPreservingNewlines)
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, maskPreservingNewlines)
    .replace(/<[^>]+>/gu, maskHtmlTagKeepingHumanAttributes);

  const lines = visibleOnly.split(/\r?\n/u);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line === undefined) continue;
    violations.push(
      ...scanSingleLineSegment({
        file,
        lineNumber: idx + 1,
        columnOffset: 0,
        text: line,
        glossary,
        allowStrikethroughMention: false,
        skipPureAsciiAvoid: false,
      }),
    );
  }
  return sortByPosition(violations);
}
