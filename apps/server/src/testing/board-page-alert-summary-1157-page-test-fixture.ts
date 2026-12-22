// #1157 验收夹具（方案 A，页面读法）：只按看得见的东西读，不认新组件的类名。
// - 提醒区：role="region"、名字「页面内提醒」；摘要行 `page-alert-summary`（约定见 apps/board/src/testing/board-alerts/BoardApp.page-alert-summary-1157.test.tsx 文件头）；
// - 对话最新回复：最后一条回复里首尾两个标记文字各自的位置，以及装着它们的那个可滚动消息区（最近的 overflow-y 为 auto / scroll 的祖先）；
// - 颜色一律在页面里画到 1×1 画布上取回 RGBA，再按祖先层层叠出实际看到的底色（不管写法是 hex、rgb 还是 color-mix）。
import type { Page } from "playwright-core";
import { z } from "zod";

const BoxSchema = z.object({ top: z.number(), bottom: z.number(), left: z.number(), right: z.number() });
export type Box = z.infer<typeof BoxSchema>;
const LayoutSchema = z.object({
  viewportHeight: z.number(),
  regions: z.array(BoxSchema),
  summaries: z.array(BoxSchema),
  scroller: BoxSchema.extend({ clientHeight: z.number() }).nullable(),
  first: BoxSchema.nullable(),
  last: BoxSchema.nullable(),
});
export type ConversationLayout = z.infer<typeof LayoutSchema>;
const RgbaSchema = z.tuple([z.number(), z.number(), z.number(), z.number()]);
export type Rgba = z.infer<typeof RgbaSchema>;
const CardSchema = z.object({
  height: z.number(), radii: z.array(z.number()), borderWidths: z.array(z.number()), borderStyles: z.array(z.string()), boxShadow: z.string(),
  border: RgbaSchema, background: RgbaSchema, behind: RgbaSchema, text: RgbaSchema, textLines: z.number(), innerText: z.string(),
  words: z.array(z.object({ word: z.string(), lines: z.number(), noWrap: z.boolean(), clipped: z.boolean() })),
}).nullable();
export type SummaryCard = z.infer<typeof CardSchema>;

const SHOWN = `const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };`;
const BOX = `const box = (r) => (r === null || r === undefined ? null : { top: r.top, bottom: r.bottom, left: r.left, right: r.right });`;
const REGIONS = `const regionsNamed = (name) => [...document.querySelectorAll('[role="region"]')].filter((el) => el.getAttribute("aria-label") === name && shown(el));
  const summaries = () => [...document.querySelectorAll('[data-testid="page-alert-summary"]')].filter(shown);`;

const READ_LAYOUT = `((regionName, firstMark, lastMark) => {
  ${SHOWN} ${BOX} ${REGIONS}
  const view = document.querySelector('[data-testid="conversation-view"]');
  const mark = (needle) => {
    if (view === null) return null;
    const walker = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      const at = n.data.indexOf(needle);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(n, at); range.setEnd(n, at + needle.length);
      return { node: n, rect: range.getBoundingClientRect() };
    }
    return null;
  };
  const first = mark(firstMark);
  const last = mark(lastMark);
  let scroller = first === null ? null : first.node.parentElement;
  while (scroller !== null && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
  return {
    viewportHeight: innerHeight, regions: regionsNamed(regionName).map((el) => box(el.getBoundingClientRect())),
    summaries: summaries().map((el) => box(el.getBoundingClientRect())),
    scroller: scroller === null ? null : { ...box(scroller.getBoundingClientRect()), clientHeight: scroller.clientHeight },
    first: box(first?.rect), last: box(last?.rect),
  };
})`;

const READ_REGION_COPY = `((regionName) => {
  ${SHOWN} ${REGIONS}
  return regionsNamed(regionName).map((el) => [el.innerText, ...[...el.querySelectorAll("[aria-label], [title]")].map((n) => (n.getAttribute("aria-label") ?? "") + " " + (n.getAttribute("title") ?? ""))].join(" ")).join(" | ");
})`;

const COLOR = `const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const rgba = (css) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = "rgba(0, 0, 0, 0)"; ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const seen = (el) => {
    const layers = [];
    for (let n = el; n !== null; n = n.parentElement) { const c = rgba(getComputedStyle(n).backgroundColor); if (c[3] > 0) layers.push(c); if (c[3] >= 0.99) break; }
    let out = [255, 255, 255];
    for (let i = layers.length - 1; i >= 0; i -= 1) { const [r, g, b, a] = layers[i]; out = [r * a + out[0] * (1 - a), g * a + out[1] * (1 - a), b * a + out[2] * (1 - a)]; }
    return [...out, 1];
  };`;

