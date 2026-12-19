import ts from "typescript";
import {
  TOKENS_FILE_REL,
  checkCssDeclaration,
  checkTailwindClassToken,
  isFontShorthandProperty,
  isFontSizeProperty,
  isSpacingProperty,
  type StyleTokenViolation,
} from "./style-tokens-css.ts";

const UNIT_LENGTH_RE =
  /(?:^|[\s(,+-])(?:\d+\.?\d*|\.\d+)(?:px|rem|em|pt|pc|cm|mm|in|vw|vh|vmin|vmax|ch|ex|%)\b/iu;
const LEADING_UNIT_RE =
  /^(?:px|rem|em|pt|pc|cm|mm|in|vw|vh|vmin|vmax|ch|ex|%)(?=$|[\s),;])/iu;
const STRING_HEX_COLOR_RE =
  /(?<![A-Za-z0-9_/?&-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![A-Za-z0-9_-])/gu;
const STRING_COLOR_FN_RE =
  /(?<![A-Za-z0-9_-])(?:rgba?|hsla?|hwb|oklab|oklch|lab|lch|color)\([^)]*\)/giu;
const TEMPLATE_PLACEHOLDER = "\u0001";

function camelToKebab(name: string): string {
  return name.startsWith("--") ? name : name.replace(/[A-Z]/gu, (ch) => `-${ch.toLowerCase()}`);
}

function getLine(sf: ts.SourceFile, pos: number, lineOffset: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1 + lineOffset;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) || ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) || ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isLogicalBinaryExpr(expr: ts.Expression): expr is ts.BinaryExpression {
  if (!ts.isBinaryExpression(expr)) return false;
  const kind = expr.operatorToken.kind;
  return kind === ts.SyntaxKind.QuestionQuestionToken || kind === ts.SyntaxKind.BarBarToken || kind === ts.SyntaxKind.AmpersandAmpersandToken;
}

function extractNumericLiteral(expr: ts.Expression): number | null {
  if (ts.isNumericLiteral(expr)) return Number(expr.text);
  if (
    ts.isPrefixUnaryExpression(expr) &&
    (expr.operator === ts.SyntaxKind.MinusToken || expr.operator === ts.SyntaxKind.PlusToken) &&
    ts.isNumericLiteral(expr.operand)
  ) {
    const val = Number(expr.operand.text);
    return expr.operator === ts.SyntaxKind.MinusToken ? -val : val;
  }
  return null;
}

function getPropertyNameText(name: ts.PropertyName): string | null {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name) ? name.text : null;
}

interface TsScanContext {
  readonly file: string;
  readonly sf: ts.SourceFile;
  readonly lineOffset: number;
  readonly checkedObjects: Set<ts.ObjectLiteralExpression>;
  readonly visitedStyleExprs: Set<ts.Expression>;
  readonly handledLiterals: Set<ts.Node>;
  readonly violations: StyleTokenViolation[];
}

function findVarInitializerInStatements(statements: ts.NodeArray<ts.Statement>, name: string): ts.Expression | null {
  for (const stmt of statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer !== undefined) return decl.initializer;
    }
  }
  return null;
}

function getScopeStatements(node: ts.Node): ts.NodeArray<ts.Statement> | null {
  return ts.isBlock(node) || ts.isSourceFile(node) || ts.isModuleBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)
    ? node.statements
    : null;
}

function resolveScopedInitializer(ident: ts.Identifier): ts.Expression | null {
  let current: ts.Node = ident.parent;
  for (;;) {
    const stmts = getScopeStatements(current);
    if (stmts !== null) {
      const found = findVarInitializerInStatements(stmts, ident.text);
      if (found !== null) return found;
    }
    if (ts.isFunctionLike(current) && current.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === ident.text)) return null;
    if (ts.isSourceFile(current)) return null;
    current = current.parent;
  }
}

function reportNumericStyleViolation(ctx: TsScanContext, line: number, cssProp: string, num: number): void {
  const raw = String(num);
  if (isFontSizeProperty(cssProp) || isFontShorthandProperty(cssProp)) {
    ctx.violations.push({ file: ctx.file, line, value: raw, message: `内联样式 "${cssProp}: ${raw}" 不能写数值字号；请改用 ${TOKENS_FILE_REL} 中的 var(--text-*) 或全局关键字。` });
  } else if (isSpacingProperty(cssProp) && num !== 0) {
    ctx.violations.push({ file: ctx.file, line, value: raw, message: `内联样式 "${cssProp}: ${raw}" 不能写非零数值间距；请改用 ${TOKENS_FILE_REL} 中的 var(--spacing)（或 var(--space-safe-*)）或 0。` });
  }
}

