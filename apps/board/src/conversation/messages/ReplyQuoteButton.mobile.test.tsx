// @vitest-environment happy-dom
import type { Locale } from "@orca-board/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, type ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ComposerQuote } from "../composer/composer-quote-format.ts";
import { ReplyQuoteButton } from "./ReplyQuoteButton.tsx";

const CODE_BLOCK_CLASS = "message-code-block";

function mockCoarsePointer(initial: boolean): { readonly setMatches: (next: boolean) => void } {
  let matches = initial;
  const listeners = new Set<() => void>();
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query === "(pointer: coarse)" ? matches : false,
      media: query,
      addEventListener: (event: string, cb: () => void) => { if (event === "change") listeners.add(cb); },
      removeEventListener: (event: string, cb: () => void) => { if (event === "change") listeners.delete(cb); },
    }),
  });
  return { setMatches: (next) => { matches = next; for (const cb of listeners) cb(); } };
}

function DockedQuoteHarness(props: { readonly locale?: Locale; readonly onQuote?: (quote: ComposerQuote) => void }): ReactElement {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  return (
    <div className="conversation-scroll-wrap">
      <div ref={scrollRef} data-testid="conversation-scroll">
        <article data-quote-reply="true">
          <div data-quote-content="true">
            <p data-testid="top-para">Top reply sentence for quote check.</p>
            <p data-testid="bottom-para">Bottom reply sentence for quote check.</p>
            <pre className={CODE_BLOCK_CLASS}>
              <code data-testid="code-block">{"  const value = 42;\n  return value;"}</code>
            </pre>
          </div>
        </article>
      </div>
      <ReplyQuoteButton locale={props.locale ?? "zh-CN"} scrollRef={scrollRef} onQuote={props.onQuote ?? (() => undefined)} />
    </div>
  );
}

function selectAndFlush(testId: string, start: number, end?: number): void {
  const node = screen.getByTestId(testId).firstChild;
  if (!(node instanceof Text)) throw new Error("missing text node");
  const sel = document.getSelection();
  if (sel === null) throw new Error("missing selection");
  sel.removeAllRanges();
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end ?? node.data.length);
  sel.addRange(range);
  act(() => { document.dispatchEvent(new Event("selectionchange")); vi.advanceTimersByTime(200); });
}

function collapseSelection(): void {
  document.getSelection()?.removeAllRanges();
  document.dispatchEvent(new Event("selectionchange"));
}

function mockSelectionRect(getRect: () => DOMRect): void {
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => getRect());
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() => {
    const rect = getRect();
    return Object.assign([rect], { item: (i: number) => (i === 0 ? rect : null) });
  });
}

function mockScrollerRect(rect: DOMRect): HTMLElement {
  const scroller = screen.getByTestId("conversation-scroll");
  Object.defineProperty(scroller, "getBoundingClientRect", { value: () => rect });
  return scroller;
}

function mockButtonRect(rect: DOMRect): HTMLButtonElement {
  const button = screen.getByTestId("reply-quote-button");
  if (!(button instanceof HTMLButtonElement)) throw new Error("expected button");
  Object.defineProperty(button, "getBoundingClientRect", { configurable: true, value: () => rect });
  return button;
}

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalMatchMedia !== undefined) Object.defineProperty(window, "matchMedia", originalMatchMedia);
});

