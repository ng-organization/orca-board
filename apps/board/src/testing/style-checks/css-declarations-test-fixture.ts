import { NAMED_COLOR_NAMES } from "./color-contrast-test-fixture.ts";

/**
 * Small CSS reader for value checks: finds declarations (with the enclosing at-rules and
 * selector) and judges single values against the "values only from the token table" rules.
 */
interface CssDeclaration {
  readonly property: string;
  readonly value: string;
  readonly line: number;
  readonly selector: string;
  readonly atRules: readonly string[];
}

interface CssAtRule {
  readonly prelude: string;
  readonly line: number;
}

export interface CssParseResult {
  readonly declarations: readonly CssDeclaration[];
  readonly atRules: readonly CssAtRule[];
}

const GLOBAL_KEYWORDS: ReadonlySet<string> = new Set(["inherit", "initial", "unset", "revert"]);
const HEX_COLOR_RE = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])/giu;
const COLOR_FUNCTION_RE = /(?<![\w-])(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/giu;
const IDENT_RE = /(?<![\w-])-{0,2}[a-z_][\w-]*/giu;
const FONT_SIZE_VAR_RE = /^var\(\s*--(?:text|size)-[\w-]+\s*\)$/u;
const FONT_SHORTHAND_SIZE_RE = /^var\(\s*--(?:text|size)-[\w-]+\s*\)(?:\/.*)?$/u;
const SPACE_VAR_RE = /^var\(\s*--(?:spacing|space-safe-[\w-]+)\s*\)$/u;
const SPACE_VAR_GLOBAL_RE = /var\(\s*--(?:spacing|space-safe-[\w-]+)\s*\)/gu;

export const SPACING_PROPERTY_RE = /^(?:(?:padding|margin)(?:-[a-z]+)*|gap|row-gap|column-gap)$/u;

export function makeLineLookup(text: string): (index: number) => number {
  const newlines: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) newlines.push(i);
  }
  return (index: number): number => {
    let lo = 0;
    let hi = newlines.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((newlines[mid] ?? Infinity) < index) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}

function skipQuoted(text: string, start: number): number {
  const quote = text.charAt(start);
  let i = start + 1;
  while (i < text.length && text.charAt(i) !== quote) {
    i += text.charAt(i) === "\\" ? 2 : 1;
  }
  return Math.min(i + 1, text.length);
}

function blankOut(text: string): string {
  return text.replace(/[^\n]/gu, " ");
}

function stripCssComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text.charAt(i);
    let end = i + 1;
    if (ch === '"' || ch === "'") {
      end = skipQuoted(text, i);
    } else if (ch === "/" && text.charAt(i + 1) === "*") {
      const close = text.indexOf("*/", i + 2);
      end = close === -1 ? text.length : close + 2;
      out += blankOut(text.slice(i, end));
      i = end;
      continue;
    }
    out += text.slice(i, end);
    i = end;
  }
  return out;
}

class CssWalker {
  readonly declarations: CssDeclaration[] = [];
  readonly atRules: CssAtRule[] = [];
  private readonly text: string;
  private readonly lineOf: (index: number) => number;
  private readonly stack: string[] = [];
  private start = 0;

  constructor(text: string) {
    this.text = text;
    this.lineOf = makeLineLookup(text);
  }

  walk(): void {
    let depth = 0;
    let i = 0;
    while (i < this.text.length) {
      const ch = this.text.charAt(i);
      if (ch === '"' || ch === "'") {
        i = skipQuoted(this.text, i);
        continue;
      }
      if (ch === "(") depth += 1;
      if (ch === ")") depth -= 1;
      if (depth === 0) this.onBoundary(ch, i);
      i += 1;
    }
  }

  private onBoundary(ch: string, index: number): void {
    if (ch !== "{" && ch !== ";" && ch !== "}") return;
    const raw = this.text.slice(this.start, index);
    const segment = raw.trim();
    const line = this.lineOf(this.start + raw.length - raw.trimStart().length);
    this.start = index + 1;
    if (ch === "{") {
      if (segment.startsWith("@")) this.atRules.push({ prelude: segment, line });
      this.stack.push(segment);
      return;
    }
    if (segment.length > 0) this.onStatement(segment, line);
    if (ch === "}") this.stack.pop();
  }

