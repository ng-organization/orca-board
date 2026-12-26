// @vitest-environment happy-dom
// 电脑鼠标的引用浮层：贴在选区最后一行的右下、不出屏幕、不滚动页面，鼠标松手立刻更新、按下立刻收；以及代码首尾空行的修剪。
import { act, fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  changeSelection, clearSelection, dispatchDownLikeBrowser, elementOf, FULL_BOTTOM, MARGIN, mountReplies, placeSelection, queryBar, queryButton, SELECTION_RIGHT, selectSpan,
  setupQuoteTests, START_SCROLL_TOP, stubPhoneWindow, wait,
} from "../../testing/conversation/reply-quote-touch-test-fixture.tsx";
import { readViewportBounds } from "./quote-selection-dom.ts";
import { getQuoteButton, pressQuoteButton } from "./quote-selection-test-fixture.tsx";
import { replyBlock, replyElement } from "./reply-markdown-test-fixture.tsx";
import { computeClampedQuotePosition, getSelectionRect, trimCodeBlankEdgeLines } from "./ReplyQuoteButton.tsx";

setupQuoteTests();

it.each([
  { label: "去掉首尾空行，留住开头缩进和中间空行", raw: "\n   \n  if (ok) {\n\n    run();\n  }\n  \n", expected: "  if (ok) {\n\n    run();\n  }" },
  { label: "CRLF 和 CR 统一成 LF", raw: "\r\n  alpha();\r  beta();\r\n", expected: "  alpha();\n  beta();" },
  { label: "只有空白行时算空", raw: "   \n\t\n  ", expected: "" },
])("引用代码：$label", ({ raw, expected }) => {
  expect(trimCodeBlankEdgeLines(raw)).toBe(expected);
});

it("跨行选区取最后一个有宽度的行，跳过末尾零宽的光标矩形", () => {
  const lastLine = new DOMRect(16, 204, 112, 22);
  const rects = [new DOMRect(16, 180, 350, 22), lastLine, new DOMRect(16, 228, 0, 22)];
  const range = document.createRange();
  Object.defineProperty(range, "getClientRects", { value: () => ({ length: rects.length, item: (i: number) => rects[i] ?? null }) });
  expect(getSelectionRect(range)).toBe(lastLine);
});

const SCREEN = { left: 0, top: 0, width: 390, height: 844 };

it.each([
  { label: "贴在选区右下", selection: [120, 200, 150, 24], expected: { top: 232, left: 278 } },
  { label: "选区贴左边，不出左边", selection: [-20, 200, 10, 20], expected: { top: 228, left: 8 } },
  { label: "选区贴右边，不出右边", selection: [370, 200, 20, 20], expected: { top: 228, left: 306 } },
  { label: "选区贴屏幕底边，整颗按钮仍在屏幕里", selection: [100, 790, 120, 24], scrollerHeight: 788, expected: { top: 792, left: 228 } },
  { label: "软键盘弹出、可视区变矮且有偏移，跟着往上收", selection: [100, 480, 120, 20], viewport: { ...SCREEN, top: 10, height: 500 }, expected: { top: 458, left: 228 } },
  { label: "选区滚出上沿，不显示", selection: [40, 20, 120, 20], expected: null },
  { label: "选区滚出下沿，不显示", selection: [40, 750, 120, 20], expected: null },
])("浮层位置：$label", ({ selection: [x, y, width, height], scrollerHeight = 680, viewport = SCREEN, expected }) => {
  expect(computeClampedQuotePosition({
    selectionRect: new DOMRect(x, y, width, height), scrollerRect: new DOMRect(0, 56, 390, scrollerHeight), viewport, buttonSize: { width: 76, height: 44 },
  })).toEqual(expected);
});

const REPLY_TEXT = "**结论。**后文紧跟着写；全角标点「按住」、（别挡），行吗？中英混排 Safari 拖到这里。";
const WHOLE = "结论。后文紧跟着写；全角标点「按住」、（别挡），行吗？中英混排 Safari 拖到这里。";

/** 鼠标模式、390 宽的窄窗口：窄窗口也按鼠标算。 */
function mountDesktop(bottom: number) {
  stubPhoneWindow();
  const env = mountReplies("fine", [replyBlock("r-1", REPLY_TEXT)]);
  placeSelection(env.scroller, { bottom });
  const reply = replyElement("r-1");
  return { ...env, reply, target: elementOf(reply, "后文") };
}

