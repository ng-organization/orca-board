import ts from "typescript";
import { ALLOWED_LOCAL_BIN_NAMES } from "./external-script-paths.ts";
import {
  LOCAL_BIN_ALLOWLIST_FILE,
  PYTHON3_RULES_FILES,
  RULES_DEFINITION_FILE,
  SOURCE_PREFILTER_RE,
  createJoinedLocalBinHit,
  deduplicateHits,
  isPathsModuleFile,
  scanLineForHardcodedLocations,
  type HardcodedLocationHit,
} from "./hardcoded-location-rules.ts";

const PATH_JOIN_CALLEES = new Set(["join", "resolve"]);
const KEPT_TEMPLATE_ENV_RE = /^(?:HOME|XDG_[A-Z]+_HOME)$/u;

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

/** 纯数据查表集合（如 `new Set(["git", "sh", "python3"])`）不是执行调用，放过其中的 python3。 */
function isInsideNewSetLiteral(node: ts.Node): boolean {
  const { parent } = node;
  if (!ts.isArrayLiteralExpression(parent)) return false;
  const grandParent = parent.parent;
  return (
    ts.isNewExpression(grandParent) &&
    ts.isIdentifier(grandParent.expression) &&
    grandParent.expression.text === "Set"
  );
}

interface ScanFragmentOptions {
  readonly allowDefaultDirs: boolean;
  readonly allowLocalBin: boolean;
  readonly checkBarePython3: boolean;
}

function scanMultilineFragment(
  rawText: string,
  startPos: number,
  sf: ts.SourceFile,
  options: ScanFragmentOptions,
  out: HardcodedLocationHit[],
): void {
  const parts = rawText.split(/\r?\n/u);
  const startLoc = getLineCol(sf, startPos);
  for (let i = 0; i < parts.length; i += 1) {
    const lineText = parts[i] ?? "";
    const lineNumber = startLoc.line + i;
    const colOffset = i === 0 ? startLoc.colOffset : 0;
    const hits = scanLineForHardcodedLocations(lineText, lineNumber, {
      allowDefaultDirs: options.allowDefaultDirs,
      allowLocalBin: options.allowLocalBin,
      allowRelativeLocalBin: true,
      checkBarePython3: options.checkBarePython3,
      colOffset,
    });
    out.push(...hits);
  }
}

function maskPreservingNewlines(text: string): string {
  return text.replace(/[^\r\n]/gu, "x");
}

function maskTemplateExpressionsPreservingLayout(
  sf: ts.SourceFile,
  node: ts.TemplateExpression,
  innerStart: number,
  innerEnd: number,
): string {
  const raw = sf.text.slice(innerStart, innerEnd);
  let cursor = 0;
  let out = "";
  for (const span of node.templateSpans) {
    const fullExprStart = span.expression.pos;
    const exprEnd = span.literal.getStart(sf);
    const fullInner = sf.text.slice(fullExprStart, exprEnd).trim();
    if (KEPT_TEMPLATE_ENV_RE.test(fullInner)) continue;
    // 用 expression.pos 和 literal.getStart，才能一并遮住插值里的前导和尾随注释；同时保留换行，不破坏后续行/列偏移。
    const relOpen = Math.max(cursor, fullExprStart - 2 - innerStart);
    const relClose = Math.min(raw.length, exprEnd + 1 - innerStart);
    if (relClose <= relOpen) continue;
    out += raw.slice(cursor, relOpen);
    out += maskPreservingNewlines(raw.slice(relOpen, relClose));
    cursor = relClose;
  }
  return out + raw.slice(cursor);
}

function trimSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/gu, "");
}

/** 检测 `join(homeDir, ".local", "bin", "tool")` 与 `join(homeDir, ".local/bin", expr)` 这类分参拼接。 */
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

/** 扫描 TS/JS 源码里的字符串字面量、模板字符串和路径分参拼接，忽略注释、正则与 import/export。 */
export function scanSourceCodeForHardcodedLocations(
  file: string,
  content: string,
): readonly HardcodedLocationHit[] {
  if (!SOURCE_PREFILTER_RE.test(content)) return [];
  // 规则定义与放行表文件本身必须写出对应字面量，仍照常检查其中其他类别的违规。
  const allowDefaultDirs = isPathsModuleFile(file) || file === RULES_DEFINITION_FILE;
  const allowLocalBin = file === LOCAL_BIN_ALLOWLIST_FILE || file === RULES_DEFINITION_FILE;
  const allowBarePython3 = PYTHON3_RULES_FILES.has(file);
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
        scanMultilineFragment(
          sf.text.slice(innerStart, innerEnd),
          innerStart,
          sf,
          {
            allowDefaultDirs,
            allowLocalBin,
            checkBarePython3: !allowBarePython3 && !isInsideNewSetLiteral(node),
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
        const masked = maskTemplateExpressionsPreservingLayout(sf, node, innerStart, innerEnd);
        scanMultilineFragment(
          masked,
          innerStart,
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