function checkTemplateStyleValue(ctx: TsScanContext, cssProp: string, expr: ts.TemplateExpression): void {
  if (!isFontSizeProperty(cssProp) && !isSpacingProperty(cssProp)) return;
  const hasSpanUnit = expr.templateSpans.some((span) => LEADING_UNIT_RE.test(span.literal.text) || UNIT_LENGTH_RE.test(span.literal.text));
  if (!UNIT_LENGTH_RE.test(expr.head.text) && !hasSpanUnit) return;
  const line = getLine(ctx.sf, expr.getStart(ctx.sf), ctx.lineOffset);
  const groupHint = isFontSizeProperty(cssProp) ? "var(--text-*)" : "var(--spacing) 或 var(--space-safe-*)";
  ctx.violations.push({ file: ctx.file, line, value: expr.getText(ctx.sf), message: `内联样式 "${cssProp}" 禁止拼接带单位字面长度；请改用 ${TOKENS_FILE_REL} 中的 ${groupHint}。` });
}

function checkStylePropValue(ctx: TsScanContext, cssProp: string, expr: ts.Expression): void {
  const inner = unwrapExpression(expr);
  const line = getLine(ctx.sf, inner.getStart(ctx.sf), ctx.lineOffset);
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
    ctx.handledLiterals.add(inner);
    ctx.violations.push(...checkCssDeclaration(ctx.file, line, cssProp, inner.text));
    return;
  }
  const num = extractNumericLiteral(inner);
  if (num !== null) {
    reportNumericStyleViolation(ctx, line, cssProp, num);
    return;
  }
  if (ts.isConditionalExpression(inner)) {
    checkStylePropValue(ctx, cssProp, inner.whenTrue);
    checkStylePropValue(ctx, cssProp, inner.whenFalse);
  } else if (isLogicalBinaryExpr(inner)) {
    checkStylePropValue(ctx, cssProp, inner.left);
    checkStylePropValue(ctx, cssProp, inner.right);
  } else if (ts.isTemplateExpression(inner)) {
    checkTemplateStyleValue(ctx, cssProp, inner);
  }
}

function checkStyleObjectLiteral(ctx: TsScanContext, obj: ts.ObjectLiteralExpression): void {
  if (ctx.checkedObjects.has(obj)) return;
  ctx.checkedObjects.add(obj);
  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) {
      checkStyleExpr(ctx, prop.expression);
      continue;
    }
    if (!ts.isPropertyAssignment(prop)) continue;
    const rawName = getPropertyNameText(prop.name);
    if (rawName === null) continue;
    const cssProp = camelToKebab(rawName);
    if (cssProp.startsWith("--")) {
      const init = unwrapExpression(prop.initializer);
      if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) ctx.handledLiterals.add(init);
      ctx.violations.push({ file: ctx.file, line: getLine(ctx.sf, prop.getStart(ctx.sf), ctx.lineOffset), value: cssProp, message: `内联样式禁止定义自定义属性 "${cssProp}"；请移到 ${TOKENS_FILE_REL}。` });
      continue;
    }
    checkStylePropValue(ctx, cssProp, prop.initializer);
  }
}

function checkStyleExpr(ctx: TsScanContext, expr: ts.Expression): void {
  const inner = unwrapExpression(expr);
  if (ctx.visitedStyleExprs.has(inner)) return;
  ctx.visitedStyleExprs.add(inner);
  if (ts.isObjectLiteralExpression(inner)) checkStyleObjectLiteral(ctx, inner);
  else if (ts.isConditionalExpression(inner)) {
    checkStyleExpr(ctx, inner.whenTrue);
    checkStyleExpr(ctx, inner.whenFalse);
  } else if (isLogicalBinaryExpr(inner)) {
    checkStyleExpr(ctx, inner.left);
    checkStyleExpr(ctx, inner.right);
  } else if (ts.isIdentifier(inner)) {
    const bound = resolveScopedInitializer(inner);
    if (bound !== null) checkStyleExpr(ctx, bound);
  }
}

function isStyleMemberAccess(node: ts.Expression): node is ts.PropertyAccessExpression {
  return ts.isPropertyAccessExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "style";
}

function checkDomStyleCallOrAssign(ctx: TsScanContext, node: ts.Node): void {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && isStyleMemberAccess(node.left)) {
    checkStylePropValue(ctx, camelToKebab(node.left.name.text), node.right);
    return;
  }
  if (!ts.isCallExpression(node) || !isStyleMemberAccess(node.expression) || node.expression.name.text !== "setProperty") return;
  const [propArg, valArg] = node.arguments;
  if (propArg === undefined || valArg === undefined || !ts.isStringLiteral(propArg)) return;
  ctx.handledLiterals.add(propArg);
  const cssProp = propArg.text.trim();
  if (cssProp.startsWith("--")) {
    ctx.violations.push({ file: ctx.file, line: getLine(ctx.sf, node.getStart(ctx.sf), ctx.lineOffset), value: cssProp, message: `禁止通过 style.setProperty 定义自定义属性 "${cssProp}"；请移到 ${TOKENS_FILE_REL}。` });
    return;
  }
  checkStylePropValue(ctx, cssProp.toLowerCase(), valArg);
}

