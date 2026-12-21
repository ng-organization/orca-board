// @vitest-environment happy-dom
// 验收测试：#817。iPhone 上长按 AI 回复选字时，底部引用条不能把系统拷贝菜单顶掉，也不能被重唤菜单的那一下收起：
// 一、对话贴底时选字期间滚动区缩高（引用条挂出来）不改滚动位置；没有选区或选区已折叠时照旧贴底。
// 二、手指还按着时挂出引用条不改滚动位置。
// 三、选区还有效时轻点选区不隐藏引用条；选区已折叠或不在 AI 回复里时照旧隐藏；电脑上鼠标按下照旧立刻隐藏。
// 四、引用条仍是滚动区外、输入框上方的一条（决定第 97 条、#736）。
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, type ReactElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findTextNode, fireTouchSelectionChange, renderList, selectSubstring, setSelection } from "./quote-selection-test-fixture.tsx";
import { ReplyQuoteButton } from "./ReplyQuoteButton.tsx";

const BAR = "reply-quote-bar";
const DOCKED_BAR_HEIGHT_PX = 57;
const SCROLL_HEIGHT_PX = 600;
const CLIENT_HEIGHT_PX = 400;
const AT_BOTTOM_SCROLL_TOP_PX = SCROLL_HEIGHT_PX - CLIENT_HEIGHT_PX;

const resizeCallbacks: (() => void)[] = [];
const originalResizeObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

class StubResizeObserver {
  constructor(cb: ResizeObserverCallback) {
    resizeCallbacks.push(() => { cb([], this); });
  }
  observe(): void { /* registered via constructor */ }
  unobserve(): void { /* noop */ }
  disconnect(): void { /* noop */ }
}

beforeEach(() => {
  resizeCallbacks.length = 0;
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: StubResizeObserver });
});

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalResizeObserver !== undefined) Object.defineProperty(globalThis, "ResizeObserver", originalResizeObserver);
  if (originalMatchMedia !== undefined) Object.defineProperty(window, "matchMedia", originalMatchMedia);
});

function mockPointer(coarse: boolean): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query === "(pointer: coarse)" ? coarse : false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  });
}

// ---- 一、选字期间滚动区缩高不改滚动位置 ----

/** 渲染对话列表，把滚动区量成 600 高内容、400 高可视，并停在最底下（贴底）。 */
function mountPinnedConversation(withQuote: boolean): { readonly scroller: HTMLElement; readonly shrinkBy: (px: number) => void } {
  renderList({ withQuote });
  const scroller = screen.getByTestId("conversation-scroll");
  const metrics = { clientHeight: CLIENT_HEIGHT_PX };
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => metrics.clientHeight });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => SCROLL_HEIGHT_PX });
  scroller.scrollTop = AT_BOTTOM_SCROLL_TOP_PX;
  fireEvent.scroll(scroller);
  return {
    scroller,
    shrinkBy: (px) => {
      metrics.clientHeight -= px;
      act(() => { for (const cb of resizeCallbacks) cb(); });
    },
  };
}

function replyTextNode(): Text {
  return findTextNode(screen.getByTestId("block-assistant-b-r2"), "Second reply body.");
}

function selectInReplyAndNotify(start: number, end: number): void {
  const node = replyTextNode();
  act(() => {
    setSelection(node, start, node, end);
    document.dispatchEvent(new Event("selectionchange"));
  });
}

it("#817 keeps scrollTop unchanged when the pinned scroller shrinks while a reply selection is active", () => {
  const { scroller, shrinkBy } = mountPinnedConversation(false);
  selectInReplyAndNotify(7, 17);
  shrinkBy(DOCKED_BAR_HEIGHT_PX);
  expect(document.getSelection()?.toString()).toBe("reply body");
  expect(scroller.scrollTop).toBe(AT_BOTTOM_SCROLL_TOP_PX);
});

it("#817 keeps scrollTop unchanged when the docked quote bar mounts on a coarse pointer and shrinks the scroller", () => {
  vi.useFakeTimers();
  mockPointer(true);
  const { scroller, shrinkBy } = mountPinnedConversation(true);
  selectInReplyAndNotify(7, 17);
  act(() => { vi.advanceTimersByTime(200); });
  expect(screen.queryByTestId(BAR)).not.toBeNull();
  shrinkBy(DOCKED_BAR_HEIGHT_PX);
  expect(scroller.scrollTop).toBe(AT_BOTTOM_SCROLL_TOP_PX);
  expect(screen.queryByTestId(BAR)).not.toBeNull();
});

