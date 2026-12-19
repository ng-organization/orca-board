import postcss, { type AtRule, type Declaration } from "postcss";
import valueParser, { type FunctionNode, type Node as ValueNode } from "postcss-value-parser";
import { classifyTailwindClassToken, countNewlines } from "../check-shared.ts";

export interface StyleTokenViolation {
  readonly file: string;
  readonly line: number;
  readonly value: string;
  readonly message: string;
}

export const TOKENS_FILE_REL = "apps/board/src/shared/tokens.css";

const GLOBAL_KEYWORDS: ReadonlySet<string> = new Set("inherit initial unset revert revert-layer".split(" "));
const COLOR_FUNCTIONS: ReadonlySet<string> = new Set("rgb rgba hsl hsla hwb lab lch oklab oklch color".split(" "));

// W3C CSS Color Module Level 4 全部 148 个命名颜色（不含放行的 transparent、currentColor）
const CSS_NAMED_COLORS: ReadonlySet<string> = new Set(
  (
    "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue " +
    "firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen " +
    "magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue " +
    "saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen"
  ).split(" "),
);

const NON_COLOR_IDENT_PROPS: ReadonlySet<string> = new Set(
  "font-family animation-name transition-property grid-area grid-template-areas counter-reset counter-increment counter-set will-change content".split(" "),
);
const FONT_SHORTHAND_PREFIX_KEYWORDS: ReadonlySet<string> = new Set(
  "normal italic oblique small-caps bold bolder lighter ultra-condensed extra-condensed condensed semi-condensed semi-expanded expanded extra-expanded ultra-expanded".split(" "),
);
const FONT_SIZE_KEYWORDS: ReadonlySet<string> = new Set(
  "xx-small x-small small medium large x-large xx-large xxx-large smaller larger".split(" "),
);
const FONT_SIZE_LENGTH_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|rem|em|pt|pc|cm|mm|in|q|ch|ex|cap|ic|lh|rlh|vw|vh|vi|vb|vmin|vmax|svw|svh|lvw|lvh|dvw|dvh|%)$/iu;
const SPACING_EXACT_PROPS: ReadonlySet<string> = new Set("padding margin gap row-gap column-gap grid-gap grid-row-gap grid-column-gap".split(" "));
const HEX_COLOR_WORD_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu;
const UNITLESS_ZERO_RE = /^[+-]?0(?:\.0+)?$/u;
const UNITLESS_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/u;
const ANGLE_UNIT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:deg|grad|rad|turn)$/iu;
const CALC_OPERATORS: ReadonlySet<string> = new Set(["+", "-", "*", "/"]);

export function isSpacingProperty(prop: string): boolean {
  return SPACING_EXACT_PROPS.has(prop) || prop.startsWith("padding-") || prop.startsWith("margin-");
}

export function isFontSizeProperty(prop: string): boolean {
  return prop === "font-size";
}

export function isFontShorthandProperty(prop: string): boolean {
  return prop === "font";
}

function significantNodes(nodes: readonly ValueNode[]): readonly ValueNode[] {
  return nodes.filter((node) => node.type !== "space" && node.type !== "comment");
}

function extractVarParts(fn: FunctionNode): { readonly name: string | null; readonly fallback: readonly ValueNode[] } {
  const nodes = significantNodes(fn.nodes);
  const first = nodes[0];
  if (first?.type !== "word" || !first.value.startsWith("--")) return { name: null, fallback: [] };
  const commaIdx = nodes.findIndex((n) => n.type === "div" && n.value === ",");
  return commaIdx === -1 ? { name: first.value, fallback: [] } : { name: first.value, fallback: nodes.slice(commaIdx + 1) };
}

function checkColorWordNode(file: string, line: number, prop: string, word: string, checkNamed: boolean, out: StyleTokenViolation[]): void {
  if (HEX_COLOR_WORD_RE.test(word)) {
    out.push({ file, line, value: word, message: `属性 "${prop}" 禁止写十六进制颜色 "${word}"；请改用 ${TOKENS_FILE_REL} 中的 --color-* 变量。` });
  } else if (checkNamed && CSS_NAMED_COLORS.has(word.toLowerCase())) {
    out.push({ file, line, value: word, message: `属性 "${prop}" 禁止写 CSS 颜色名 "${word}"；请改用 ${TOKENS_FILE_REL} 中的 --color-* 变量（仅放行 transparent、currentColor 与全局关键字）。` });
  }
}

