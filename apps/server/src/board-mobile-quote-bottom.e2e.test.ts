import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  U19_MOBILE,
  U19_SAFE_BOTTOM_PX,
  U19_SAFE_TOP_PX,
  setU19SafeAndViewport,
  withU19Board,
} from "./board-u19-test-fixture.ts";

// #736 R1 回归：非贴底状态下选中紧挨滚动区下沿的 AI 回复文字时，
// 触屏固定条出现虽然会压缩消息滚动区高度，但应自动微滚让位，确保选区留在固定条上方可见。

const FILLER_REPLIES: readonly string[] = [1, 2, 3, 4, 5, 6, 7, 8].map(
  (n) =>
    `Bottom dock check #${String(n)}: keeping selected words visible above the docked quote action bar on a phone screen requires a small upward scroll nudge whenever the bar reduces the scroll viewport height.`,
);
const TARGET_NEEDLE = "Bottom dock check #4:";

const ScrollSetupSchema = z.object({ scrollTop: z.number(), maxScrollTop: z.number() });
const BottomGeoSchema = z.object({
  scrollerBottom: z.number(),
  scrollerTop: z.number(),
  barTop: z.number(),
  selectionTop: z.number(),
  selectionBottom: z.number(),
  scrollTop: z.number(),
  maxScrollTop: z.number(),
});

async function scrollParagraphToBottomEdge(page: Page, needle: string): Promise<{ readonly scrollTop: number; readonly maxScrollTop: number }> {
  const raw: unknown = await page.evaluate(`((needle) => {
    const scroller = document.querySelector('[data-testid="conversation-scroll"]');
    if (!scroller) throw new Error("missing conversation-scroll");
    const para = Array.from(scroller.querySelectorAll("p")).find((p) => (p.textContent ?? "").includes(needle));
    if (!para) throw new Error("missing target paragraph");
    const sRect = scroller.getBoundingClientRect();
    const pRect = para.getBoundingClientRect();
    scroller.scrollTop += pRect.bottom - (sRect.bottom - 6);
    return { scrollTop: scroller.scrollTop, maxScrollTop: scroller.scrollHeight - scroller.clientHeight };
  })(${JSON.stringify(needle)})`);
  return ScrollSetupSchema.parse(raw);
}

async function selectFullParagraph(page: Page, needle: string): Promise<void> {
  await page.evaluate(`((needle) => {
    const blocks = document.querySelector('[data-testid="conversation-blocks"]');
    if (!blocks) throw new Error("missing conversation-blocks");
    const para = Array.from(blocks.querySelectorAll("p")).find((p) => (p.textContent ?? "").includes(needle));
    if (!para) throw new Error("missing target paragraph");
    const textNode = document.createTreeWalker(para, NodeFilter.SHOW_TEXT).nextNode();
    if (!textNode || !textNode.nodeValue) throw new Error("missing text node");
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, textNode.nodeValue.length);
    const sel = window.getSelection();
    if (!sel) throw new Error("missing selection");
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  })(${JSON.stringify(needle)})`);
}

async function readBottomGeometry(page: Page): Promise<z.infer<typeof BottomGeoSchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const scroller = document.querySelector('[data-testid="conversation-scroll"]');
    const bar = document.querySelector('[data-testid="reply-quote-bar"]');
    if (!scroller || !bar) throw new Error("missing scroller or bar");
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) throw new Error("selection lost");
    const r = sel.getRangeAt(0).getBoundingClientRect();
    const s = scroller.getBoundingClientRect();
    const b = bar.getBoundingClientRect();
    return {
      scrollerTop: s.top, scrollerBottom: s.bottom, barTop: b.top,
      selectionTop: r.top, selectionBottom: r.bottom,
      scrollTop: scroller.scrollTop, maxScrollTop: scroller.scrollHeight - scroller.clientHeight,
    };
  })()`);
  return BottomGeoSchema.parse(raw);
}

it("#736 触屏非贴底选中底部文字时固定条出现后选区仍在其上方可见", async () => {
  await withU19Board(
    { viewport: U19_MOBILE, locale: "zh-CN", touch: true, extraAssistantTexts: FILLER_REPLIES },
    async ({ page }) => {
      await setU19SafeAndViewport(page, { top: U19_SAFE_TOP_PX, bottom: U19_SAFE_BOTTOM_PX });
      const setup = await scrollParagraphToBottomEdge(page, TARGET_NEEDLE);
      expect(setup.maxScrollTop - setup.scrollTop, "前提：消息滚动区未贴底").toBeGreaterThan(100);
      await settleFrames(page);

      await selectFullParagraph(page, TARGET_NEEDLE);
      await page.getByTestId("reply-quote-bar").waitFor({ state: "visible", timeout: 4_000 });
      await settleFrames(page);

      const geo = await readBottomGeometry(page);
      expect(geo.scrollTop, "出现固定条后滚动区已微滚让位").toBeGreaterThan(setup.scrollTop);
      expect(geo.selectionTop, "选区顶边仍在滚动区顶边以下").toBeGreaterThanOrEqual(geo.scrollerTop - 1);
      expect(geo.selectionBottom, "选区底边不超出滚动区底边").toBeLessThanOrEqual(geo.scrollerBottom + 0.5);
      expect(geo.selectionBottom, "选区底边留在固定条顶边上方").toBeLessThanOrEqual(geo.barTop + 0.5);

      await page.getByTestId("reply-quote-button").tap();
      const strip = page.getByTestId("composer-quote-strip");
      await strip.waitFor({ state: "visible", timeout: 4_000 });
      expect(((await strip.textContent()) ?? "").replace(/\s+/gu, " ").trim()).toContain(TARGET_NEEDLE);
    },
  );
});
