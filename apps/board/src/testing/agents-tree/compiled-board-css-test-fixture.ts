import { compile } from "tailwindcss";
import { readTextFile } from "../style-checks/board-files-test-fixture.ts";
import {
  composite,
  contrastRatio,
  parseCssColor,
  type Rgba,
} from "../style-checks/color-contrast-test-fixture.ts";

function joinPosixPath(baseDir: string, relativePath: string): string {
  if (relativePath.startsWith("/")) return relativePath;
  const segments = baseDir.split("/");
  for (const seg of relativePath.split("/")) {
    if (seg === "..") segments.pop();
    else if (seg !== "." && seg.length > 0) segments.push(seg);
  }
  return segments.join("/");
}

function readUtf8ByPosixPath(posixPath: string): string {
  return readTextFile(new URL(`file://${encodeURI(posixPath)}`));
}

const CURRENT_FILE_PATH = decodeURIComponent(new URL(import.meta.url).pathname);
const HERE_DIR = CURRENT_FILE_PATH.slice(0, CURRENT_FILE_PATH.lastIndexOf("/"));
const BOARD_SRC_DIR = joinPosixPath(HERE_DIR, "../..");
const STYLES_ENTRY_PATH = `${BOARD_SRC_DIR}/styles.css`;
const TAILWIND_INDEX_PATH = joinPosixPath(BOARD_SRC_DIR, "../node_modules/tailwindcss/index.css");
const COMPILED_STYLE_ATTR = "data-test-compiled-board-css";

const DARK_CANVAS: Rgba = { r: 0, g: 0, b: 0, a: 1 };

let cachedCompilerPromise: ReturnType<typeof compile> | null = null;

function getTailwindCompiler(): ReturnType<typeof compile> {
  cachedCompilerPromise ??= compile(readUtf8ByPosixPath(STYLES_ENTRY_PATH), {
    base: BOARD_SRC_DIR,
    from: STYLES_ENTRY_PATH,
    loadStylesheet: (id, base) => {
      const targetPath = id === "tailwindcss" ? TAILWIND_INDEX_PATH : joinPosixPath(base, id);
      return Promise.resolve({
        path: targetPath,
        base: targetPath.slice(0, targetPath.lastIndexOf("/")),
        content: readUtf8ByPosixPath(targetPath),
      });
    },
  });
  return cachedCompilerPromise;
}