function collectColorViolationsFromNodes(file: string, line: number, prop: string, nodes: readonly ValueNode[], out: StyleTokenViolation[]): void {
  const checkNamed = !NON_COLOR_IDENT_PROPS.has(prop);
  for (const node of nodes) {
    if (node.type === "word") {
      checkColorWordNode(file, line, prop, node.value, checkNamed, out);
      continue;
    }
    if (node.type !== "function") continue;
    const fn = node.value.toLowerCase();
    if (fn === "url") continue;
    if (COLOR_FUNCTIONS.has(fn)) {
      const raw = valueParser.stringify(node);
      out.push({ file, line, value: raw, message: `属性 "${prop}" 禁止写颜色函数 "${raw}"；请改用 ${TOKENS_FILE_REL} 中的 --color-* 变量（或 transparent / currentColor / 全局关键字）。` });
      continue;
    }
    collectColorViolationsFromNodes(file, line, prop, fn === "var" ? extractVarParts(node).fallback : node.nodes, out);
  }
}

function isAllowedFontSizeVarName(name: string): boolean {
  return name.startsWith("--text-") && name.length > "--text-".length;
}

function isAllowedSpacingVarName(name: string): boolean {
  return name === "--spacing" || (name.startsWith("--space-safe-") && name.length > "--space-safe-".length);
}

function isAllowedFontSizeNode(node: ValueNode): boolean {
  if (node.type === "word") return GLOBAL_KEYWORDS.has(node.value.toLowerCase());
  if (node.type !== "function" || node.value.toLowerCase() !== "var") return false;
  const parts = extractVarParts(node);
  if (parts.name === null || !isAllowedFontSizeVarName(parts.name)) return false;
  if (parts.fallback.length === 0) return true;
  const fb = parts.fallback[0];
  return parts.fallback.length === 1 && fb !== undefined && isAllowedFontSizeNode(fb);
}

function isLiteralFontSizeToken(token: ValueNode): boolean {
  if (token.type === "word") return FONT_SIZE_KEYWORDS.has(token.value.toLowerCase()) || FONT_SIZE_LENGTH_RE.test(token.value);
  return token.type === "function" && token.value.toLowerCase() !== "var";
}

function findDisallowedFontShorthandNode(tokens: readonly ValueNode[]): ValueNode | null {
  const slashIdx = tokens.findIndex((n) => n.type === "div" && n.value === "/");
  if (slashIdx > 0) {
    const sizeNode = tokens[slashIdx - 1];
    return sizeNode !== undefined && isAllowedFontSizeNode(sizeNode) ? null : (sizeNode ?? null);
  }
  const commaIdx = tokens.findIndex((n) => n.type === "div" && n.value === ",");
  return scanFontShorthandHead(commaIdx === -1 ? tokens : tokens.slice(0, commaIdx));
}

function isObliqueAnglePair(tokens: readonly ValueNode[], idx: number): boolean {
  const token = tokens[idx];
  const next = tokens[idx + 1];
  return token?.type === "word" && token.value.toLowerCase() === "oblique" && next?.type === "word" && ANGLE_UNIT_RE.test(next.value);
}

function isAllowedNonSizeShorthandVar(fn: FunctionNode): boolean {
  const parts = extractVarParts(fn);
  if (parts.name === null || parts.name.startsWith("--font-size-")) return false;
  return parts.fallback.every((fb) => !isLiteralFontSizeToken(fb) && (fb.type !== "function" || fb.value.toLowerCase() !== "var" || isAllowedNonSizeShorthandVar(fb)));
}

function classifyFontHeadToken(token: ValueNode): "bad" | "var" | "other" {
  if (isLiteralFontSizeToken(token)) return "bad";
  if (token.type !== "function" || token.value.toLowerCase() !== "var") return "other";
  const parts = extractVarParts(token);
  if (parts.name === null || parts.name.startsWith("--font-size-")) return "bad";
  if (isAllowedFontSizeVarName(parts.name)) return isAllowedFontSizeNode(token) ? "var" : "bad";
  return isAllowedNonSizeShorthandVar(token) ? "other" : "bad";
}

