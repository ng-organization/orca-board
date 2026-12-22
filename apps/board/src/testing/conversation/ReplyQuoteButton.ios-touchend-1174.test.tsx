// @vitest-environment happy-dom
// 验收测试：#1174 标准1（照决定第 97、111 条）。iPhone 上长按唤出放大镜顺手横滑拖选、或拖动蓝色选区把手时，
// iOS 原生选字接管触控流，会吞掉 DOM touchend 且不补发 touchcancel。这里只派发 touchstart、多轮 touchmove / pointermove
// 和 selectionchange，自始至终不派发 touchend / touchcancel：
// - 手指还在拖（每步间隔 100ms，持续 1.2s，远超静默兜底窗口）期间、以及停稳后还没到静默窗口时，绝不挂底部引用条；
// - 触点和选区都停稳、静默兜底窗口（工单举例 450~500ms）到期后，引用条自动挂出，轻触「引用所选文字」把选中的字带进输入框
//   （onQuote 拿到原样文字；样本照真实内容写：中文不加空格的加粗、全角标点、中英混排）；
// - iOS 接管后连 touchmove 都可能不发：只有 touchstart 和多轮 selectionchange 时，静默到期同样自动挂出；
// - 吞掉 touchend 之后经触屏 pointerup / pointercancel、窗口 blur、切后台 visibilitychange 或清空选区复位，
//   隔 100ms 再（不按手指）选下一段，照常过了 150ms 防抖就弹出，不再被卡住等静默窗口。
// 静默窗口的具体毫秒数不焊死：只查「停稳 200ms 时还没挂」和「停稳 800ms 时已挂出」。计时全用 Vitest 假时钟。
// 拖选时直接改选区（setBaseAndExtent），不先清空再加：真机拖选把手不会让选区中途折叠。
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findTextNode } from "../../conversation/messages/quote-selection-test-fixture.tsx";
import { ownerBlock, renderConversation, replyBlock, replyElement } from "../../conversation/messages/reply-markdown-test-fixture.tsx";

const BAR = "reply-quote-bar", REPLY_ID = "r-1174", OWNER_ID = "o-1174";
/** 手指连续拖动时相邻两次触点 / 选区事件的间隔，以及拖了多少步（共 1.2s）。 */
const DRAG_STEP_MS = 100, DRAG_STEPS = 12;
/** 停稳后还没到静默窗口的检查点、静默窗口已到期的检查点、没有手指按住时选区防抖（150ms）已过的检查点。 */
const STILL_SETTLING_MS = 200, SILENCE_EXPIRED_MS = 800, DEBOUNCE_PASSED_MS = 200;
/** 复位之后隔多久才去选下一段（真人清掉选区再重新选，中间总有一点间隔；仍远在静默窗口之内）。 */
const RESET_GAP_MS = 100;
const FINGER = { x: 80, y: 520 };

const REPLY_TEXT = [
  "**结论。**后文紧跟着写，中间不加空格。",
  "全角标点：「按住」、（别挡）；行吗？可以！……",
  "中英混排：iOS 27.3 Safari 长按放大镜横滑拖选 touchend 被吞。",
].join("\n\n");

interface DragSample {
  readonly name: string;
  /** 拖选起点所在的字和终点所在的字（终点从起点后 1 个字一路拖到 to）。 */
  readonly start: (reply: HTMLElement) => { readonly node: Text; readonly offset: number };
  readonly end: (reply: HTMLElement) => { readonly node: Text; readonly from: number; readonly to: number };
  readonly expected: string;
}

function within1(reply: HTMLElement, needle: string): { readonly node: Text; readonly index: number } {
  const node = findTextNode(reply, needle);
  return { node, index: node.data.indexOf(needle) };
}

const BOLD: DragSample = {
  name: "中文不加空格的加粗",
  start: (reply) => ({ node: findTextNode(reply, "结论。"), offset: 0 }),
  end: (reply) => { const node = findTextNode(reply, "后文紧跟着"); return { node, from: 1, to: node.data.length }; },
  expected: "结论。后文紧跟着写，中间不加空格。",
};
const PUNCT: DragSample = {
  name: "全角标点",
  start: (reply) => { const at = within1(reply, "「按住」"); return { node: at.node, offset: at.index }; },
  end: (reply) => { const at = within1(reply, "「按住」"); return { node: at.node, from: at.index + 1, to: at.node.data.indexOf("可以！") + 3 }; },
  expected: "「按住」、（别挡）；行吗？可以！",
};
const MIXED: DragSample = {
  name: "中英混排",
  start: (reply) => { const at = within1(reply, "iOS 27.3"); return { node: at.node, offset: at.index }; },
  end: (reply) => { const at = within1(reply, "iOS 27.3"); return { node: at.node, from: at.index + 1, to: at.node.data.indexOf("被吞") + 2 }; },
  expected: "iOS 27.3 Safari 长按放大镜横滑拖选 touchend 被吞",
};
const SAMPLES: readonly DragSample[] = [BOLD, PUNCT, MIXED];

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");