  private onStatement(segment: string, line: number): void {
    if (segment.startsWith("@")) {
      this.atRules.push({ prelude: segment, line });
      return;
    }
    const colon = segment.indexOf(":");
    if (colon <= 0 || this.stack.length === 0) return;
    const rawProperty = segment.slice(0, colon).trim();
    this.declarations.push({
      property: rawProperty.startsWith("--") ? rawProperty : rawProperty.toLowerCase(),
      value: segment.slice(colon + 1).replace(/!\s*important\s*$/iu, "").trim(),
      line,
      selector: this.stack.findLast((prelude) => !prelude.startsWith("@")) ?? "",
      atRules: this.stack.filter((prelude) => prelude.startsWith("@")),
    });
  }
}

export function parseCss(source: string): CssParseResult {
  const walker = new CssWalker(stripCssComments(source));
  walker.walk();
  return { declarations: walker.declarations, atRules: walker.atRules };
}

function maskStringsAndUrls(value: string): string {
  return value
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/gu, '""')
    .replace(/url\([^)]*\)/giu, "url()");
}

/** Color literals inside a CSS value: hex, color functions and named colors. */
export function findColorLiterals(value: string, options: { readonly namedColors: boolean }): string[] {
  const masked = maskStringsAndUrls(value);
  const found: string[] = [];
  for (const match of masked.matchAll(HEX_COLOR_RE)) found.push(match[0]);
  for (const match of masked.matchAll(COLOR_FUNCTION_RE)) found.push(`${match[1] ?? ""}()`);
  if (!options.namedColors) return found;
  for (const match of masked.matchAll(IDENT_RE)) {
    if (NAMED_COLOR_NAMES.has(match[0].toLowerCase())) found.push(match[0]);
  }
  return found;
}

function splitTopLevelWhitespace(value: string): string[] {
  const tokens: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of value) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (depth === 0 && /\s/u.test(ch)) {
      if (current.length > 0) tokens.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function isGlobalKeyword(value: string): boolean {
  return GLOBAL_KEYWORDS.has(value.trim().toLowerCase());
}

export function isAllowedFontSize(value: string): boolean {
  return isGlobalKeyword(value) || FONT_SIZE_VAR_RE.test(value.trim());
}

export function isAllowedFontShorthand(value: string): boolean {
  if (isGlobalKeyword(value)) return true;
  return splitTopLevelWhitespace(value.trim()).some((token) => FONT_SHORTHAND_SIZE_RE.test(token));
}

function isAllowedCalc(token: string): boolean {
  const match = /^calc\((.*)\)$/isu.exec(token);
  if (match === null) return false;
  const rest = (match[1] ?? "").replace(SPACE_VAR_GLOBAL_RE, " ").replace(/calc\(/giu, "(");
  return /^[\s\d.+\-*/()]*$/u.test(rest);
}

function isAllowedSpacingToken(token: string): boolean {
  return token === "0" || token.toLowerCase() === "auto" || SPACE_VAR_RE.test(token) || isAllowedCalc(token);
}

export function isAllowedSpacing(value: string): boolean {
  if (isGlobalKeyword(value)) return true;
  const tokens = splitTopLevelWhitespace(value.trim());
  return tokens.length > 0 && tokens.every(isAllowedSpacingToken);
}

function findVarCall(value: string): { readonly start: number; readonly end: number; readonly inner: string } | null {
  const start = value.indexOf("var(");
  if (start === -1) return null;
  let depth = 0;
  for (let i = start + 3; i < value.length; i += 1) {
    if (value.charAt(i) === "(") depth += 1;
    if (value.charAt(i) === ")") depth -= 1;
    if (depth === 0) return { start, end: i + 1, inner: value.slice(start + 4, i) };
  }
  throw new Error(`unbalanced var() in "${value}"`);
}

/** Replaces every var(--name[, fallback]) with the token's value, recursively. */
export function resolveVars(value: string, tokens: ReadonlyMap<string, string>, depth = 0): string {
  if (depth > 32) throw new Error(`var() nesting too deep in "${value}"`);
  const call = findVarCall(value);
  if (call === null) return value.trim();
  const comma = call.inner.indexOf(",");
  const name = (comma === -1 ? call.inner : call.inner.slice(0, comma)).trim();
  const fallback = comma === -1 ? undefined : call.inner.slice(comma + 1);
  const replacement = tokens.get(name) ?? fallback;
  if (replacement === undefined) throw new Error(`${name} is not defined in tokens.css`);
  const resolved = resolveVars(replacement, tokens, depth + 1);
  return resolveVars(value.slice(0, call.start) + resolved + value.slice(call.end), tokens, depth + 1);
}
