// #510 + #405 验收测试共用：把看板整套样式装进 happy-dom，读出左栏彩点画出来的「形状」和「颜色」。
// - 彩点的「形状」= 彩点里面画出来的内容：有哪些元素、几何属性（坐标、路径、线宽、虚线……）、
//   每个部分是填色、描边还是都没有；颜色、透明度、class 名、data/aria 属性都不算形状。所以「只换颜色」判为形状相同；
// - 彩点的「颜色」= 彩点里每个画出来的部分实际用的颜色（样式表优先、其次 SVG 属性，currentColor 取元素的 color），
//   跟 `tokens.css` 里状态颜色的值比。
import { readTextFile } from "../style-checks/board-files-test-fixture.ts";
import { parseCssColor } from "../style-checks/color-contrast-test-fixture.ts";

// happy-dom 的 URL 会把相对路径解析成 http 地址，这里按 file 路径自己拼。
function resolveFileHref(relative: string, baseHref: string): string {
  const parts = baseHref.slice(0, baseHref.lastIndexOf("/")).split("/");
  for (const part of relative.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== ".") parts.push(part);
  }
  return parts.join("/");
}

const IMPORT_RE = /@import\s+(?:url\()?["']([^"']+)["']\)?\s*;/gu;
const THEME_BLOCK_HEAD_RE = /@theme(?:\s+static)?\s*\{/gu;
const THEME_WILDCARD_RESET_RE = /--[\w-]+-\*\s*:\s*initial\s*;/gu;
const UTILITY_BLOCK_HEAD_RE = /@utility\s+([\w-]+)\s*\{/gu;

function lowerTailwindThemeForDom(css: string): string {
  return css
    .replace(THEME_BLOCK_HEAD_RE, ":root {")
    .replace(THEME_WILDCARD_RESET_RE, "")
    .replace(UTILITY_BLOCK_HEAD_RE, ".$1 {");
}

function inlineImports(href: string, seen: Set<string>): string {
  if (seen.has(href)) return "";
  seen.add(href);
  const text = readTextFile(new URL(href));
  let out = "";
  let last = 0;
  for (const match of text.matchAll(IMPORT_RE)) {
    const spec = match[1] ?? "";
    out += text.slice(last, match.index);
    if (spec.startsWith("./") || spec.startsWith("../")) {
      out += inlineImports(resolveFileHref(spec, href), seen);
    }
    last = match.index + match[0].length;
  }
  return lowerTailwindThemeForDom(out + text.slice(last));
}

const BOARD_CSS = inlineImports(resolveFileHref("../../styles.css", import.meta.url), new Set());
const TOKENS_CSS = readTextFile(new URL(resolveFileHref("../../shared/tokens.css", import.meta.url)));
const BOARD_CSS_MARK = "data-test-board-css";

/** 把看板的整套样式（`styles.css` 连同它 @import 的文件）装进页面。 */
export function installBoardCss(): void {
  const style = document.createElement("style");
  style.setAttribute(BOARD_CSS_MARK, "");
  style.textContent = BOARD_CSS;
  document.head.append(style);
}

export function removeBoardCss(): void {
  for (const el of document.head.querySelectorAll(`style[${BOARD_CSS_MARK}]`)) el.remove();
}

function colorKey(raw: string): string {
  const c = parseCssColor(raw);
  return `rgba(${String(c.r)},${String(c.g)},${String(c.b)},${String(c.a)})`;
}

/** `tokens.css` 里某个颜色变量的值。 */
export function tokenColor(name: string): string {
  const match = new RegExp(`${name}\\s*:\\s*([^;]+);`, "u").exec(TOKENS_CSS);
  if (match?.[1] === undefined) throw new Error(`tokens.css has no ${name}`);
  return colorKey(match[1].trim());
}

const SHAPE_ELEMENTS: ReadonlySet<string> = new Set(["path", "circle", "ellipse", "rect", "line", "polyline", "polygon", "text", "use"]);
const NOT_SHAPE_ATTR = /^(?:class|style|id|role|tabindex|title|focusable|aria-[\w-]+|data-[\w-]+|color|fill|stroke|opacity|fill-opacity|stroke-opacity|xmlns(?::[\w-]+)?)$/u;

/** 实际的填色或描边：样式表算出来的值优先，其次本元素或上层（彩点内）的 SVG 属性，再其次 SVG 默认值。 */
function paintOf(el: Element, dot: Element, prop: "fill" | "stroke"): string {
  const computed = getComputedStyle(el).getPropertyValue(prop).trim();
  if (computed.length > 0) return computed;
  for (let node: Element | null = el; node !== null && node !== dot; node = node.parentElement) {
    const attr = node.getAttribute(prop);
    if (attr !== null) return attr.trim();
  }
  return prop === "fill" ? "black" : "none";
}

function isNoPaint(value: string): boolean {
  return value === "none" || value === "transparent";
}

function describeNodes(nodes: NodeListOf<ChildNode>, dot: Element): string {
  return [...nodes]
    .map((n) => (n instanceof Element ? describeShape(n, dot) : (n.textContent ?? "").trim()))
    .join("");
}

function describeShape(el: Element, dot: Element): string {
  const tag = el.tagName.toLowerCase();
  const attrs = [...el.attributes]
    .filter((a) => !NOT_SHAPE_ATTR.test(a.name))
    .map((a) => `${a.name}=${a.value}`);
  if (SHAPE_ELEMENTS.has(tag)) {
    attrs.push(`fill:${isNoPaint(paintOf(el, dot, "fill")) ? "none" : "paint"}`);
    attrs.push(`stroke:${isNoPaint(paintOf(el, dot, "stroke")) ? "none" : "paint"}`);
  }
  return `<${tag} ${attrs.sort().join(" ")}>${describeNodes(el.childNodes, dot)}</${tag}>`;
}

/** 彩点画出来的形状（不含颜色）。 */
export function dotShape(dot: Element): string {
  return describeNodes(dot.childNodes, dot);
}

/** 彩点里每个画出来的部分实际用的颜色（去重，按出现顺序）。 */
export function dotColors(dot: Element): readonly string[] {
  const colors = new Set<string>();
  for (const el of dot.querySelectorAll("*")) {
    if (!SHAPE_ELEMENTS.has(el.tagName.toLowerCase())) continue;
    for (const prop of ["fill", "stroke"] as const) {
      const paint = paintOf(el, dot, prop);
      if (isNoPaint(paint)) continue;
      colors.add(colorKey(paint === "currentColor" ? getComputedStyle(el).color : paint));
    }
  }
  return [...colors];
}