beforeEach(() => { vi.useFakeTimers(); });

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalMatchMedia !== undefined) Object.defineProperty(window, "matchMedia", originalMatchMedia);
  if (originalVisibility === undefined) Reflect.deleteProperty(document, "visibilityState");
  else Object.defineProperty(document, "visibilityState", originalVisibility);
});

/** 触屏手机：(pointer: coarse) 为真；渲染「Owner 提问 + 一条 AI 回复」。 */
function mountReply() {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({ media, matches: media === "(pointer: coarse)", addEventListener: () => undefined, removeEventListener: () => undefined }),
  });
  const { onQuote } = renderConversation([ownerBlock(OWNER_ID, "Owner 的提问，不在 AI 回复里。"), replyBlock(REPLY_ID, REPLY_TEXT)]);
  return { reply: replyElement(REPLY_ID), onQuote };
}

const wait = (ms: number): void => { act(() => { vi.advanceTimersByTime(ms); }); };
const barNow = (): HTMLElement | null => screen.queryByTestId(BAR);
const touchAt = (x: number, y: number) => ({ identifier: 1, clientX: x, clientY: y });

/** 一根手指按下（iOS Safari 次序：pointerdown 在前，touchstart 在后）。 */
function pressFinger(target: Element, x: number, y: number): void {
  act(() => {
    fireEvent.pointerDown(target, { pointerType: "touch", pointerId: 1, isPrimary: true, clientX: x, clientY: y });
    fireEvent.touchStart(target, { touches: [touchAt(x, y)], changedTouches: [touchAt(x, y)] });
  });
}

/** 选区原地改成 [start, end)，并通知 selectionchange（不中途折叠）。 */
function moveSelection(startNode: Text, startOffset: number, endNode: Text, endOffset: number): void {
  const sel = document.getSelection();
  if (sel === null) throw new Error("no selection object");
  sel.setBaseAndExtent(startNode, startOffset, endNode, endOffset);
  document.dispatchEvent(new Event("selectionchange"));
}

/**
 * 手指按住拖选 steps 步：每步触点挪一下（touchmove + pointermove），选区终点跟着往后拖；相邻两步隔 100ms，
 * 每过 100ms 都查引用条没挂出来。全程不派发 touchend / touchcancel。返回时刚好是最后一步，返回按下的元素。
 */
function holdAndDrag(reply: HTMLElement, sample: DragSample, steps = DRAG_STEPS): Element {
  const start = sample.start(reply);
  const end = sample.end(reply);
  const target = start.node.parentElement ?? reply;
  pressFinger(target, FINGER.x, FINGER.y);
  for (let i = 0; i < steps; i += 1) {
    if (i > 0) {
      wait(DRAG_STEP_MS);
      expect(barNow(), `手指还按着在拖（第 ${String(i)} 步之后），引用条不该抢先挂出`).toBeNull();
    }
    const x = FINGER.x + 12 * (i + 1);
    const offset = end.from + Math.round(((end.to - end.from) * i) / Math.max(1, steps - 1));
    act(() => {
      fireEvent.pointerMove(target, { pointerType: "touch", pointerId: 1, clientX: x, clientY: FINGER.y });
      fireEvent.touchMove(target, { touches: [touchAt(x, FINGER.y)], changedTouches: [touchAt(x, FINGER.y)] });
      moveSelection(start.node, start.offset, end.node, offset);
    });
  }
  expect(barNow()).toBeNull();
  expect(document.getSelection()?.toString()).toBe(sample.expected);
  return target;
}

/** 轻触引用条里的按钮：按下、抬起、click。 */
function tapButton(button: HTMLElement): void {
  act(() => {
    fireEvent.pointerDown(button, { pointerType: "touch", pointerId: 2, isPrimary: true, clientX: 120, clientY: 700 });
    fireEvent.touchStart(button, { touches: [touchAt(120, 700)], changedTouches: [touchAt(120, 700)] });
  });
  act(() => {
    fireEvent.pointerUp(button, { pointerType: "touch", pointerId: 2, clientX: 120, clientY: 700 });
    fireEvent.touchEnd(button, { touches: [], changedTouches: [touchAt(120, 700)] });
  });
  act(() => { fireEvent.click(button); });
}

// ---- 吞掉 touchend：拖选中不抢弹，静默到期自动挂出 ----

it.each(SAMPLES)("#1174 标准1 触屏长按拖选$name、iOS 吞掉 touchend 且不补 touchcancel：拖选中和停稳未到静默窗口都不挂引用条，静默到期自动挂出，轻触引用把原样文字带进输入框", (sample) => {
  const { reply, onQuote } = mountReply();
  expect(Array.from(reply.querySelectorAll("strong"), (el) => el.textContent), "前提：回复真走了 Markdown 排版").toContain("结论。");
  holdAndDrag(reply, sample);

  wait(STILL_SETTLING_MS);
  expect(barNow(), "停稳才 200ms、静默兜底窗口还没到，引用条不该挂出").toBeNull();
  wait(SILENCE_EXPIRED_MS - STILL_SETTLING_MS);
  const bar = barNow();
  expect(bar, "触点和选区停稳、静默兜底窗口到期后，引用条应自动挂出（不再等永远不来的 touchend）").not.toBeNull();
  if (bar === null) return;
  const button = within(bar).getByRole("button");
  expect(button.textContent).toContain(sample.expected);

  tapButton(button);
  expect(onQuote).toHaveBeenCalledTimes(1);
  expect(onQuote).toHaveBeenCalledWith({ text: sample.expected, fromCode: false });
  expect(barNow(), "带入输入框后引用条收起").toBeNull();
});