it("#736 renders a docked bar outside the scroller with constant position on coarse pointer", () => {
  vi.useFakeTimers();
  mockCoarsePointer(true);
  let activeRect = new DOMRect(20, 90, 180, 22);
  mockSelectionRect(() => activeRect);

  render(<DockedQuoteHarness locale="zh-CN" />);
  const scroller = mockScrollerRect(new DOMRect(0, 56, 390, 680));
  selectAndFlush("top-para", 0, 24);

  const bar = screen.getByTestId("reply-quote-bar");
  const button = screen.getByTestId("reply-quote-button");
  expect(scroller.contains(bar)).toBe(false);
  expect(bar.className).toContain("shrink-0");
  expect(button.className).not.toContain("fixed");
  expect(button.getAttribute("aria-label")).toBeNull();
  expect(button.style.top).toBe("");
  expect(button.style.left).toBe("");
  expect(button.textContent).toContain("引用所选文字");
  expect(button.textContent).toContain("Top reply sentence for q");

  activeRect = new DOMRect(20, 560, 200, 22);
  selectAndFlush("bottom-para", 0, 26);
  const updatedButton = screen.getByTestId("reply-quote-button");
  expect(updatedButton.style.top).toBe("");
  expect(updatedButton.style.left).toBe("");
  expect(updatedButton.textContent).toContain("Bottom reply sentence for");
});

it("#736 keeps the bar mounted when WebKit collapses selection on touchstart/pointerdown and triggers onQuote on click", () => {
  vi.useFakeTimers();
  mockCoarsePointer(true);
  const onQuote = vi.fn<(quote: ComposerQuote) => void>();

  render(<DockedQuoteHarness locale="en" onQuote={onQuote} />);
  selectAndFlush("code-block", 0);
  const button = mockButtonRect(new DOMRect(12, 600, 366, 44));
  expect(button.textContent).toContain("Quote selected text");
  expect(button.textContent).toContain("const value = 42;");
  expect(button.innerHTML).toContain("font-mono");

  act(() => {
    fireEvent.touchStart(button);
    fireEvent.pointerDown(button);
    collapseSelection();
    fireEvent.touchEnd(button, { changedTouches: [{ clientX: 120, clientY: 620 }] });
    fireEvent.pointerUp(button, { clientX: 120, clientY: 620 });
    vi.advanceTimersByTime(50);
  });
  expect(screen.queryByTestId("reply-quote-button")).not.toBeNull();
  act(() => { fireEvent.click(button); });
  expect(onQuote).toHaveBeenCalledTimes(1);
  expect(onQuote).toHaveBeenCalledWith({ text: "  const value = 42;\n  return value;", fromCode: true });
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();
});

it("#736 hides the docked bar when selection collapses outside a press and unlocks after pointercancel", () => {
  vi.useFakeTimers();
  mockCoarsePointer(true);
  render(<DockedQuoteHarness locale="zh-CN" />);
  selectAndFlush("top-para", 0, 18);
  const button = screen.getByTestId("reply-quote-button");
  act(() => { fireEvent.touchStart(button); fireEvent.pointerCancel(document); collapseSelection(); });
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();
});

it("#736 falls back to floating mode when matchMedia is unavailable even on narrow 390px viewport", () => {
  vi.useFakeTimers();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
  Object.defineProperty(window, "matchMedia", { configurable: true, value: undefined });
  mockSelectionRect(() => new DOMRect(40, 200, 120, 22));
  render(<DockedQuoteHarness locale="zh-CN" />);
  mockScrollerRect(new DOMRect(0, 56, 390, 680));
  selectAndFlush("top-para", 0, 16);
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();
  const button = screen.getByTestId("reply-quote-button");
  expect(button.className).toContain("fixed");
  expect(button.style.top).toBe("230px");
});

it("#736 switches between floating pill and docked bar when matchMedia change fires", () => {
  vi.useFakeTimers();
  const media = mockCoarsePointer(false);
  mockSelectionRect(() => new DOMRect(40, 200, 120, 22));
  render(<DockedQuoteHarness locale="zh-CN" />);
  mockScrollerRect(new DOMRect(0, 56, 390, 680));
  selectAndFlush("top-para", 0, 16);
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();
  expect(screen.getByTestId("reply-quote-button").className).toContain("fixed");

  act(() => { media.setMatches(true); });
  expect(screen.queryByTestId("reply-quote-bar")).not.toBeNull();
  expect(screen.getByTestId("reply-quote-button").className).not.toContain("fixed");

  act(() => { media.setMatches(false); });
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();
  expect(screen.getByTestId("reply-quote-button").className).toContain("fixed");
});