function locateNonPrefixFontToken(tokens: readonly ValueNode[]): ValueNode | null {
  for (const token of tokens) {
    if (token.type !== "word") return token;
    if (!FONT_SHORTHAND_PREFIX_KEYWORDS.has(token.value.toLowerCase()) && !UNITLESS_NUMBER_RE.test(token.value)) return token;
  }
  return tokens[0] ?? null;
}

function scanFontShorthandHead(tokens: readonly ValueNode[]): ValueNode | null {
  let hasAllowedVar = false;
  for (let idx = 0; idx < tokens.length; idx += 1) {
    if (isObliqueAnglePair(tokens, idx)) {
      idx += 1;
      continue;
    }
    const token = tokens[idx];
    if (token === undefined) break;
    const kind = classifyFontHeadToken(token);
    if (kind === "bad") return token;
    if (kind === "var") hasAllowedVar = true;
  }
  return hasAllowedVar ? null : locateNonPrefixFontToken(tokens);
}

function checkFontDeclaration(file: string, line: number, prop: string, rawValue: string, tokens: readonly ValueNode[], out: StyleTokenViolation[]): void {
  const only = tokens[0];
  if (tokens.length === 1 && only !== undefined && isAllowedFontSizeNode(only)) return;
  if (prop === "font-size") {
    out.push({ file, line, value: rawValue, message: `属性 "font-size" 禁止写 "${rawValue}"；请改用 ${TOKENS_FILE_REL} 中的 var(--text-*) 或全局关键字（inherit / initial / unset / revert）。` });
    return;
  }
  const badNode = findDisallowedFontShorthandNode(tokens);
  if (badNode === null) return;
  const badValue = valueParser.stringify(badNode);
  out.push({ file, line, value: badValue, message: `属性 "font" 简写里的字号 "${badValue}" 不合法；请改用 ${TOKENS_FILE_REL} 中的 var(--text-*) 或全局关键字（如 font: inherit）。` });
}

function formatSpacingHint(badNode: ValueNode): string {
  if (badNode.type === "function" && badNode.value.toLowerCase() === "env") {
    return `env() 这类请放进取值表 ${TOKENS_FILE_REL}（如 --space-safe-*）再通过 var(--space-safe-*) 引用`;
  }
  return `请改用 ${TOKENS_FILE_REL} 中的 var(--spacing)（或安全区 var(--space-safe-*)）、0、auto、全局关键字，或只含这些与无单位系数的 calc()`;
}

function isAllowedCalcWord(word: string): boolean {
  const lower = word.toLowerCase();
  return CALC_OPERATORS.has(lower) || lower === "auto" || UNITLESS_NUMBER_RE.test(word);
}

function validateCalcNode(node: ValueNode): ValueNode | null {
  if (node.type === "div") return node.value === "/" ? null : node;
  if (node.type === "word") return isAllowedCalcWord(node.value) ? null : node;
  return node.type === "function" ? validateCalcFunctionNode(node) : node;
}

function findDisallowedCalcNode(nodes: readonly ValueNode[], owner: FunctionNode): ValueNode | null {
  const sig = significantNodes(nodes);
  if (sig.length === 0) return owner;
  for (const node of sig) {
    const bad = validateCalcNode(node);
    if (bad !== null) return bad;
  }
  return null;
}

function validateCalcFunctionNode(fn: FunctionNode): ValueNode | null {
  const name = fn.value.toLowerCase();
  if (name === "calc" || name === "") return findDisallowedCalcNode(fn.nodes, fn);
  return name === "var" ? validateSpacingVarFunction(fn) : fn;
}

function validateSpacingVarFunction(fn: FunctionNode): ValueNode | null {
  const parts = extractVarParts(fn);
  return parts.name === null || !isAllowedSpacingVarName(parts.name) ? fn : findDisallowedSpacingToken(parts.fallback);
}

function validateSpacingSingleToken(token: ValueNode): ValueNode | null {
  if (token.type === "word") return token.value.toLowerCase() === "auto" || UNITLESS_ZERO_RE.test(token.value) ? null : token;
  if (token.type !== "function") return token;
  const name = token.value.toLowerCase();
  if (name === "var") return validateSpacingVarFunction(token);
  return name === "calc" ? findDisallowedCalcNode(token.nodes, token) : token;
}