it("#1174 标准1 吞掉 touchend 后手指一直不停地拖（远超静默窗口），每一步都会把静默计时往后推，引用条始终不抢先挂出", () => {
  const { reply } = mountReply();
  holdAndDrag(reply, MIXED, DRAG_STEPS * 3);
  expect(barNow()).toBeNull();
  wait(SILENCE_EXPIRED_MS);
  expect(barNow(), "最后一步之后静默到期才挂出").not.toBeNull();
});

it("#1174 标准1 iOS 接管后连 touchmove / pointermove 都不发：只有 touchstart 和多轮 selectionchange、没有 touchend，拖选中不挂，静默到期自动挂出", () => {
  const { reply, onQuote } = mountReply();
  const start = MIXED.start(reply), end = MIXED.end(reply);
  pressFinger(start.node.parentElement ?? reply, FINGER.x, FINGER.y);
  for (let offset = end.from; offset <= end.to; offset += 4) {
    act(() => { moveSelection(start.node, start.offset, end.node, offset); });
    wait(DRAG_STEP_MS);
    expect(barNow(), "选区还在一轮轮变（手指还在拖），引用条不该抢先挂出").toBeNull();
  }
  act(() => { moveSelection(start.node, start.offset, end.node, end.to); });
  wait(STILL_SETTLING_MS);
  expect(barNow()).toBeNull();
  wait(SILENCE_EXPIRED_MS - STILL_SETTLING_MS);
  const bar = barNow();
  expect(bar, "选区停稳、静默到期后引用条应自动挂出").not.toBeNull();
  if (bar === null) return;
  tapButton(within(bar).getByRole("button"));
  expect(onQuote).toHaveBeenCalledWith({ text: MIXED.expected, fromCode: false });
});

it("#1174 标准1 吞掉 touchend 后选区清空：引用条不挂；之后不按手指再选一段，过了防抖照常弹出", () => {
  const { reply } = mountReply();
  holdAndDrag(reply, BOLD);
  act(() => { document.getSelection()?.removeAllRanges(); document.dispatchEvent(new Event("selectionchange")); });
  wait(SILENCE_EXPIRED_MS);
  expect(barNow(), "选区已清空，静默到期也不该挂出").toBeNull();
  const at = within1(reply, "「按住」");
  act(() => { moveSelection(at.node, at.index, at.node, at.index + 4); });
  wait(DEBOUNCE_PASSED_MS);
  expect(barNow(), "清空选区后 touchHeld 应已清零：没有手指按住的选字照常在防抖后弹出").not.toBeNull();
  expect(barNow()?.textContent).toContain("「按住」");
});

// ---- 吞掉 touchend 后的各种复位：touchHeld 清零，下一次选字不再卡住 ----

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

const RESETS: readonly { readonly name: string; readonly fire: (target: Element) => void }[] = [
  { name: "触屏 pointerup", fire: (target) => { fireEvent.pointerUp(target, { pointerType: "touch", pointerId: 1, clientX: FINGER.x, clientY: FINGER.y }); } },
  { name: "触屏 pointercancel", fire: (target) => { fireEvent.pointerCancel(target, { pointerType: "touch", pointerId: 1, clientX: FINGER.x, clientY: FINGER.y }); } },
  { name: "窗口 blur", fire: () => { window.dispatchEvent(new Event("blur")); } },
  { name: "切到后台再切回（visibilitychange）", fire: () => { setVisibility("hidden"); setVisibility("visible"); } },
  { name: "清空选区", fire: () => { document.getSelection()?.removeAllRanges(); document.dispatchEvent(new Event("selectionchange")); } },
];

it.each(RESETS)("#1174 标准1 吞掉 touchend 后经「$name」复位：touchHeld 清零，下一次不按手指改选一段，过了 150ms 防抖就弹出引用条（不再卡住等静默窗口）", ({ fire }) => {
  const { reply } = mountReply();
  const target = holdAndDrag(reply, BOLD, 4);
  expect(barNow()).toBeNull();
  act(() => { fire(target); });
  wait(RESET_GAP_MS);

  const at = within1(reply, "「按住」");
  act(() => { moveSelection(at.node, at.index, at.node, at.index + 4); });
  wait(DEBOUNCE_PASSED_MS);
  const bar = barNow();
  expect(bar, "复位后 touchHeld 应已清零：没有手指按住的选字照常在防抖后弹出").not.toBeNull();
  expect(bar?.textContent).toContain("「按住」");
});