it("#736 scrolls the scroller when the docked bar would cover a selection near the bottom without clipping the top", () => {
  vi.useFakeTimers();
  mockCoarsePointer(true);
  let activeRect = new DOMRect(20, 620, 180, 22);
  mockSelectionRect(() => activeRect);
  render(<DockedQuoteHarness locale="zh-CN" />);
  const scroller = mockScrollerRect(new DOMRect(0, 56, 390, 580));
  scroller.scrollTop = 100;

  selectAndFlush("bottom-para", 0, 26);
  expect(scroller.scrollTop).toBe(114);

  activeRect = new DOMRect(20, 66, 200, 620);
  selectAndFlush("top-para", 0, 24);
  expect(scroller.scrollTop).toBe(116);
});

it("#817/#871 defers docked bar mount and bottom scroll nudge while touch is held and flushes both on touchend", () => {
  vi.useFakeTimers(); mockCoarsePointer(true);
  mockSelectionRect(() => new DOMRect(20, 620, 180, 22));
  render(<DockedQuoteHarness locale="zh-CN" />);
  const scroller = mockScrollerRect(new DOMRect(0, 56, 390, 580));
  scroller.scrollTop = 100;
  const para = screen.getByTestId("bottom-para");
  act(() => { fireEvent.touchStart(para, { touches: [{ clientX: 60, clientY: 630 }] }); });
  selectAndFlush("bottom-para", 0, 26);
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();
  expect(scroller.scrollTop).toBe(100);
  act(() => { fireEvent.touchEnd(para, { touches: [], changedTouches: [{ clientX: 60, clientY: 630 }] }); vi.advanceTimersByTime(16); });
  expect(screen.queryByTestId("reply-quote-bar")).not.toBeNull();
  expect(scroller.scrollTop).toBe(114);
});

it("#736 does not dismiss the docked bar when a 150ms debounce fires during a press and still fires onQuote", () => {
  vi.useFakeTimers();
  mockCoarsePointer(true);
  const onQuote = vi.fn<(quote: ComposerQuote) => void>();
  render(<DockedQuoteHarness locale="zh-CN" onQuote={onQuote} />);
  selectAndFlush("top-para", 0, 18);
  const button = mockButtonRect(new DOMRect(12, 600, 366, 44));

  const emptyText = document.createTextNode("   ");
  screen.getByTestId("top-para").appendChild(emptyText);
  act(() => {
    const sel = document.getSelection();
    if (sel === null || sel.rangeCount === 0) throw new Error("missing selection");
    sel.getRangeAt(0).setStart(emptyText, 0);
    sel.getRangeAt(0).setEnd(emptyText, 3);
    document.dispatchEvent(new Event("selectionchange"));
    fireEvent.touchStart(button);
    fireEvent.pointerDown(button);
    vi.advanceTimersByTime(200);
    fireEvent.touchEnd(button, { changedTouches: [{ clientX: 120, clientY: 620 }] });
    fireEvent.pointerUp(button, { clientX: 120, clientY: 620 });
    vi.advanceTimersByTime(50);
  });

  expect(screen.queryByTestId("reply-quote-bar")).not.toBeNull();
  act(() => { fireEvent.click(button); });
  expect(onQuote).toHaveBeenCalledTimes(1);
  expect(onQuote).toHaveBeenCalledWith({ text: "Top reply sentence", fromCode: false });
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();
});

