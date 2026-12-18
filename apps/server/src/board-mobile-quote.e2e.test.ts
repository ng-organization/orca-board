import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  U19_DESKTOP,
  U19_MOBILE,
  U19_SAFE_BOTTOM_PX,
  U19_SAFE_TOP_PX,
  setU19SafeAndViewport,
  withU19Board,
} from "./board-u19-test-fixture.ts";

// #736：iPhone 上选中 AI 回复里的字后，贴着选区悬浮的引用按钮会被 iOS 自带的「拷贝 / 粘贴」菜单盖住。
// 照决定第 97 条：触屏（`(pointer: coarse)` 为真）不再贴着选区，改在底部输入框正上方、消息滚动区外面固定出一条引用操作条；
// 桌面鼠标选字照旧悬浮在选区末行右下方；代码块旁的「引用」在触屏下照常可点。
// CI 只装了 Chromium，这里用 390×844 + hasTouch + isMobile 的 Chromium 上下文模拟触屏手机，`(pointer: coarse)` 与 WebKit iPhone 13 一致。

const REPLY_NEEDLES: readonly string[] = [
  "Bar check alpha:",
  "Bar check bravo:",
  "Bar check charlie:",
  "Bar check delta:",
  "Bar check echo:",
  "Bar check foxtrot:",
];
const REPLY_BODY =
  " the quote action has to stay reachable on a phone, so the board keeps one steady place for it right above the message input, far away from the copy menu that the phone itself draws next to any selected words, and the desktop keeps the small floating action beside the last selected line.";
const EXTRA_REPLIES: readonly string[] = REPLY_NEEDLES.map((needle) => `${needle}${REPLY_BODY}`);
const FIRST_NEEDLE = REPLY_NEEDLES[0] ?? "Bar check alpha:";
const SECOND_NEEDLE = REPLY_NEEDLES[1] ?? "Bar check bravo:";

const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number() });
type Box = z.infer<typeof BoxSchema>;
const SelectionSchema = z.object({ selectedText: z.string(), lineCount: z.number(), bounding: BoxSchema, lastLine: BoxSchema });
type SelectionGeo = z.infer<typeof SelectionSchema>;
const LayoutSchema = z.object({
  scroll: BoxSchema, composer: BoxSchema, textarea: BoxSchema, selection: BoxSchema.nullable(),
  innerWidth: z.number(), innerHeight: z.number(), pageScrollWidth: z.number(),
});
type Layout = z.infer<typeof LayoutSchema>;

async function isCoarsePointer(page: Page): Promise<boolean> {
  return z.boolean().parse(await page.evaluate(`window.matchMedia("(pointer: coarse)").matches`));
}

/** 把含 needle 的 AI 回复段落滚到消息滚动区可视高度的 ratio 处（0 = 顶边）。 */
async function placeParagraphAt(page: Page, needle: string, ratio: number): Promise<void> {
  await page.evaluate(`((needle, ratio) => {
    const scroller = document.querySelector('[data-testid="conversation-scroll"]');
    if (!scroller) throw new Error("missing conversation-scroll");
    const para = Array.from(scroller.querySelectorAll("p")).find((p) => (p.textContent ?? "").includes(needle));
    if (!para) throw new Error("missing paragraph " + needle);
    const s = scroller.getBoundingClientRect();
    scroller.scrollTop += para.getBoundingClientRect().top - (s.top + s.height * ratio);
  })(${JSON.stringify(needle)}, ${String(ratio)})`);
  await settleFrames(page);
}

/** 找第一段段首落在消息滚动区可视中线以下、首两行仍在可视区内的 AI 回复段落，返回它的 needle。 */
async function findParagraphBelowMiddle(page: Page): Promise<string> {
  return z.string().parse(await page.evaluate(`((needles) => {
    const scroller = document.querySelector('[data-testid="conversation-scroll"]');
    if (!scroller) throw new Error("missing conversation-scroll");
    const s = scroller.getBoundingClientRect();
    const seen = [];
    for (const needle of needles) {
      const para = Array.from(scroller.querySelectorAll("p")).find((p) => (p.textContent ?? "").includes(needle));
      if (!para) continue;
      const r = para.getBoundingClientRect();
      seen.push(needle + "@" + Math.round(r.top));
      if (r.top >= s.top + s.height * 0.5 && r.top + 56 <= s.bottom) return needle;
    }
    throw new Error("no AI reply paragraph below the middle: scroll " + Math.round(s.top) + "-" + Math.round(s.bottom) + " / " + seen.join(", "));
  })(${JSON.stringify(REPLY_NEEDLES)})`));
}