function expectPillBelow(bottom: number): void {
  const pill = getQuoteButton();
  expect(pill.className).toContain("fixed");
  expect([pill.style.top, pill.style.left]).toEqual([`${String(bottom + MARGIN)}px`, `${String(SELECTION_RIGHT + MARGIN)}px`]);
}

it("鼠标松手后浮层马上出现、马上跟到新选区，不等防抖；选区超出滚动区底边也不滚动，点了照常引用", () => {
  const { scroller, reply, target, onQuote } = mountDesktop(200);
  const mouse = { pointerType: "mouse", clientX: 80, clientY: 190 };
  act(() => { fireEvent.pointerDown(target, mouse); fireEvent.mouseDown(target, mouse); });
  changeSelection(() => { selectSpan(reply, "结论。"); fireEvent.pointerUp(target, mouse); fireEvent.mouseUp(target, mouse); }, 0);
  expectPillBelow(200);

  placeSelection(scroller, { bottom: FULL_BOTTOM + 6, lines: 5 });
  act(() => { selectSpan(reply, "结论。", "拖到这里。"); fireEvent.mouseUp(target); });
  changeSelection(() => undefined, 0);
  expectPillBelow(FULL_BOTTOM + 6);
  wait(1500);
  expect(queryBar()).toBeNull();
  expect(scroller.scrollTop).toBe(START_SCROLL_TOP);
  pressQuoteButton(getQuoteButton());
  expect(onQuote).toHaveBeenCalledTimes(1);
  expect(onQuote).toHaveBeenCalledWith({ text: WHOLE, fromCode: false });
});

it("在浮层外按下鼠标，选区还在也立刻收起；松手时不闪回来，随后选区折叠也不再出现", () => {
  const { reply, target } = mountDesktop(200);
  selectSpan(reply, "结论。");
  act(() => { fireEvent.mouseUp(target); });
  wait(0);
  expect(queryButton()).not.toBeNull();
  act(() => { fireEvent.mouseDown(target); });
  expect(document.getSelection()?.isCollapsed).toBe(false);
  expect(queryButton()).toBeNull();
  act(() => { fireEvent.mouseUp(target); });
  expect(queryButton()).toBeNull();
  changeSelection(clearSelection);
  expect(queryButton()).toBeNull();
});

const originalVisualViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");

afterEach(() => {
  if (originalVisualViewport === undefined) Reflect.deleteProperty(window, "visualViewport");
  else Object.defineProperty(window, "visualViewport", originalVisualViewport);
});

interface StubbedViewport {
  readonly update: (next: { offsetLeft?: number; offsetTop?: number; width?: number; height?: number }) => void;
  readonly emit: (type: "resize" | "scroll") => void;
}

function stubVisualViewport(initial: {
  offsetLeft: number;
  offsetTop: number;
  width: number;
  height: number;
}): StubbedViewport {
  const state = { ...initial };
  const listeners: Record<"resize" | "scroll", Set<() => void>> = {
    resize: new Set(),
    scroll: new Set(),
  };
  const vv = {
    get offsetLeft() { return state.offsetLeft; },
    get offsetTop() { return state.offsetTop; },
    get width() { return state.width; },
    get height() { return state.height; },
    addEventListener: (type: string, cb: () => void) => {
      if (type === "resize" || type === "scroll") listeners[type].add(cb);
    },
    removeEventListener: (type: string, cb: () => void) => {
      if (type === "resize" || type === "scroll") listeners[type].delete(cb);
    },
  };
  Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
  return {
    update: (next) => { Object.assign(state, next); },
    emit: (type) => {
      act(() => {
        for (const cb of listeners[type]) cb();
      });
    },
  };
}

it("readViewportBounds reflects visualViewport offset and clamps dimensions to window", () => {
  stubPhoneWindow();
  stubVisualViewport({ offsetLeft: 60, offsetTop: 120, width: 200, height: 400 });
  expect(readViewportBounds()).toEqual({ left: 60, top: 120, width: 200, height: 400 });

  stubVisualViewport({ offsetLeft: 0, offsetTop: 0, width: 500, height: 1000 });
  expect(readViewportBounds()).toEqual({ left: 0, top: 0, width: 390, height: 844 });

  Object.defineProperty(window, "visualViewport", { configurable: true, value: null });
  expect(readViewportBounds()).toEqual({ left: 0, top: 0, width: 390, height: 844 });
});