const TEXT = `const lineCount = (rects) => { const tops = []; for (const r of rects) { if (r.width < 1 || r.height < 1) continue; if (!tops.some((t) => Math.abs(t - r.top) < 3)) tops.push(r.top); } return tops.length; };
  const noWrapUpTo = (el, card) => { for (let n = el; n !== null; n = n.parentElement) { const cs = getComputedStyle(n); if (cs.whiteSpace === "nowrap" || cs.whiteSpace === "pre" || cs.textWrapMode === "nowrap") return true; if (n === card) return false; } return false; };
  const textRects = (card) => { const out = []; const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT); for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) { if (n.data.trim() === "") continue; const range = document.createRange(); range.selectNodeContents(n); out.push(...range.getClientRects()); } return out; };`;

const READ_SUMMARY_CARD = `((regionName, words) => {
  ${SHOWN} ${REGIONS} ${COLOR} ${TEXT}
  const card = summaries()[0];
  if (card === undefined) return null;
  const cs = getComputedStyle(card);
  const cardBox = card.getBoundingClientRect();
  const region = regionsNamed(regionName)[0] ?? card;
  const sides = ["Top", "Right", "Bottom", "Left"];
  const found = [];
  const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
    for (const word of words) {
      for (let at = n.data.indexOf(word); at >= 0; at = n.data.indexOf(word, at + 1)) {
        const range = document.createRange();
        range.setStart(n, at); range.setEnd(n, at + word.length);
        const r = range.getBoundingClientRect();
        const clipped = r.width < 1 || r.left < cardBox.left - 1 || r.right > cardBox.right + 1 || r.right > innerWidth + 1;
        found.push({ word, lines: lineCount([...range.getClientRects()]), noWrap: noWrapUpTo(n.parentElement, card), clipped });
      }
    }
  }
  return {
    height: cardBox.height,
    radii: ["TopLeft", "TopRight", "BottomRight", "BottomLeft"].map((c) => parseFloat(cs["border" + c + "Radius"]) || 0),
    borderWidths: sides.map((s) => parseFloat(cs["border" + s + "Width"]) || 0), borderStyles: sides.map((s) => cs["border" + s + "Style"]),
    boxShadow: cs.boxShadow, border: rgba(cs.borderTopColor), background: seen(card), behind: seen(region.parentElement ?? region), text: rgba(cs.color),
    textLines: lineCount(textRects(card)), innerText: card.innerText, words: found,
  };
})`;

function call(script: string, ...args: readonly unknown[]): string {
  return `${script}(${args.map((a) => JSON.stringify(a)).join(", ")})`;
}

export async function readLayout(page: Page, regionName: string, marks: readonly [string, string]): Promise<ConversationLayout> {
  return LayoutSchema.parse(await page.evaluate(call(READ_LAYOUT, regionName, marks[0], marks[1])));
}

/** 顶部提醒区给人看的全部文字（正文 + aria-label + title）。 */
export async function readRegionCopy(page: Page, regionName: string): Promise<string> {
  return z.string().parse(await page.evaluate(call(READ_REGION_COPY, regionName)));
}

/** 显示着的摘要卡片：高度、圆角、边框、底色、文字占几行，以及每个状态词出现处占几行、是不是不许折行、有没有被截掉。 */
export async function readSummaryCard(page: Page, regionName: string, words: readonly string[]): Promise<SummaryCard> {
  return CardSchema.parse(await page.evaluate(call(READ_SUMMARY_CARD, regionName, words)));
}

function linear(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance(c: Rgba): number {
  return 0.2126 * linear(c[0]) + 0.7152 * linear(c[1]) + 0.0722 * linear(c[2]);
}

/** WCAG 对比度。 */
export function contrastRatio(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

/** HSL 的色相（度）与饱和度（0–1）。 */
export function hueAndSaturation(c: Rgba): { readonly hue: number; readonly saturation: number } {
  const [r, g, b] = [c[0] / 255, c[1] / 255, c[2] / 255];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta === 0) return { hue: 0, saturation: 0 };
  const lightness = (max + min) / 2;
  const saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  const sector = max === r ? ((g - b) / delta + 6) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return { hue: sector * 60, saturation };
}

/** 两个框在竖直和水平方向都有超过 1px 的重叠。 */
export function overlaps(a: Box, b: Box): boolean {
  return Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1 && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1;
}

/** `inner` 完整落在 `outer` 里（留 1px 余量）。 */
export function within(inner: Box, outer: Pick<Box, "top" | "bottom">): boolean {
  return inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;
}
