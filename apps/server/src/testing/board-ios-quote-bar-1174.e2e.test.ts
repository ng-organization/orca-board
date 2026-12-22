import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "../board-composer-test-fixture.ts";
import {
  U19_DESKTOP,
  U19_MOBILE,
  U19_SAFE_BOTTOM_PX,
  U19_SAFE_TOP_PX,
  setU19SafeAndViewport,
  withU19Board,
} from "../board-u19-test-fixture.ts";

// #1174 验收测试 标准3（真实看板 + Chromium，照决定第 97、111、113 条）：
// - 手机 390×844（hasTouch + isMobile，`(pointer: coarse)` 为真）：模拟 iOS 原生选字吞掉 touchend 的长按拖选——
//   页内派发 pointerdown + touchstart，之后每一帧派发 pointermove + touchmove 并把选区终点往后拖，持续 1.2s，
//   最后一帧把终点规范化到下一条回复开头（endOffset 0，WebKit 拖到句尾 / 三击整段常见），自始至终不派发 touchend / touchcancel。
//   拖选期间引用条一次都不许出现；停稳后按条件等它自动出现，.tap() 一次就把引用带进输入框；页面零横向溢出；
//   引用条和输入框卡片下那排按钮的计算样式禁止选字，<textarea> 不被连带禁选、照常能打字。
//   触摸事件在页内合成而不走 CDP 真触摸：CDP 的触点会被 Chromium 自己识别成长按选词 / 滚动并补发 pointercancel，干扰被测场景。
// - 桌面 1280×800 鼠标拖选：照旧在选区末行右下浮出引用按钮、不出底部引用条，点了带进输入框（不退化）。
// 不靠固定等待：拖选是逐帧（requestAnimationFrame）的连续动作，其余都按条件等。
//
// 真机核对项（对照 dev-trial/prompts/iphone-pitfalls.md 第 5、7 条，这里测不了，判单时在 iPhone Safari 与主屏幕应用里各核一遍）：
// 1. 长按唤出放大镜后顺手横滑拖选整句，松手后输入框正上方的「引用所选文字」条稳定出现、不闪退；拖选过程中不抢先弹出。
// 2. 拖动蓝色选区把手一直拖到句末（含段落最后一个字、三击整段），引用条照样出现，选区不被吸进下面的引用条或输入框按钮排。
// 3. 手指压在屏幕最底部（引用条会挂出的那一截）拖选，松手后选区不跨段延伸。
// 4. 轻触「引用所选文字」一次即上屏，不触发、也不被系统拷贝菜单遮挡；之后点输入框能正常弹键盘打字、能长按输入框里的字选中。

const INTRO = "Swallowed touchend check: the quote bar must still show up after a long-press drag that iOS took over.";
const TARGET = "结论。后文紧跟着写不加空格，全角标点「按住」、（别挡）；中英混排 Safari 长按拖到句尾。";
const TARGET_REPLY = `${INTRO}\n\n**结论。**${TARGET.slice("结论。".length)}`;
const NEXT_REPLY = "Next reply right after the target paragraph: a drag to the end of the sentence lands at offset 0 here.";
const EXTRA_REPLIES: readonly string[] = [TARGET_REPLY, NEXT_REPLY];
const DRAG_MS = 1_200;

const DragSchema = z.object({ frames: z.number(), barSeenDuringDrag: z.boolean(), endOffset: z.number(), endOutsideReply: z.boolean(), selected: z.string() });
const StyleSchema = z.object({ bar: z.string(), toolbar: z.string(), textarea: z.string(), toolbarHasTextarea: z.boolean() });
const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number() });
const DesktopSelSchema = z.object({ selected: z.string(), lastLine: BoxSchema });

// 页内：找含 needle 的段落、它的首尾文字节点，以及文档顺序里紧跟在它后面的文字节点。
const PARA_HELPERS = `
  const blocks = document.querySelector('[data-testid="conversation-blocks"]');
  if (!blocks) throw new Error("missing conversation-blocks");
  const para = Array.from(blocks.querySelectorAll("p")).find((p) => (p.textContent ?? "").includes(needle));
  if (!para) throw new Error("missing paragraph " + needle);
  const texts = [];
  const tw = document.createTreeWalker(para, NodeFilter.SHOW_TEXT);
  for (let n = tw.nextNode(); n; n = tw.nextNode()) texts.push(n);
  const first = texts[0], last = texts[texts.length - 1];
  const after = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  after.currentNode = last;
  const next = after.nextNode();
`;

