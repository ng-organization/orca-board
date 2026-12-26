import ts from "typescript";
import {
  RULES_DEFINITION_FILE,
  SOURCE_PREFILTER_RE,
  createBarePython3Hit,
  deduplicateHits,
  isPathsModuleFile,
  scanLineForHardcodedLocations,
  type HardcodedLocationHit,
} from "./hardcoded-location-rules.ts";

const SPAWN_CALLEES = new Set([
  "spawn",
  "spawnSync",
  "execFile",
  "execFileSync",
  "exec",
  "execSync",
]);

const COMMAND_PROPERTY_NAMES = new Set(["bin", "command", "cmd"]);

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

function isStringLiteralPython3(node: ts.Node | undefined): boolean {
  if (node === undefined) return false;
  return (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === "python3";
}

function getPropertyNameText(name: ts.PropertyName): string | null {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)
    ? name.text
    : null;
}

function getCalleeName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function scanMultilineFragment(
  rawText: string,
  startPos: number,
  sf: ts.SourceFile,
  allowDefaultDirs: boolean,
  out: HardcodedLocationHit[],
): void {
  // 单独一个 "python3" 字面量常见于白名单或枚举值；真正的裸调由 checkDirectPython3Node 按调用上下文判断。
  const checkBarePython3 = rawText.trim() !== "python3";
  const parts = rawText.split(/\r?\n/u);
  const startLoc = getLineCol(sf, startPos);
  for (let i = 0; i < parts.length; i += 1) {
    const lineText = parts[i] ?? "";
    const lineNumber = startLoc.line + i;
    const colOffset = i === 0 ? startLoc.colOffset : 0;
    const hits = scanLineForHardcodedLocations(lineText, lineNumber, {
      allowDefaultDirs,
      checkBarePython3,
      checkEmbeddedJs: true,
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

function checkDirectPython3Node(sf: ts.SourceFile, node: ts.Node, out: HardcodedLocationHit[]): void {
  if (ts.isArrayLiteralExpression(node)) {
    const first = node.elements[0];
    if (isStringLiteralPython3(first) && first !== undefined) {
      const loc = getLineCol(sf, first.getStart(sf));
      out.push(createBarePython3Hit(loc.line, loc.colOffset + 2));
    }
    return;
  }

  if (ts.isCallExpression(node)) {
    const callee = getCalleeName(node.expression);
    const firstArg = node.arguments[0];
    if (callee !== null && SPAWN_CALLEES.has(callee) && isStringLiteralPython3(firstArg) && firstArg !== undefined) {
      const loc = getLineCol(sf, firstArg.getStart(sf));
      out.push(createBarePython3Hit(loc.line, loc.colOffset + 2));
    }
    return;
  }

  if (ts.isPropertyAssignment(node)) {
    const name = getPropertyNameText(node.name);
    if (name !== null && COMMAND_PROPERTY_NAMES.has(name) && isStringLiteralPython3(node.initializer)) {
      const loc = getLineCol(sf, node.initializer.getStart(sf));
      out.push(createBarePython3Hit(loc.line, loc.colOffset + 2));
    }
  }
}

/** 扫描 TS/JS 源码里的字符串字面量、模板字符串和直接调用 python3 的数组/调用/字段，忽略注释与正则。 */
export function scanSourceCodeForHardcodedLocations(
  file: string,
  content: string,
): readonly HardcodedLocationHit[] {
  if (!SOURCE_PREFILTER_RE.test(content)) return [];
  // 规则定义文件本身必须写出默认目录前缀表，仍照常检查其中的个人主目录与裸调 python3。
  const allowDefaultDirs = isPathsModuleFile(file) || file === RULES_DEFINITION_FILE;
  const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, resolveScriptKind(file));
  const hits: HardcodedLocationHit[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isRegularExpressionLiteral(node)) return;

    checkDirectPython3Node(sf, node, hits);

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const innerStart = node.getStart(sf) + 1;
      const innerEnd = node.getEnd() - 1;
      if (innerEnd > innerStart) {
        scanMultilineFragment(sf.text.slice(innerStart, innerEnd), innerStart, sf, allowDefaultDirs, hits);
      }
      return;
    }

    if (ts.isTemplateExpression(node)) {
      const innerStart = node.getStart(sf) + 1;
      const innerEnd = node.getEnd() - 1;
      if (innerEnd > innerStart) {
        const masked = maskTemplateExpressionsPreservingLayout(sf, node, innerStart, innerEnd);
        scanMultilineFragment(masked, innerStart, sf, allowDefaultDirs, hits);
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