it("#817 still sticks to the bottom on shrink when there is no selection", () => {
  const { scroller, shrinkBy } = mountPinnedConversation(false);
  document.getSelection()?.removeAllRanges();
  shrinkBy(DOCKED_BAR_HEIGHT_PX);
  expect(scroller.scrollTop).toBe(SCROLL_HEIGHT_PX);
});

it("#817 still sticks to the bottom on shrink when the selection is collapsed to a caret", () => {
  const { scroller, shrinkBy } = mountPinnedConversation(false);
  selectInReplyAndNotify(3, 3);
  shrinkBy(DOCKED_BAR_HEIGHT_PX);
  expect(document.getSelection()?.isCollapsed).toBe(true);
  expect(scroller.scrollTop).toBe(SCROLL_HEIGHT_PX);
});

it("#817 resumes sticking to the bottom on a later keyboard shrink once the selection is cleared", () => {
  const { scroller, shrinkBy } = mountPinnedConversation(false);
  selectInReplyAndNotify(7, 17);
  shrinkBy(DOCKED_BAR_HEIGHT_PX);
  expect(scroller.scrollTop).toBe(AT_BOTTOM_SCROLL_TOP_PX);
  act(() => {
    document.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
  });
  shrinkBy(160);
  expect(scroller.scrollTop).toBe(SCROLL_HEIGHT_PX);
});

// ---- 二、三：手指按住、轻点重唤菜单 ----

function QuoteHarness(): ReactElement {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  return (
    <div className="conversation-scroll-wrap">
      <div ref={scrollRef} data-testid="conversation-scroll">
        <p data-testid="owner-para">Owner message outside any reply.</p>
        <article data-quote-reply="true">
          <div data-quote-content="true">
            <p data-testid="top-para">Top reply sentence for quote check.</p>
            <p data-testid="bottom-para">Bottom reply sentence for quote check.</p>
          </div>
        </article>
      </div>
      <ReplyQuoteButton locale="zh-CN" scrollRef={scrollRef} onQuote={() => undefined} />
    </div>
  );
}

function selectText(testId: string, start: number, end: number): void {
  const node = screen.getByTestId(testId).firstChild;
  if (!(node instanceof Text)) throw new Error("missing text node");
  setSelection(node, start, node, end);
}

function selectAndFlush(testId: string, start: number, end: number): void {
  act(() => {
    selectText(testId, start, end);
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(200);
  });
}

function fingerDown(target: Element, y: number): void {
  fireEvent.touchStart(target, { touches: [{ clientX: 60, clientY: y }], changedTouches: [{ clientX: 60, clientY: y }] });
  fireEvent.pointerDown(target, { pointerType: "touch", clientX: 60, clientY: y });
}

function fingerUp(target: Element, y: number): void {
  fireEvent.touchEnd(target, { changedTouches: [{ clientX: 60, clientY: y }] });
  fireEvent.pointerUp(target, { pointerType: "touch", clientX: 60, clientY: y });
}

function showDockedBar(): void {
  vi.useFakeTimers();
  mockPointer(true);
  render(<QuoteHarness />);
  selectAndFlush("top-para", 0, 24);
  expect(screen.queryByTestId(BAR)).not.toBeNull();
}

it("#817/#871 defers docked bar mount and does not move scrollTop while the finger is still held near the bottom", () => {
  vi.useFakeTimers();
  mockPointer(true);
  const rect = new DOMRect(20, 620, 180, 22);
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => rect);
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() =>
    Object.assign([rect], { item: (i: number) => (i === 0 ? rect : null) }),
  );
  render(<QuoteHarness />);
  const scroller = screen.getByTestId("conversation-scroll");
  Object.defineProperty(scroller, "getBoundingClientRect", { value: () => new DOMRect(0, 56, 390, 580) });
  scroller.scrollTop = 100;
  const para = screen.getByTestId("bottom-para");

  act(() => { fingerDown(para, 630); });
  selectAndFlush("bottom-para", 0, 26);
  expect(screen.queryByTestId(BAR)).toBeNull();
  expect(scroller.scrollTop).toBe(100);

  act(() => { vi.advanceTimersByTime(1000); });
  expect(screen.queryByTestId(BAR)).toBeNull();
  expect(scroller.scrollTop).toBe(100);

  act(() => { fingerUp(para, 630); vi.advanceTimersByTime(500); });
  expect(screen.queryByTestId(BAR)).not.toBeNull();
  expect(scroller.scrollTop).toBe(114);
});