it("#736 immediately releases the lock and hides the bar when sliding outside the button or on touchcancel", () => {
  vi.useFakeTimers();
  mockCoarsePointer(true);
  render(<DockedQuoteHarness locale="zh-CN" />);

  selectAndFlush("top-para", 0, 18);
  let button = mockButtonRect(new DOMRect(12, 600, 366, 44));
  act(() => { fireEvent.touchStart(button); fireEvent.pointerDown(button); collapseSelection(); fireEvent.pointerUp(button, { clientX: 120, clientY: 500 }); });
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();

  selectAndFlush("top-para", 0, 18);
  button = mockButtonRect(new DOMRect(12, 600, 366, 44));
  act(() => { fireEvent.touchStart(button); collapseSelection(); fireEvent.touchEnd(button, { changedTouches: [{ clientX: 390, clientY: 620 }] }); });
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();

  selectAndFlush("top-para", 0, 18);
  button = mockButtonRect(new DOMRect(12, 600, 366, 44));
  act(() => { fireEvent.touchStart(button); collapseSelection(); fireEvent.touchCancel(document); });
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();
});

it("#736 holds the lock while waiting for click on inside release and auto-releases after the 400ms fallback", () => {
  vi.useFakeTimers();
  mockCoarsePointer(true);
  render(<DockedQuoteHarness locale="zh-CN" />);

  selectAndFlush("top-para", 0, 18);
  let button = mockButtonRect(new DOMRect(12, 600, 366, 44));
  act(() => { fireEvent.touchStart(button); fireEvent.pointerDown(button); collapseSelection(); fireEvent.pointerUp(button, { clientX: 120, clientY: 620 }); vi.advanceTimersByTime(350); });
  expect(screen.queryByTestId("reply-quote-bar")).not.toBeNull();
  act(() => { vi.advanceTimersByTime(60); });
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();

  selectAndFlush("top-para", 0, 18);
  button = mockButtonRect(new DOMRect(12, 600, 366, 44));
  act(() => { fireEvent.touchStart(button); collapseSelection(); fireEvent.touchEnd(button, { changedTouches: [{ clientX: 120, clientY: 620 }] }); vi.advanceTimersByTime(350); });
  expect(screen.queryByTestId("reply-quote-bar")).not.toBeNull();
  act(() => { vi.advanceTimersByTime(60); });
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();
});

it("#736 keeps the docked bar open when clicking bar padding and hides it on Escape", () => {
  vi.useFakeTimers();
  mockCoarsePointer(true);
  render(<DockedQuoteHarness locale="zh-CN" />);
  selectAndFlush("top-para", 0, 18);

  let bar = screen.getByTestId("reply-quote-bar");
  act(() => { fireEvent.pointerDown(bar); fireEvent.mouseDown(bar); fireEvent.pointerUp(bar); fireEvent.mouseUp(bar); vi.advanceTimersByTime(500); });
  expect(screen.queryByTestId("reply-quote-bar")).not.toBeNull();

  act(() => { fireEvent.pointerDown(bar); fireEvent.mouseDown(bar); collapseSelection(); vi.advanceTimersByTime(200); });
  expect(screen.queryByTestId("reply-quote-bar")).not.toBeNull();
  act(() => { fireEvent.pointerUp(bar); fireEvent.mouseUp(bar); vi.advanceTimersByTime(450); });
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();

  selectAndFlush("top-para", 0, 18);
  bar = screen.getByTestId("reply-quote-bar");
  expect(bar).not.toBeNull();
  act(() => { fireEvent.keyDown(document, { key: "Escape" }); });
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();
});

it("#736 falls back to legacy addListener/removeListener when addEventListener is missing", () => {
  vi.useFakeTimers();
  let matches = false;
  const legacyListeners = new Set<() => void>();
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query === "(pointer: coarse)" ? matches : false,
      media: query,
      addListener: (cb: () => void) => { legacyListeners.add(cb); },
      removeListener: (cb: () => void) => { legacyListeners.delete(cb); },
    }),
  });
  mockSelectionRect(() => new DOMRect(40, 200, 120, 22));
  render(<DockedQuoteHarness locale="zh-CN" />);
  mockScrollerRect(new DOMRect(0, 56, 390, 680));
  selectAndFlush("top-para", 0, 16);
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();

  act(() => { matches = true; for (const cb of legacyListeners) cb(); });
  expect(screen.queryByTestId("reply-quote-bar")).not.toBeNull();
});