/** 吞掉 touchend 的长按拖选：按下后逐帧拖 dragMs，toNextBlock 为真时最后一帧把终点放到下一条回复开头（endOffset 0）。 */
async function dragWithoutTouchEnd(page: Page, needle: string, opts: { readonly dragMs: number; readonly toNextBlock: boolean }): Promise<z.infer<typeof DragSchema>> {
  return DragSchema.parse(await page.evaluate(`(async (needle, dragMs, toNextBlock) => {${PARA_HELPERS}
    para.scrollIntoView({ block: "center" });
    const r = para.getBoundingClientRect();
    const x0 = r.left + 6, y0 = r.top + 6;
    const fire = (kind, x, y) => {
      const t = new Touch({ identifier: 1, target: para, clientX: x, clientY: y });
      para.dispatchEvent(new PointerEvent(kind === "start" ? "pointerdown" : "pointermove", { bubbles: true, cancelable: true, pointerType: "touch", pointerId: 1, isPrimary: true, clientX: x, clientY: y }));
      para.dispatchEvent(new TouchEvent(kind === "start" ? "touchstart" : "touchmove", { bubbles: true, cancelable: true, touches: [t], targetTouches: [t], changedTouches: [t] }));
    };
    const barShown = () => document.querySelector('[data-testid="reply-quote-bar"]') !== null;
    let seen = false;
    const mo = new MutationObserver(() => { seen = seen || barShown(); });
    mo.observe(document.body, { childList: true, subtree: true });
    const sel = window.getSelection();
    const frame = () => new Promise((done) => requestAnimationFrame(done));
    fire("start", x0, y0);
    const startedAt = performance.now();
    let frames = 0;
    while (performance.now() - startedAt < dragMs) {
      await frame();
      frames += 1;
      fire("move", x0 + Math.min(frames, 60) * 4, y0);
      sel.setBaseAndExtent(first, 0, last, Math.min(last.data.length, frames));
      document.dispatchEvent(new Event("selectionchange"));
      seen = seen || barShown();
    }
    await frame();
    fire("move", x0 + 250, y0);
    if (toNextBlock && next) sel.setBaseAndExtent(first, 0, next, 0);
    else sel.setBaseAndExtent(first, 0, last, last.data.length);
    document.dispatchEvent(new Event("selectionchange"));
    seen = seen || barShown();
    mo.disconnect();
    const range = sel.getRangeAt(0);
    return { frames, barSeenDuringDrag: seen, endOffset: range.endOffset, endOutsideReply: !para.closest("article").contains(range.endContainer), selected: sel.toString() };
  })(${JSON.stringify(needle)}, ${String(opts.dragMs)}, ${String(opts.toNextBlock)})`));
}

/** 自身往上第一个不是 auto 的计算 user-select；引用条、输入框卡片下按钮那一排（粘贴键与发送键的共同祖先）、输入框。 */
async function readUserSelect(page: Page): Promise<z.infer<typeof StyleSchema>> {
  return StyleSchema.parse(await page.evaluate(`(() => {
    const eff = (el) => {
      for (let n = el; n; n = n.parentElement) {
        const cs = getComputedStyle(n);
        const v = cs.userSelect || cs.webkitUserSelect || "auto";
        if (v !== "auto") return v;
      }
      return "auto";
    };
    const by = (sel) => { const el = document.querySelector(sel); if (!el) throw new Error("missing " + sel); return el; };
    const send = by('[data-testid="composer-send-button"]');
    const paste = Array.from(by('[data-testid="message-composer"]').querySelectorAll("button")).find((b) => /粘贴/u.test(b.getAttribute("aria-label") ?? ""));
    if (!paste) throw new Error("missing paste button");
    let toolbar = paste;
    while (toolbar && !toolbar.contains(send)) toolbar = toolbar.parentElement;
    const textarea = by('[data-testid="composer-textarea"]');
    return { bar: eff(by('[data-testid="reply-quote-bar"]')), toolbar: eff(toolbar), textarea: eff(textarea), toolbarHasTextarea: toolbar.contains(textarea) };
  })()`));
}