/**
 * 选中含 needle 的 AI 回复段落开头 chars 个字（null 为整段），派发 selectionchange；
 * mouseUp 为真时再派发桌面鼠标松开（触屏选字不派发）。
 */
async function selectReplyText(
  page: Page,
  needle: string,
  chars: number | null,
  opts: { readonly mouseUp: boolean },
): Promise<SelectionGeo> {
  const raw: unknown = await page.evaluate(`((needle, chars, mouseUp) => {
    const box = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
    const blocks = document.querySelector('[data-testid="conversation-blocks"]');
    if (!blocks) throw new Error("missing conversation-blocks");
    const para = Array.from(blocks.querySelectorAll("p")).find((p) => (p.textContent ?? "").includes(needle));
    if (!para) throw new Error("missing paragraph " + needle);
    const textNode = document.createTreeWalker(para, NodeFilter.SHOW_TEXT).nextNode();
    if (!textNode || !textNode.nodeValue) throw new Error("missing text node in " + needle);
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, chars === null ? textNode.nodeValue.length : Math.min(chars, textNode.nodeValue.length));
    const sel = window.getSelection();
    if (!sel) throw new Error("missing selection");
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    if (mouseUp) para.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 1);
    const rows = [];
    for (const r of rects) if (!rows.some((u) => Math.abs(u.top - r.top) < 4)) rows.push(r);
    return { selectedText: sel.toString(), lineCount: rows.length, bounding: box(range.getBoundingClientRect()), lastLine: box(rects[rects.length - 1]) };
  })(${JSON.stringify(needle)}, ${chars === null ? "null" : String(chars)}, ${String(opts.mouseUp)})`);
  await settleFrames(page);
  return SelectionSchema.parse(raw);
}