function isModuleSpecifier(node: ts.Node): boolean {
  const parent: ts.Node = node.parent;
  if ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node) return true;
  return ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword && parent.arguments[0] === node;
}

function buildSyntheticTemplateText(sf: ts.SourceFile, expr: ts.TemplateExpression): string {
  let synthetic = expr.head.text;
  let prevEnd = expr.head.end;
  for (const span of expr.templateSpans) {
    const newlines = sf.text.slice(prevEnd, span.literal.getStart(sf)).split("\n").length - 1;
    synthetic += `${"\n".repeat(newlines)}${TEMPLATE_PLACEHOLDER}${span.literal.text}`;
    prevEnd = span.literal.end;
  }
  return synthetic;
}

function sanitizePlaceholderViolation(violation: StyleTokenViolation): StyleTokenViolation {
  if (!violation.value.includes(TEMPLATE_PLACEHOLDER) && !violation.message.includes(TEMPLATE_PLACEHOLDER)) return violation;
  return {
    ...violation,
    value: violation.value.replaceAll(TEMPLATE_PLACEHOLDER, "${...}"),
    message: violation.message.replaceAll(TEMPLATE_PLACEHOLDER, "${...}"),
  };
}

function findStringColorMatches(text: string): readonly { readonly value: string; readonly index: number }[] {
  const out: { readonly value: string; readonly index: number }[] = [];
  for (const m of text.matchAll(STRING_HEX_COLOR_RE)) out.push({ value: m[0], index: m.index });
  for (const m of text.matchAll(STRING_COLOR_FN_RE)) out.push({ value: m[0], index: m.index });
  return out;
}

function reportColorMatches(
  ctx: TsScanContext, baseLine: number, text: string, covered: readonly (readonly [number, number])[],
): void {
  for (const match of findStringColorMatches(text)) {
    if (covered.some(([start, end]) => match.index >= start && match.index < end)) continue;
    const extraLines = text.slice(0, match.index).split("\n").length - 1;
    const display = match.value.replaceAll(TEMPLATE_PLACEHOLDER, "${...}");
    ctx.violations.push({
      file: ctx.file, line: baseLine + extraLines, value: display,
      message: `代码字符串里禁止写颜色字面值 "${display}"；请改用 ${TOKENS_FILE_REL} 中的 --color-* 变量。`,
    });
  }
}

function scanStringText(ctx: TsScanContext, node: ts.Node, text: string): void {
  const baseLine = getLine(ctx.sf, node.getStart(ctx.sf), ctx.lineOffset);
  const covered: Array<readonly [number, number]> = [];
  for (const match of text.matchAll(/\S+/gu)) {
    const token = match[0];
    if (token === TEMPLATE_PLACEHOLDER) continue;
    const line = baseLine + (text.slice(0, match.index).split("\n").length - 1);
    const display = token.replaceAll(TEMPLATE_PLACEHOLDER, "${...}");
    const twViolations = checkTailwindClassToken(ctx.file, line, token, display);
    if (twViolations.length > 0) {
      covered.push([match.index, match.index + token.length]);
      for (const v of twViolations) ctx.violations.push(sanitizePlaceholderViolation(v));
    }
  }
  reportColorMatches(ctx, baseLine, text, covered);
}

function checkStringLiteralTokens(ctx: TsScanContext, node: ts.Node): void {
  if (ctx.handledLiterals.has(node)) return;
  if (ts.isTemplateExpression(node)) {
    scanStringText(ctx, node, buildSyntheticTemplateText(ctx.sf, node));
    return;
  }
  if (!ts.isStringLiteral(node) && !ts.isNoSubstitutionTemplateLiteral(node)) return;
  if (isModuleSpecifier(node)) return;
  scanStringText(ctx, node, node.text);
}

export function checkTsText(file: string, content: string, lineOffset = 0): readonly StyleTokenViolation[] {
  const scriptKind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, scriptKind);
  const ctx: TsScanContext = {
    file, sf, lineOffset,
    checkedObjects: new Set(), visitedStyleExprs: new Set(), handledLiterals: new Set(), violations: [],
  };
  const walkStyleTargets = (node: ts.Node): void => {
    if (
      ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && node.name.text === "style" &&
      node.initializer !== undefined && ts.isJsxExpression(node.initializer) && node.initializer.expression !== undefined
    ) {
      checkStyleExpr(ctx, node.initializer.expression);
    } else {
      checkDomStyleCallOrAssign(ctx, node);
    }
    ts.forEachChild(node, walkStyleTargets);
  };
  const walkStrings = (node: ts.Node): void => {
    checkStringLiteralTokens(ctx, node);
    ts.forEachChild(node, walkStrings);
  };
  walkStyleTargets(sf);
  walkStrings(sf);
  return ctx.violations;
}