async function readPageOverflow(page: Page): Promise<{ readonly scrollWidth: number; readonly innerWidth: number }> {
  return z.object({ scrollWidth: z.number(), innerWidth: z.number() }).parse(await page.evaluate(
    "({ scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth), innerWidth: window.innerWidth })",
  ));
}

const normalize = (raw: string): string => raw.replace(/\s+/gu, " ").trim();

async function expectQuoteStripContains(page: Page, text: string): Promise<void> {
  const strip = page.getByTestId("composer-quote-strip");
  await strip.waitFor({ state: "visible", timeout: 4_000 });
  expect(normalize((await strip.textContent()) ?? ""), "输入框上方的引用里是刚才选中的字（加粗后不加空格、全角标点原样）").toContain(text);
}

it("#1174 验收 3（手机 390×844 触屏：iOS 吞掉 touchend 的长按拖选到句尾，静默后引用条自动出现，tap 一次带进输入框）", async () => {
  await withU19Board({ viewport: U19_MOBILE, locale: "zh-CN", touch: true, extraAssistantTexts: EXTRA_REPLIES }, async ({ page }) => {
    await setU19SafeAndViewport(page, { top: U19_SAFE_TOP_PX, bottom: U19_SAFE_BOTTOM_PX });
    expect(z.boolean().parse(await page.evaluate(`window.matchMedia("(pointer: coarse)").matches`)), "前提：触屏手机上下文里 (pointer: coarse) 为真").toBe(true);
    await page.getByTestId("conversation-blocks").getByText(TARGET.slice(3, 20)).first().waitFor({ state: "visible", timeout: 5_000 });

    const drag = await dragWithoutTouchEnd(page, TARGET.slice(3, 20), { dragMs: DRAG_MS, toNextBlock: true });
    expect(drag.frames, "前提：拖选真的逐帧持续了一阵").toBeGreaterThanOrEqual(10);
    expect(drag.barSeenDuringDrag, "手指按着拖选期间引用条不许抢先出现（决定第 111 条）").toBe(false);
    expect(drag.endOffset, "前提：选区终点规范化在下一条回复开头、偏移 0").toBe(0);
    expect(drag.endOutsideReply, "前提：选区终点落在目标回复外面").toBe(true);
    expect(normalize(drag.selected), "前提：选中的是整段").toBe(TARGET);

    const bar = page.getByTestId("reply-quote-bar");
    await bar.waitFor({ state: "visible", timeout: 4_000 });
    expect(normalize((await bar.textContent()) ?? ""), "引用条预览里是选中的字").toContain(TARGET.slice(0, 12));
    const styles = await readUserSelect(page);
    expect(styles.toolbarHasTextarea, "前提：找到的是输入框卡片下按钮那一排").toBe(false);
    expect(styles.bar, "引用条禁止选字（计算样式 user-select: none）").toBe("none");
    expect(styles.toolbar, "输入框卡片下按钮那一排禁止选字").toBe("none");
    expect(styles.textarea, "<textarea> 不被连带禁止选字").not.toBe("none");
    const before = await readPageOverflow(page);
    expect(before.scrollWidth, `引用条出现后页面零横向溢出（scrollWidth ${String(before.scrollWidth)} / innerWidth ${String(before.innerWidth)}）`).toBeLessThanOrEqual(before.innerWidth + 1);

    await page.getByTestId("reply-quote-button").tap();
    await expect.poll(() => bar.isVisible(), { message: "tap 一次后引用条收起", timeout: 3_000 }).toBe(false);
    await expectQuoteStripContains(page, TARGET.slice(0, 24));
    const after = await readPageOverflow(page);
    expect(after.scrollWidth, `带入引用后页面零横向溢出（scrollWidth ${String(after.scrollWidth)} / innerWidth ${String(after.innerWidth)}）`).toBeLessThanOrEqual(after.innerWidth + 1);

    const textarea = page.getByTestId("composer-textarea");
    await textarea.tap();
    await page.keyboard.type("追问一句");
    expect(await textarea.inputValue(), "输入框照常能打字").toContain("追问一句");

    const again = await dragWithoutTouchEnd(page, INTRO.slice(0, 30), { dragMs: 700, toNextBlock: false });
    expect(again.barSeenDuringDrag, "第二次吞掉 touchend 的拖选期间引用条也不抢先出现").toBe(false);
    await bar.waitFor({ state: "visible", timeout: 4_000 });
    expect(normalize((await bar.textContent()) ?? ""), "第二次拖选停稳后引用条照常出现").toContain(INTRO.slice(0, 20));
  });
});

