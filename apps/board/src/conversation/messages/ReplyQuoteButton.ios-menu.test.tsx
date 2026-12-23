// @vitest-environment happy-dom
// iPhone 上长按 AI 回复选字时，底部引用条不能把系统拷贝菜单顶掉，也不能被重唤菜单的那一下收起（#817）：
// 一、对话贴底、有选区时，滚动区缩高（引用条挂出来）不改滚动位置；没有选区或选区已折叠时照旧贴底。
// 二、选区还有效时轻点不收引用条；选区已折叠或不在 AI 回复里时照旧收起。
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  changeSelection, clearSelection, elementOf, expectDockedBar, lift, mountReplies, press, queryBar, selectSpan, setupQuoteTests, stubPointer, wait,
} from "../../testing/conversation/reply-quote-touch-test-fixture.tsx";
import { renderList } from "./quote-selection-test-fixture.tsx";
import { ownerBlock, replyBlock, replyElement } from "./reply-markdown-test-fixture.tsx";

const SCROLL_HEIGHT = 600, CLIENT_HEIGHT = 400, BAR_HEIGHT = 57;
const AT_BOTTOM = SCROLL_HEIGHT - CLIENT_HEIGHT;

const resizeCallbacks: (() => void)[] = [];
const originalResizeObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");

class StubResizeObserver {
  constructor(cb: ResizeObserverCallback) { resizeCallbacks.push(() => { cb([], this); }); }
  observe(): void { /* 构造时已登记 */ }
  unobserve(): void { /* 不用 */ }
  disconnect(): void { /* 不用 */ }
}

setupQuoteTests();
beforeEach(() => {
  resizeCallbacks.length = 0;
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: StubResizeObserver });
});
afterEach(() => {
  if (originalResizeObserver !== undefined) Object.defineProperty(globalThis, "ResizeObserver", originalResizeObserver);
});

/** 渲染对话列表，把滚动区量成 600 高内容、400 高可视，并停在最底下（贴底）。 */
function mountPinned(withQuote: boolean) {
  renderList({ withQuote });
  const scroller = screen.getByTestId("conversation-scroll");
  let clientHeight = CLIENT_HEIGHT;
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => clientHeight });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => SCROLL_HEIGHT });
  scroller.scrollTop = AT_BOTTOM;
  fireEvent.scroll(scroller);
  const shrinkBy = (px: number): void => { clientHeight -= px; act(() => { for (const cb of resizeCallbacks) cb(); }); };
  return { scroller, reply: replyElement("b-r2"), shrinkBy };
}

it("选中文字挂出引用条、滚动区缩高时不改滚动位置；选区清掉后，键盘再顶矮滚动区照旧贴底", () => {
  stubPointer("coarse");
  const { scroller, reply, shrinkBy } = mountPinned(true);
  changeSelection(() => { selectSpan(reply, "reply body"); });
  expect(queryBar()).not.toBeNull();
  shrinkBy(BAR_HEIGHT);
  expect(scroller.scrollTop).toBe(AT_BOTTOM);
  expect(queryBar()).not.toBeNull();
  changeSelection(clearSelection);
  shrinkBy(160);
  expect(scroller.scrollTop).toBe(SCROLL_HEIGHT);
});

it("没挂引用条（不能引用）时，选中文字后滚动区缩高同样不改滚动位置", () => {
  const { scroller, reply, shrinkBy } = mountPinned(false);
  changeSelection(() => { selectSpan(reply, "reply body"); });
  shrinkBy(BAR_HEIGHT);
  expect(queryBar()).toBeNull();
  expect(scroller.scrollTop).toBe(AT_BOTTOM);
});

it.each([
  { label: "没有选区", change: clearSelection },
  { label: "选区折叠成光标", change: () => { selectSpan(replyElement("b-r2"), "reply body"); document.getSelection()?.collapseToStart(); } },
])("$label时，滚动区缩高照旧贴底", ({ change }) => {
  const { scroller, shrinkBy } = mountPinned(false);
  changeSelection(change);
  shrinkBy(BAR_HEIGHT);
  expect(scroller.scrollTop).toBe(SCROLL_HEIGHT);
});

const SELECTED = "全角标点「按住」、（别挡）；iOS 27.3 Safari";
const FINGER = { x: 60, y: 120 };

function mountWithBar() {
  const { scroller } = mountReplies("coarse", [ownerBlock("o-1", "Owner 的提问。"), replyBlock("r-1", `**结论。**后文，${SELECTED}。\n\n下一段。`)]);
  const reply = replyElement("r-1");
  changeSelection(() => { selectSpan(reply, SELECTED); });
  expectDockedBar(scroller, SELECTED);
  return { scroller, reply, owner: screen.getByTestId("block-owner-o-1"), bar: queryBar() };
}

it("选区还有效时按住、轻点选区重唤系统菜单，或点在别的段落上，引用条都不闪退", () => {
  const { scroller, reply, bar } = mountWithBar();
  const target = elementOf(reply, SELECTED);
  press(target, FINGER);
  wait(1000);
  expect(queryBar()).toBe(bar);
  lift(target, FINGER);
  act(() => { fireEvent.mouseDown(target); });
  expect(queryBar()).toBe(bar);
  act(() => { fireEvent.mouseUp(target); fireEvent.click(target); });
  wait(500);
  const other = elementOf(reply, "下一段");
  act(() => { fireEvent.pointerDown(other, { pointerType: "touch" }); });
  expect(queryBar()).toBe(bar);
  act(() => { fireEvent.mouseDown(other); });
  wait(500);
  expect(queryBar()).toBe(bar);
  expect(document.getSelection()?.toString()).toBe(SELECTED);
  expectDockedBar(scroller, SELECTED);
});

it.each([
  { label: "折叠", change: () => { clearSelection(); } },
  { label: "移出 AI 回复", change: (owner: HTMLElement) => { selectSpan(owner, "Owner 的提问"); } },
])("选区已经$label、引用条还没来得及收时按下别处，引用条照旧收起", ({ change }) => {
  const { owner } = mountWithBar();
  change(owner);
  act(() => { fireEvent.pointerDown(owner, { pointerType: "touch" }); fireEvent.mouseDown(owner); });
  wait(200);
  expect(queryBar()).toBeNull();
});

it("轻点别处，抬手后选区才折叠，引用条照旧收起", () => {
  const { owner } = mountWithBar();
  press(owner, FINGER);
  lift(owner, FINGER);
  changeSelection(clearSelection, 0);
  act(() => { fireEvent.mouseDown(owner); fireEvent.mouseUp(owner); fireEvent.click(owner); });
  wait(500);
  expect(queryBar()).toBeNull();
});