function findDisallowedSpacingToken(tokens: readonly ValueNode[]): ValueNode | null {
  for (const token of tokens) {
    const bad = validateSpacingSingleToken(token);
    if (bad !== null) return bad;
  }
  return null;
}

function checkSpacingDeclaration(file: string, line: number, prop: string, tokens: readonly ValueNode[], out: StyleTokenViolation[]): void {
  const only = tokens[0];
  if (tokens.length === 1 && only?.type === "word" && GLOBAL_KEYWORDS.has(only.value.toLowerCase())) return;
  for (const token of tokens) {
    const bad = validateSpacingSingleToken(token);
    if (bad === null) continue;
    const raw = valueParser.stringify(bad);
    out.push({ file, line, value: raw, message: `间距属性 "${prop}" 禁止写 "${raw}"；${formatSpacingHint(bad)}。` });
  }
}

export function checkCssDeclaration(file: string, line: number, rawProp: string, rawValue: string): readonly StyleTokenViolation[] {
  const prop = rawProp.trim().toLowerCase();
  const value = rawValue.trim();
  if (prop.startsWith("--")) {
    return [{ file, line, value: `${prop}: ${value}`, message: `禁止在取值表以外定义自定义属性 "${prop}"；请移到 ${TOKENS_FILE_REL}（颜色用 --color-*，字号用 --text-*，间距用 --spacing 或 --space-safe-*）。` }];
  }
  const violations: StyleTokenViolation[] = [];
  const parsed = valueParser(value);
  collectColorViolationsFromNodes(file, line, prop, parsed.nodes, violations);
  const tokens = significantNodes(parsed.nodes);
  if (isFontSizeProperty(prop) || isFontShorthandProperty(prop)) {
    checkFontDeclaration(file, line, prop, value, tokens, violations);
  } else if (isSpacingProperty(prop)) {
    checkSpacingDeclaration(file, line, prop, tokens, violations);
  }
  return violations;
}

export function checkTailwindClassToken(
  file: string, line: number, rawToken: string, displayToken = rawToken,
): readonly StyleTokenViolation[] {
  const issue = classifyTailwindClassToken(rawToken);
  if (issue === null) return [];
  switch (issue.kind) {
    case "arbitrary-prop":
      return checkCssDeclaration(file, line, issue.prop, issue.value);
    case "arbitrary-value":
      return [{ file, line, value: displayToken, message: `Tailwind 类名 "${displayToken}" 禁止使用方括号任意值；请改用 ${TOKENS_FILE_REL} 中的主题记号或 CSS 变量圆括号语法（如 w-(--size-*)）。` }];
    case "disallowed-spacing":
      return [{ file, line, value: displayToken, message: `Tailwind 间距类 "${displayToken}" 不在允许的倍数档位（0、px、0.5、1、1.5、2、3、4、6、8 或 auto）内（ADR 0025 约束 2）。` }];
  }
}

export function checkTailwindClassList(file: string, text: string, baseLine: number): readonly StyleTokenViolation[] {
  const violations: StyleTokenViolation[] = [];
  for (const match of text.matchAll(/\S+/gu)) {
    violations.push(...checkTailwindClassToken(file, baseLine + countNewlines(text, match.index), match[0]));
  }
  return violations;
}

function stripApplyComments(atRule: AtRule): string {
  const rawParams = atRule.raws.params?.raw ?? atRule.params;
  return rawParams.replace(/\/\*[\s\S]*?\*\//gu, (m) => {
    const newlines = countNewlines(m);
    return newlines === 0 ? " " : "\n".repeat(newlines);
  });
}

export function checkCssText(file: string, cssText: string, lineOffset = 0): readonly StyleTokenViolation[] {
  const violations: StyleTokenViolation[] = [];
  const root = postcss.parse(cssText, { from: file });
  root.walkDecls((decl: Declaration) => {
    violations.push(...checkCssDeclaration(file, (decl.source?.start?.line ?? 1) + lineOffset, decl.prop, decl.value));
  });
  root.walkAtRules(/^apply$/iu, (atRule: AtRule) => {
    const baseLine = (atRule.source?.start?.line ?? 1) + lineOffset + countNewlines(atRule.raws.afterName ?? "");
    violations.push(...checkTailwindClassList(file, stripApplyComments(atRule), baseLine));
  });
  return violations;
}
