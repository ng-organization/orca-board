// @vitest-environment happy-dom
// 触屏的底部引用条（#736，照决定第 97 条）：滚动区外的一行；按住引用按钮期间不被系统折叠选区收掉；什么情况下放手；
// 以及按 (pointer: coarse) 在底部引用条和浮层之间切换。
import { act, fireEvent, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import {
  changeSelection, clearSelection, dispatchDownLikeBrowser, DOCKED_BOTTOM, expectDockedBar, mountReplies, placeSelection, queryBar, queryButton, selectSpan, setRange,
  setupQuoteTests, stubPhoneWindow, wait, type MediaApi, type Pointer,
} from "../../testing/conversation/reply-quote-touch-test-fixture.tsx";
import { findTextNode } from "./quote-selection-test-fixture.tsx";
import { replyBlock, replyElement } from "./reply-markdown-test-fixture.tsx";

const FIRST = "结论。后文紧跟着写", SECOND = "「按住」、（别挡）iOS 27.3 Safari";
const CODE = "  const value = 42;\n  return value;";
const REPLY_TEXT = `**结论。**后文紧跟着写，中间不加空格。\n\n第二段：${SECOND}。\n\n\`\`\`ts\n${CODE}\n\`\`\``;
const BUTTON_RECT = new DOMRect(12, 600, 366, 44);
const INSIDE = { clientX: 120, clientY: 620 };

setupQuoteTests();

function mount(pointer: Pointer = "coarse", options: Parameters<typeof mountReplies>[2] = {}) {
  const env = mountReplies(pointer, [replyBlock("r-1", REPLY_TEXT)], options);
  const reply = replyElement("r-1");
  return { ...env, reply, selectFirst: () => { changeSelection(() => { selectSpan(reply, "结论。", "后文紧跟着写"); }); } };
}

/** 引用按钮量成 366×44，松手点落在里面还是外面才分得清。 */
function placedButton(): HTMLElement {
  const button = screen.getByTestId("reply-quote-button");
  Object.defineProperty(button, "getBoundingClientRect", { configurable: true, value: () => BUTTON_RECT });
  return button;
}

/** 选中一段、按住引用按钮，这时 WebKit 把选区折叠掉。touchOnly：选区折叠时只来了 touchstart，没有 pointerdown。 */
function pressThenCollapse(env: ReturnType<typeof mount>, touchOnly: boolean): HTMLElement {
  env.selectFirst();
  const button = placedButton();
  act(() => { fireEvent.touchStart(button); if (!touchOnly) fireEvent.pointerDown(button); });
  changeSelection(clearSelection, 0);
  expect(queryBar()).not.toBeNull();
  return button;
}

it("引用条挂在滚动区外、不带浮层坐标，换一段选区只换预览文字", () => {
  const { scroller, reply, selectFirst } = mount();
  selectFirst();
  const button = expectDockedBar(scroller, FIRST);
  expect(button.textContent).toContain("引用所选文字");
  expect(button.getAttribute("aria-label")).toBeNull();
  changeSelection(() => { selectSpan(reply, SECOND); });
  expect(expectDockedBar(scroller, SECOND)).toBe(button);
  expect(button.className).not.toContain("fixed");
  expect([button.style.top, button.style.left]).toEqual(["", ""]);
});

it("选中代码后按下引用按钮，WebKit 先折叠选区、隔一会儿才来 click：引用条不收，代码带着缩进引用出去", () => {
  const { onQuote } = mount("coarse", { locale: "en" });
  const pre = document.querySelector("pre.message-code-block");
  if (!(pre instanceof HTMLElement)) throw new Error("code block not rendered");
  changeSelection(() => { const code = findTextNode(pre, "const value"); setRange(code, 0, code, code.data.length); });
  const button = placedButton();
  expect(button.textContent).toContain("Quote selected text");
  expect(button.textContent).toContain("const value = 42;");
  expect(button.innerHTML).toContain("font-mono");
  act(() => { fireEvent.touchStart(button); fireEvent.pointerDown(button); });
  changeSelection(clearSelection, 0);
  act(() => { fireEvent.touchEnd(button, { changedTouches: [INSIDE] }); fireEvent.pointerUp(button, INSIDE); });
  wait(50);
  act(() => { fireEvent.click(button); });
  expect(onQuote).toHaveBeenCalledTimes(1);
  expect(onQuote).toHaveBeenCalledWith({ text: CODE, fromCode: true });
  expect(queryBar()).toBeNull();
});

it("按住引用按钮时防抖到点、选区只剩空白：引用条不收，松手照常引用原来那段", () => {
  const { reply, onQuote, selectFirst } = mount();
  selectFirst();
  const button = placedButton();
  const blank = document.createTextNode("   ");
  findTextNode(reply, "后文紧跟着写").after(blank);
  changeSelection(() => { setRange(blank, 0, blank, 3); }, 0);
  act(() => { fireEvent.touchStart(button); fireEvent.pointerDown(button); });
  wait(200);
  act(() => { fireEvent.touchEnd(button, { changedTouches: [INSIDE] }); fireEvent.pointerUp(button, INSIDE); });
  wait(50);
  expect(queryBar()).not.toBeNull();
  act(() => { fireEvent.click(button); });
  expect(onQuote).toHaveBeenCalledTimes(1);
  expect(onQuote).toHaveBeenCalledWith({ text: FIRST, fromCode: false });
  expect(queryBar()).toBeNull();
});

it.each([
  { label: "手指滑到按钮上方再松手（pointerup）", touchOnly: false, release: (button: HTMLElement) => { fireEvent.pointerUp(button, { clientX: 120, clientY: 500 }); } },
  { label: "手指滑到按钮右边再松手（touchend）", touchOnly: true, release: (button: HTMLElement) => { fireEvent.touchEnd(button, { changedTouches: [{ clientX: 390, clientY: 620 }] }); } },
  { label: "系统发 touchcancel", touchOnly: true, release: () => { fireEvent.touchCancel(document); } },
  { label: "系统发 pointercancel", touchOnly: false, release: () => { fireEvent.pointerCancel(document); } },
])("按住引用按钮、选区已折叠，$label：引用条立刻收起，再选一段照常弹出", ({ touchOnly, release }) => {
  const env = mount();
  const button = pressThenCollapse(env, touchOnly);
  act(() => { release(button); });
  expect(queryBar()).toBeNull();
  env.selectFirst();
  expect(queryBar()).not.toBeNull();
});

it("按住引用按钮时被系统 cancel，之后选区才折叠：引用条照样收起", () => {
  mount().selectFirst();
  act(() => { fireEvent.touchStart(placedButton()); fireEvent.pointerCancel(document); });
  expect(queryBar()).not.toBeNull();
  changeSelection(clearSelection, 0);
  expect(queryBar()).toBeNull();
});

it.each([
  { label: "pointerup", touchOnly: false, release: (button: HTMLElement) => { fireEvent.pointerUp(button, INSIDE); } },
  { label: "touchend", touchOnly: true, release: (button: HTMLElement) => { fireEvent.touchEnd(button, { changedTouches: [INSIDE] }); } },
])("在引用按钮上松手（$label）却没等来 click：先留着，400ms 后收起", ({ touchOnly, release }) => {
  const button = pressThenCollapse(mount(), touchOnly);
  act(() => { release(button); });
  wait(350);
  expect(queryBar()).not.toBeNull();
  wait(60);
  expect(queryBar()).toBeNull();
});

it("点引用条的留白处不收；按着留白时选区折叠，松手后才收", () => {
  mount().selectFirst();
  const bar = screen.getByTestId("reply-quote-bar");
  const down = (): void => { act(() => { fireEvent.pointerDown(bar); fireEvent.mouseDown(bar); }); };
  const up = (waitMs: number): void => { act(() => { fireEvent.pointerUp(bar); fireEvent.mouseUp(bar); }); wait(waitMs); };
  down();
  up(500);
  expect(queryBar()).not.toBeNull();
  down();
  changeSelection(clearSelection);
  expect(queryBar()).not.toBeNull();
  up(450);
  expect(queryBar()).toBeNull();
});

it("按 Escape 收起引用条", () => {
  mount().selectFirst();
  expect(queryBar()).not.toBeNull();
  act(() => { fireEvent.keyDown(document, { key: "Escape" }); });
  expect(queryBar()).toBeNull();
});

function expectPill(): void {
  expect(queryBar()).toBeNull();
  expect(queryButton()?.className).toContain("fixed");
}

it.each<{ label: string; api: MediaApi }>([
  { label: "addEventListener", api: "modern" },
  { label: "旧浏览器的 addListener", api: "legacy" },
])("鼠标和触屏来回切换（matchMedia 用$label）：浮层和底部引用条跟着换", ({ api }) => {
  const { scroller, media, selectFirst } = mount("fine", { api });
  selectFirst();
  expectPill();
  media.switchTo("coarse");
  expect(expectDockedBar(scroller, FIRST).className).not.toContain("fixed");
  media.switchTo("fine");
  expectPill();
});

it("没有 matchMedia 时，手机宽的窗口也按鼠标算，出浮层", () => {
  stubPhoneWindow();
  const { scroller, selectFirst } = mount("fine", { api: "missing" });
  placeSelection(scroller, { bottom: DOCKED_BOTTOM - 100 });
  selectFirst();
  expectPill();
  expect(queryButton()?.style.top).toBe(`${String(DOCKED_BOTTOM - 100 + 8)}px`);
});

it("按下停靠引用条留白处与按钮时阻止 pointerdown 和 mousedown 默认行为并保住选区", () => {
  stubPhoneWindow();
  const { scroller, reply } = mount();
  placeSelection(scroller, { bottom: 200 });
  changeSelection(() => { selectSpan(reply, "结论。", "后文紧跟着写"); }, 200);

  const bar = screen.getByTestId("reply-quote-bar");
  const button = screen.getByTestId("reply-quote-button");
  const barPointerDown = dispatchDownLikeBrowser(bar, "pointerdown");
  const barMouseDown = dispatchDownLikeBrowser(bar, "mousedown");
  const btnPointerDown = dispatchDownLikeBrowser(button, "pointerdown");
  const btnMouseDown = dispatchDownLikeBrowser(button, "mousedown");

  expect(barPointerDown.defaultPrevented).toBe(true);
  expect(barMouseDown.defaultPrevented).toBe(true);
  expect(btnPointerDown.defaultPrevented).toBe(true);
  expect(btnMouseDown.defaultPrevented).toBe(true);
  expect(document.getSelection()?.isCollapsed).toBe(false);
  expect(document.getSelection()?.toString()).toBe(FIRST);
});