function findMatchingBrace(css: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < css.length; i += 1) {
    const ch = css[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return css.length - 1;
}

function convertAtPropertyBlocks(css: string): string {
  const defaults: string[] = [];
  let cursor = 0;
  let out = "";
  const re = /@property\s+(--[\w-]+)\s*\{/gu;
  for (const match of css.matchAll(re)) {
    const start = match.index;
    const openBrace = start + match[0].length - 1;
    const closeBrace = findMatchingBrace(css, openBrace);
    out += css.slice(cursor, start);
    const body = css.slice(openBrace + 1, closeBrace);
    const initMatch = /initial-value\s*:\s*([^;]+);?/u.exec(body);
    if (match[1] !== undefined && initMatch?.[1] !== undefined) {
      defaults.push(`${match[1]}: ${initMatch[1].trim()};`);
    }
    cursor = closeBrace + 1;
  }
  out += css.slice(cursor);
  const resetRule = defaults.length > 0 ? `*, ::before, ::after { ${defaults.join(" ")} }\n` : "";
  return `${resetRule}${out}`;
}

function unwrapAtBlocks(css: string, headerRe: RegExp): string {
  let current = css;
  for (let pass = 0; pass < 8; pass += 1) {
    headerRe.lastIndex = 0;
    const match = headerRe.exec(current);
    if (match === null) break;
    const start = match.index;
    const openBrace = start + match[0].length - 1;
    const closeBrace = findMatchingBrace(current, openBrace);
    const inner = current.slice(openBrace + 1, closeBrace);
    current = `${current.slice(0, start)}${inner}${current.slice(closeBrace + 1)}`;
  }
  return current;
}

function lowerCompiledCssForHappyDom(rawCss: string): string {
  const withoutLayerStatements = rawCss.replace(/@layer\s+[^{;]+;/gu, "");
  const withProperties = convertAtPropertyBlocks(withoutLayerStatements);
  return unwrapAtBlocks(withProperties, /@layer\s+[^{]+\{/gu);
}

function collectDomClassCandidates(root: ParentNode): string[] {
  const classes = new Set<string>();
  for (const el of root.querySelectorAll("[class]")) {
    const raw = el.getAttribute("class") ?? "";
    for (const token of raw.split(/\s+/u)) {
      if (token.length > 0) classes.add(token);
    }
  }
  return [...classes];
}

export async function installCompiledBoardCss(): Promise<void> {
  removeCompiledBoardCss();
  const compiler = await getTailwindCompiler();
  const candidates = collectDomClassCandidates(document);
  const built = compiler.build(candidates);
  const style = document.createElement("style");
  style.setAttribute(COMPILED_STYLE_ATTR, "true");
  style.textContent = lowerCompiledCssForHappyDom(built);
  document.head.append(style);
}

export function removeCompiledBoardCss(): void {
  for (const el of document.head.querySelectorAll(`style[${COMPILED_STYLE_ATTR}]`)) {
    el.remove();
  }
}

export function rgbaKey(color: Rgba): string {
  const round = (n: number): number => Math.round(n * 1000) / 1000;
  return `rgba(${String(round(color.r))},${String(round(color.g))},${String(round(color.b))},${String(round(color.a))})`;
}

export function readRootTokenRgba(tokenName: string): Rgba {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(tokenName).trim();
  if (raw.length === 0) throw new Error(`Missing root CSS variable ${tokenName}`);
  return parseCssColor(raw);
}

export function readElementOwnBackgroundRgba(el: Element): Rgba {
  const raw = getComputedStyle(el).backgroundColor.trim();
  if (raw.length === 0) return { r: 0, g: 0, b: 0, a: 0 };
  return parseCssColor(raw);
}

function readCompositedBackgroundRgba(el: Element): Rgba {
  const chain: Element[] = [];
  for (let cur: Element | null = el; cur !== null; cur = cur.parentElement) {
    chain.unshift(cur);
  }
  let backdrop = DARK_CANVAS;
  for (const node of chain) {
    const bg = readElementOwnBackgroundRgba(node);
    if (bg.a > 0) backdrop = composite(bg, backdrop);
  }
  return backdrop;
}

export function readCompositedTextColors(
  el: Element,
): { readonly fg: Rgba; readonly bg: Rgba; readonly contrast: number } {
  const bg = readCompositedBackgroundRgba(el);
  const rawFg = getComputedStyle(el).color.trim();
  const fg = composite(parseCssColor(rawFg.length > 0 ? rawFg : "#000000"), bg);
  return { fg, bg, contrast: contrastRatio(fg, bg) };
}

function isZeroBoxShadow(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "none") return true;
  const parts = trimmed.split(/,(?![^(]*\))/u).map((part) => part.trim());
  return parts.every((part) => {
    if (part === "" || part === "none" || part === "0 0 #0000" || part === "0 0 transparent") {
      return true;
    }
    return /^(?:inset\s+)?(?:0(?:px)?\s+){2,4}(?:#0000|transparent|rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\))$/iu.test(part);
  });
}

function readVisibleBorderColors(cs: CSSStyleDeclaration): Rgba[] {
  const colors: Rgba[] = [];
  for (const side of ["top", "right", "bottom", "left"] as const) {
    const widthRaw = cs.getPropertyValue(`border-${side}-width`).trim();
    const width = widthRaw.length > 0 ? Number.parseFloat(widthRaw) : 0;
    const style = cs.getPropertyValue(`border-${side}-style`).trim();
    if (width > 0 && style !== "" && style !== "none") {
      const colorRaw = cs.getPropertyValue(`border-${side}-color`).trim();
      const parsed = colorRaw.length > 0 ? parseCssColor(colorRaw) : { r: 0, g: 0, b: 0, a: 1 };
      if (parsed.a > 0) colors.push(parsed);
    }
  }
  return colors;
}

export function hasVisibleBorderOrRing(el: Element): boolean {
  const cs = getComputedStyle(el);
  return readVisibleBorderColors(cs).length > 0 || !isZeroBoxShadow(cs.boxShadow);
}

export function hasNonNeutralBorderOrRing(el: Element): boolean {
  const cs = getComputedStyle(el);
  if (readVisibleBorderColors(cs).some((c) => !isNeutralGreyColor(c))) return true;
  const shadow = cs.boxShadow.trim();
  if (isZeroBoxShadow(shadow)) return false;
  const colorMatches = shadow.match(/#[0-9a-f]{3,8}|rgba?\([^)]+\)/giu) ?? [];
  return colorMatches.some((raw) => {
    const parsed = parseCssColor(raw);
    return parsed.a > 0 && !isNeutralGreyColor(parsed);
  });
}

function hasActiveAnimation(cs: CSSStyleDeclaration): boolean {
  const name = cs.animationName.trim();
  if (name !== "" && name !== "none") return true;
  const shorthand = cs.animation.trim();
  return shorthand !== "" && shorthand !== "none" && !/^0(?:s|ms)\b/iu.test(shorthand);
}

export function isSvgSpinning(svg: Element | null): boolean {
  if (svg === null) return false;
  for (let cur: Element | null = svg; cur !== null; cur = cur.parentElement) {
    if (hasActiveAnimation(getComputedStyle(cur))) return true;
    if (cur.hasAttribute("data-status-dot") || cur.getAttribute("role") === "group") break;
  }
  return false;
}

export function isNeutralGreyColor(color: Rgba): boolean {
  const spread = Math.max(color.r, color.g, color.b) - Math.min(color.r, color.g, color.b);
  return spread <= 0.12;
}