it("#817 keeps the docked bar when tapping the still-valid reply selection to bring back the iOS copy menu", () => {
  showDockedBar();
  const para = screen.getByTestId("top-para");
  act(() => { fingerDown(para, 120); });
  expect(screen.queryByTestId(BAR)).not.toBeNull();
  act(() => { fingerUp(para, 120); fireEvent.mouseDown(para); });
  expect(screen.queryByTestId(BAR)).not.toBeNull();
  act(() => { fireEvent.mouseUp(para); fireEvent.click(para); vi.advanceTimersByTime(500); });
  expect(document.getSelection()?.toString()).toBe("Top reply sentence for q");
  expect(screen.queryByTestId(BAR)).not.toBeNull();
  expect(screen.getByTestId("reply-quote-button").textContent).toContain("Top reply sentence for q");
});

it("#817 keeps the docked bar on a bare pointerdown and on a bare mousedown while the reply selection is still valid", () => {
  showDockedBar();
  const para = screen.getByTestId("bottom-para");
  act(() => { fireEvent.pointerDown(para, { pointerType: "touch" }); });
  expect(screen.queryByTestId(BAR)).not.toBeNull();
  act(() => { fireEvent.mouseDown(para); vi.advanceTimersByTime(500); });
  expect(screen.queryByTestId(BAR)).not.toBeNull();
});

it("#817 still hides the docked bar on pointerdown/mousedown once the selection is already collapsed", () => {
  showDockedBar();
  const para = screen.getByTestId("top-para");
  document.getSelection()?.removeAllRanges();
  act(() => { fireEvent.pointerDown(para, { pointerType: "touch" }); fireEvent.mouseDown(para); vi.advanceTimersByTime(200); });
  expect(screen.queryByTestId(BAR)).toBeNull();
});

it("#817 still hides the docked bar on pointerdown/mousedown when the selection has moved outside any reply", () => {
  showDockedBar();
  const owner = screen.getByTestId("owner-para");
  selectText("owner-para", 0, 13);
  act(() => { fireEvent.pointerDown(owner, { pointerType: "touch" }); fireEvent.mouseDown(owner); vi.advanceTimersByTime(200); });
  expect(document.getSelection()?.toString()).toBe("Owner message");
  expect(screen.queryByTestId(BAR)).toBeNull();
});

it("#817 still hides the docked bar when a tap elsewhere collapses the selection", () => {
  showDockedBar();
  const owner = screen.getByTestId("owner-para");
  act(() => { fingerDown(owner, 80); fingerUp(owner, 80); });
  act(() => {
    document.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    fireEvent.mouseDown(owner);
    fireEvent.mouseUp(owner);
    fireEvent.click(owner);
    vi.advanceTimersByTime(500);
  });
  expect(screen.queryByTestId(BAR)).toBeNull();
});

it("#817 keeps desktop behavior: a fine-pointer mousedown outside the pill hides it synchronously", () => {
  vi.useFakeTimers();
  mockPointer(false);
  render(<QuoteHarness />);
  selectAndFlush("top-para", 0, 24);
  expect(screen.queryByTestId(BAR)).toBeNull();
  expect(screen.getByTestId("reply-quote-button").className).toContain("fixed");
  act(() => { fireEvent.mouseDown(screen.getByTestId("top-para")); });
  expect(document.getSelection()?.isCollapsed).toBe(false);
  expect(screen.queryByTestId("reply-quote-button")).toBeNull();
});

// ---- 四、引用条仍是滚动区外的一条 ----

it("#817 keeps the docked bar as a shrink-0 row after the conversation scroller, not an overlay (#736, decision 97)", () => {
  vi.useFakeTimers();
  mockPointer(true);
  renderList();
  selectSubstring(replyTextNode(), "reply body");
  fireTouchSelectionChange();
  const scroller = screen.getByTestId("conversation-scroll");
  const bar = screen.getByTestId(BAR);
  expect(scroller.contains(bar)).toBe(false);
  expect(scroller.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(bar.className).toContain("shrink-0");
  expect(bar.className).not.toMatch(/\b(?:absolute|fixed|sticky)\b/u);
});