async function clearSelection(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    window.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
  })()`);
  await settleFrames(page);
}

async function readQuoteButtonBox(page: Page): Promise<Box | null> {
  const raw = await page.getByTestId("reply-quote-button").boundingBox();
  return raw === null ? null : { left: raw.x, top: raw.y, right: raw.x + raw.width, bottom: raw.y + raw.height, width: raw.width, height: raw.height };
}

function sameBox(a: Box, b: Box): boolean {
  return Math.abs(a.left - b.left) < 0.5 && Math.abs(a.top - b.top) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;
}

/**
 * 等引用按钮出现并停稳再量：连续 SETTLE_MS 位置不变才算数，
 * 盖过选字防抖和进场动画，免得换选区后量到上一处选区留下的旧位置。
 */
const SETTLE_MS = 500;
async function waitSettledQuoteButtonBox(page: Page): Promise<Box> {
  await page.getByTestId("reply-quote-button").waitFor({ state: "visible", timeout: 4_000 });
  const seen: { box: Box | null; since: number } = { box: null, since: 0 };
  await expect.poll(async () => {
    const now = Date.now();
    const current = await readQuoteButtonBox(page);
    if (current === null || seen.box === null || !sameBox(current, seen.box)) {
      seen.box = current;
      seen.since = now;
      return false;
    }
    return now - seen.since >= SETTLE_MS;
  }, { message: "引用按钮出现后停稳", timeout: 5_000, interval: 50 }).toBe(true);
  if (seen.box === null) throw new Error("missing reply-quote-button bounding box");
  return seen.box;
}

/** 按钮出现后同一时刻量消息滚动区、输入框和当前选区（引用条出现可能挤动布局，所以不沿用选字前的数）。 */
async function readLayout(page: Page): Promise<Layout> {
  await settleFrames(page);
  return LayoutSchema.parse(await page.evaluate(`(() => {
    const box = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
    const of = (id) => {
      const el = document.querySelector('[data-testid="' + id + '"]');
      if (!el) throw new Error("missing " + id);
      return box(el.getBoundingClientRect());
    };
    const sel = window.getSelection();
    const hasRange = sel !== null && sel.rangeCount > 0 && !sel.isCollapsed;
    return {
      scroll: of("conversation-scroll"), composer: of("message-composer"), textarea: of("composer-textarea"),
      selection: hasRange ? box(sel.getRangeAt(0).getBoundingClientRect()) : null,
      innerWidth: window.innerWidth, innerHeight: window.innerHeight,
      pageScrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
    };
  })()`));
}

function overlaps(a: Box, b: Box): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function assertDockedAboveComposer(btn: Box, layout: Layout, label: string): void {
  const scrollMiddle = layout.scroll.top + layout.scroll.height / 2;
  expect(
    btn.top,
    `${label}：触屏引用按钮顶边 ${btn.top.toFixed(1)}px 应在消息滚动区可视中线 ${scrollMiddle.toFixed(1)}px 以下（固定在输入框上方，不贴着选区）`,
  ).toBeGreaterThanOrEqual(scrollMiddle);
  expect(btn.bottom, `${label}：引用按钮底边 ${btn.bottom.toFixed(1)}px 在输入框顶边 ${layout.textarea.top.toFixed(1)}px 上方`).toBeLessThanOrEqual(layout.textarea.top + 4);
  expect(btn.bottom, `${label}：引用按钮紧贴输入区上方（底边不高于输入区顶边 ${layout.composer.top.toFixed(1)}px 以上 32px）`).toBeGreaterThanOrEqual(layout.composer.top - 32);
  expect(btn.top, `${label}：引用按钮完全在消息滚动区（底边 ${layout.scroll.bottom.toFixed(1)}px）外面`).toBeGreaterThanOrEqual(layout.scroll.bottom - 1);
  expect(layout.selection, `${label}：量按钮时选区仍在`).not.toBeNull();
  if (layout.selection !== null) {
    expect(overlaps(btn, layout.selection), `${label}：引用按钮不与选区矩形重叠`).toBe(false);
  }
  expect(btn.left >= -1 && btn.right <= layout.innerWidth + 1, `${label}：引用按钮横向不出屏`).toBe(true);
  expect(btn.bottom, `${label}：引用按钮在底部安全区上方`).toBeLessThanOrEqual(layout.innerHeight - U19_SAFE_BOTTOM_PX);
}

function normalizeText(raw: string): string {
  return raw.replace(/\s+/gu, " ").trim();
}

async function readQuoteStripText(page: Page): Promise<string> {
  const strip = page.getByTestId("composer-quote-strip");
  await strip.waitFor({ state: "visible", timeout: 4_000 });
  return normalizeText((await strip.textContent()) ?? "");
}

it("#736 验收 1（触屏 390×844 选字引用固定在输入框上方，任何位置不被系统菜单遮挡）", async () => {
  await withU19Board({ viewport: U19_MOBILE, locale: "zh-CN", touch: true, extraAssistantTexts: EXTRA_REPLIES }, async ({ page }) => {
    await setU19SafeAndViewport(page, { top: U19_SAFE_TOP_PX, bottom: U19_SAFE_BOTTOM_PX });
    expect(await isCoarsePointer(page), "前提：触屏手机上下文里 (pointer: coarse) 为真").toBe(true);

    await placeParagraphAt(page, FIRST_NEEDLE, 0.03);
    await selectReplyText(page, FIRST_NEEDLE, 70, { mouseUp: false });
    const btnA = await waitSettledQuoteButtonBox(page);
    const layoutA = await readLayout(page);
    const selA = layoutA.selection;
    expect(selA, "前提：靠上的选区仍在").not.toBeNull();
    const selATop = selA?.top ?? Number.NaN;
    const selABottom = selA?.bottom ?? Number.NaN;
    expect(selATop, "前提：第一处选区靠近屏幕上部").toBeLessThan(layoutA.scroll.top + layoutA.scroll.height * 0.3);
    assertDockedAboveComposer(btnA, layoutA, "选区靠近屏幕上部");
    const topA = btnA.top;

    const middleNeedle = await findParagraphBelowMiddle(page);
    const selB = await selectReplyText(page, middleNeedle, 50, { mouseUp: false });
    const btnB = await waitSettledQuoteButtonBox(page);
    const layoutB = await readLayout(page);
    expect(layoutB.selection?.top ?? Number.NaN, "前提：第二处选区明显比第一处靠下").toBeGreaterThanOrEqual(selABottom + 120);
    assertDockedAboveComposer(btnB, layoutB, "选区在屏幕中部偏下");
    expect(Math.abs(btnB.top - topA), `引用按钮位置固定，不随选区上下漂移（${topA.toFixed(1)}px → ${btnB.top.toFixed(1)}px）`).toBeLessThanOrEqual(4);

    const pickedText = normalizeText(selB.selectedText);
    await page.getByTestId("reply-quote-button").tap();
    await expect.poll(() => page.getByTestId("reply-quote-button").isVisible(), { message: "轻触引用后引用按钮收起", timeout: 3_000 }).toBe(false);
    const stripText = await readQuoteStripText(page);
    expect(stripText, "输入框上方的引用条里是刚才选中的字").toContain(pickedText.slice(0, 24));
    const after = await readLayout(page);
    expect(after.pageScrollWidth, `整个页面零横向溢出（scrollWidth ${String(after.pageScrollWidth)} / innerWidth ${String(after.innerWidth)}）`).toBeLessThanOrEqual(after.innerWidth + 1);

    await selectReplyText(page, SECOND_NEEDLE, 40, { mouseUp: false });
    await page.getByTestId("reply-quote-button").waitFor({ state: "visible", timeout: 4_000 });
    await clearSelection(page);
    await expect.poll(() => page.getByTestId("reply-quote-button").isVisible(), { message: "选区清空后引用按钮消失", timeout: 3_000 }).toBe(false);
  });
});

it("#736 验收 2（触屏下代码块引用按钮照常可用）", async () => {
  await withU19Board({ viewport: U19_MOBILE, locale: "zh-CN", touch: true }, async ({ page }) => {
    await setU19SafeAndViewport(page, { top: U19_SAFE_TOP_PX, bottom: U19_SAFE_BOTTOM_PX });
    expect(await isCoarsePointer(page), "前提：触屏手机上下文里 (pointer: coarse) 为真").toBe(true);

    await page.getByTestId("code-block-quote-button").first().tap();
    const stripText = await readQuoteStripText(page);
    expect(stripText, "轻触代码块「引用」后输入框上方的引用条含代码内容").toContain("trimQuote");
  });
});

it("#736 验收 3（桌面鼠标选字照旧贴着选区末行右下方，不变成底部固定条）", async () => {
  await withU19Board({ viewport: U19_DESKTOP, locale: "zh-CN", extraAssistantTexts: EXTRA_REPLIES }, async ({ page }) => {
    expect(await isCoarsePointer(page), "前提：桌面鼠标上下文里 (pointer: coarse) 为假").toBe(false);

    await placeParagraphAt(page, SECOND_NEEDLE, 0.25);
    const sel = await selectReplyText(page, SECOND_NEEDLE, null, { mouseUp: true });
    expect(sel.lineCount, "前提：选区跨多行").toBeGreaterThanOrEqual(2);
    const btn = await waitSettledQuoteButtonBox(page);
    const layout = await readLayout(page);
    expect(sel.lastLine.bottom, "前提：选区离输入框够远").toBeLessThanOrEqual(layout.textarea.top - 160);

    expect(
      btn.top >= sel.lastLine.bottom - 2 && btn.top <= sel.lastLine.bottom + 48,
      `桌面：按钮顶边 ${btn.top.toFixed(1)}px 贴着选区末行底边 ${sel.lastLine.bottom.toFixed(1)}px 下方`,
    ).toBe(true);
    expect(
      btn.left >= sel.lastLine.right - 8 && btn.left <= sel.lastLine.right + 40,
      `桌面：按钮左沿 ${btn.left.toFixed(1)}px 贴近末行右端 ${sel.lastLine.right.toFixed(1)}px`,
    ).toBe(true);
    expect(btn.bottom, "桌面：按钮在输入框上方远处，不是贴着输入框的固定条").toBeLessThanOrEqual(layout.textarea.top - 80);

    await page.getByTestId("reply-quote-button").click();
    const stripText = await readQuoteStripText(page);
    expect(stripText, "桌面点引用后输入框上方的引用条里是选中的字").toContain(normalizeText(sel.selectedText).slice(0, 24));
  });
});