it("floating quote button repositions when visualViewport shrinks for keyboard and shifts on zoom", () => {
  vi.spyOn(HTMLButtonElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLButtonElement) {
    if (this.getAttribute("data-testid") === "reply-quote-button") return new DOMRect(0, 0, 120, 60);
    return new DOMRect(0, 0, 0, 0);
  });
  stubPhoneWindow();
  const vv = stubVisualViewport({ offsetLeft: 0, offsetTop: 10, width: 390, height: 500 });
  const { scroller } = mountReplies("fine", [replyBlock("r-1", REPLY_TEXT)]);
  const reply = replyElement("r-1");
  placeSelection(scroller, { bottom: 520 });
  changeSelection(() => { selectSpan(reply, "结论。"); }, 200);

  let pill = getQuoteButton();
  expect([pill.style.top, pill.style.left]).toEqual(["442px", "174px"]);

  vv.update({ offsetTop: 0, height: 844 });
  vv.emit("resize");
  pill = getQuoteButton();
  expect([pill.style.top, pill.style.left]).toEqual(["528px", "174px"]);

  vv.update({ offsetTop: 10, height: 500 });
  vv.emit("resize");
  pill = getQuoteButton();
  expect([pill.style.top, pill.style.left]).toEqual(["442px", "174px"]);

  vv.update({ offsetLeft: 200, offsetTop: 200, width: 180, height: 300 });
  vv.emit("scroll");
  pill = getQuoteButton();
  expect([pill.style.top, pill.style.left]).toEqual(["432px", "208px"]);
});

it("floating quote button uses visualViewport before button layout is measured", () => {
  stubPhoneWindow();
  const vv = stubVisualViewport({ offsetLeft: 0, offsetTop: 10, width: 390, height: 500 });
  const { scroller } = mountReplies("fine", [replyBlock("r-1", REPLY_TEXT)]);
  const reply = replyElement("r-1");
  placeSelection(scroller, { bottom: 520 });
  changeSelection(() => { selectSpan(reply, "结论。"); }, 200);

  let pill = getQuoteButton();
  expect([pill.style.top, pill.style.left]).toEqual(["458px", "174px"]);

  vv.update({ offsetTop: 0, height: 844 });
  vv.emit("resize");
  pill = getQuoteButton();
  expect([pill.style.top, pill.style.left]).toEqual(["528px", "174px"]);

  vv.update({ offsetTop: 10, height: 500 });
  vv.emit("resize");
  pill = getQuoteButton();
  expect([pill.style.top, pill.style.left]).toEqual(["458px", "174px"]);

  vv.update({ offsetLeft: 200, offsetTop: 200, width: 180, height: 300 });
  vv.emit("scroll");
  pill = getQuoteButton();
  expect([pill.style.top, pill.style.left]).toEqual(["448px", "208px"]);
});

it("pressing floating quote button prevents default, keeps selected text intact, and holds quote through collapse", () => {
  stubPhoneWindow();
  stubVisualViewport({ offsetLeft: 0, offsetTop: 0, width: 390, height: 844 });
  const { scroller, onQuote } = mountReplies("fine", [replyBlock("r-1", REPLY_TEXT)]);
  const reply = replyElement("r-1");
  placeSelection(scroller, { bottom: 200 });
  changeSelection(() => { selectSpan(reply, "结论。", "后文紧跟着写"); }, 200);
  wait(0);

  const button = getQuoteButton();
  const pointerDown = dispatchDownLikeBrowser(button, "pointerdown");
  const mouseDown = dispatchDownLikeBrowser(button, "mousedown");

  expect(pointerDown.defaultPrevented).toBe(true);
  expect(mouseDown.defaultPrevented).toBe(true);
  expect(document.getSelection()?.isCollapsed).toBe(false);
  expect(document.getSelection()?.toString()).toBe("结论。后文紧跟着写");

  changeSelection(clearSelection, 200);
  expect(queryButton()).toBe(button);
  act(() => { fireEvent.click(button); });
  expect(onQuote).toHaveBeenCalledTimes(1);
  expect(onQuote).toHaveBeenCalledWith({ text: "结论。后文紧跟着写", fromCode: false });
  expect(queryButton()).toBeNull();
});