/** 桌面：选区的字和最后一行矩形。 */
async function readDesktopSelection(page: Page): Promise<z.infer<typeof DesktopSelSchema>> {
  return DesktopSelSchema.parse(await page.evaluate(`(() => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) throw new Error("no selection after mouse drag");
    const rects = Array.from(sel.getRangeAt(0).getClientRects()).filter((r) => r.width > 1 && r.height > 1);
    const l = rects[rects.length - 1];
    if (!l) throw new Error("selection has no line rects");
    return { selected: sel.toString(), lastLine: { left: l.left, top: l.top, right: l.right, bottom: l.bottom } };
  })()`));
}

/** 桌面：含 needle 段落里第 from 个字左缘和第 to 个字右缘的点（鼠标从前者拖到后者）。 */
async function charPoints(page: Page, needle: string, from: number, to: number): Promise<{ readonly x0: number; readonly y0: number; readonly x1: number; readonly y1: number }> {
  return z.object({ x0: z.number(), y0: z.number(), x1: z.number(), y1: z.number() }).parse(await page.evaluate(`((needle, from, to) => {${PARA_HELPERS}
    para.scrollIntoView({ block: "center" });
    const at = (i) => {
      let node = texts[0], off = i;
      for (const t of texts) { if (off < t.data.length) { node = t; break; } off -= t.data.length; }
      const range = document.createRange();
      range.setStart(node, off);
      range.setEnd(node, off + 1);
      return range.getBoundingClientRect();
    };
    const a = at(from), b = at(to);
    return { x0: a.left + 1, y0: a.top + a.height / 2, x1: b.right - 1, y1: b.top + b.height / 2 };
  })(${JSON.stringify(needle)}, ${String(from)}, ${String(to)})`));
}

it("#1174 验收 3（桌面 1280×800 鼠标拖选：引用按钮照旧贴在选区末行右下，不出底部引用条）", async () => {
  await withU19Board({ viewport: U19_DESKTOP, locale: "zh-CN", extraAssistantTexts: EXTRA_REPLIES }, async ({ page }) => {
    expect(z.boolean().parse(await page.evaluate(`window.matchMedia("(pointer: coarse)").matches`)), "前提：桌面鼠标上下文里 (pointer: coarse) 为假").toBe(false);
    await page.getByTestId("conversation-blocks").getByText(TARGET.slice(3, 20)).first().waitFor({ state: "visible", timeout: 5_000 });
    const pts = await charPoints(page, TARGET.slice(3, 20), 0, 20);
    await settleFrames(page);
    await page.mouse.move(pts.x0, pts.y0);
    await page.mouse.down();
    await page.mouse.move(pts.x1, pts.y1, { steps: 8 });
    await page.mouse.up();
    const sel = await readDesktopSelection(page);
    expect(normalize(sel.selected).length, "前提：鼠标拖选真的选中了字").toBeGreaterThanOrEqual(10);

    const button = page.getByTestId("reply-quote-button");
    await button.waitFor({ state: "visible", timeout: 4_000 });
    await settleFrames(page);
    expect(await page.getByTestId("reply-quote-bar").count(), "桌面不出底部引用条").toBe(0);
    const box = await button.boundingBox();
    expect(box, "桌面引用按钮已出现").not.toBeNull();
    if (box === null) return;
    expect(box.y >= sel.lastLine.bottom - 2 && box.y <= sel.lastLine.bottom + 48, `桌面：按钮顶边 ${box.y.toFixed(1)}px 贴着选区末行底边 ${sel.lastLine.bottom.toFixed(1)}px 下方`).toBe(true);
    expect(box.x >= sel.lastLine.right - 8 && box.x <= sel.lastLine.right + 40, `桌面：按钮左沿 ${box.x.toFixed(1)}px 贴近末行右端 ${sel.lastLine.right.toFixed(1)}px`).toBe(true);

    await button.click();
    await expectQuoteStripContains(page, normalize(sel.selected).slice(0, 10));
  });
});
