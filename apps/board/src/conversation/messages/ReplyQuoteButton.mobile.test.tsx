// @vitest-environment happy-dom
import type { Locale } from "@orca-board/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, type ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ComposerQuote } from "../composer/composer-quote-format.ts";
import { ReplyQuoteButton } from "./ReplyQuoteButton.tsx";

const CODE_BLOCK_CLASS = "message-code-block";

interface CoarseMediaMock {
  readonly setMatches: (next: boolean) => void;
}

function mockCoarsePointer(initial: boolean): CoarseMediaMock {
  let matches = initial;
  const listeners = new Set<() => void>();
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query === "(pointer: coarse)" ? matches : false,
      media: query,
      addEventListener: (event: string, cb: () => void) => {
        if (event === "change") listeners.add(cb);
      },
      removeEventListener: (event: string, cb: () => void) => {
        if (event === "change") listeners.delete(cb);
      },
    }),
  });
  return {
    setMatches: (next: boolean) => {
      matches = next;
      for (const cb of listeners) cb();
    },
  };
}

function DockedQuoteHarness(props: {
  readonly locale?: Locale;
  readonly onQuote?: (quote: ComposerQuote) => void;
}): ReactElement {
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
      <ReplyQuoteButton
        locale={props.locale ?? "zh-CN"}
        scrollRef={scrollRef}
        onQuote={props.onQuote ?? (() => undefined)}
      />
    </div>
  );
}

function selectElementText(el: HTMLElement, start: number, end?: number): void {
  const node = el.firstChild;
  if (!(node instanceof Text)) throw new Error("missing text node");
  const sel = document.getSelection();
  if (sel === null) throw new Error("missing selection");
  sel.removeAllRanges();
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end ?? node.data.length);
  sel.addRange(range);
}

function mockSelectionRect(getRect: () => DOMRect): void {
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => getRect());
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() => {
    const rect = getRect();
    return Object.assign([rect], { item: (i: number) => (i === 0 ? rect : null) });
  });
}

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalMatchMedia !== undefined) {
    Object.defineProperty(window, "matchMedia", originalMatchMedia);
  }
});

it("#736 renders a docked bar outside the scroller with constant position on coarse pointer", () => {
  vi.useFakeTimers();
  mockCoarsePointer(true);
  let activeRect = new DOMRect(20, 90, 180, 22);
  mockSelectionRect(() => activeRect);

  render(<DockedQuoteHarness locale="zh-CN" />);
  const scroller = screen.getByTestId("conversation-scroll");
  Object.defineProperty(scroller, "getBoundingClientRect", { value: () => new DOMRect(0, 56, 390, 680) });

  selectElementText(screen.getByTestId("top-para"), 0, 24);
  act(() => {
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(200);
  });

  const bar = screen.getByTestId("reply-quote-bar");
  const button = screen.getByTestId("reply-quote-button");
  expect(scroller.contains(bar)).toBe(false);
  expect(bar.className).toContain("shrink-0");
  expect(button.className).not.toContain("fixed");
  expect(button.style.top).toBe("");
  expect(button.style.left).toBe("");
  expect(button.textContent).toContain("引用所选文字");
  expect(button.textContent).toContain("Top reply sentence for q");

  activeRect = new DOMRect(20, 560, 200, 22);
  selectElementText(screen.getByTestId("bottom-para"), 0, 26);
  act(() => {
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(200);
  });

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
  selectElementText(screen.getByTestId("code-block"), 0);
  act(() => {
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(200);
  });

  const button = screen.getByTestId("reply-quote-button");
  expect(button.textContent).toContain("Quote selected text");
  expect(button.textContent).toContain("const value = 42;");
  expect(button.innerHTML).toContain("font-mono");

  act(() => {
    fireEvent.touchStart(button);
    fireEvent.pointerDown(button);
    document.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(300);
  });

  expect(screen.queryByTestId("reply-quote-button")).not.toBeNull();
  act(() => {
    fireEvent.click(button);
  });

  expect(onQuote).toHaveBeenCalledTimes(1);
  expect(onQuote).toHaveBeenCalledWith({ text: "  const value = 42;\n  return value;", fromCode: true });
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();
});

it("#736 hides the docked bar when selection collapses outside a press and unlocks after pointercancel", () => {
  vi.useFakeTimers();
  mockCoarsePointer(true);

  render(<DockedQuoteHarness locale="zh-CN" />);
  selectElementText(screen.getByTestId("top-para"), 0, 18);
  act(() => {
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(200);
  });
  const button = screen.getByTestId("reply-quote-button");

  act(() => {
    fireEvent.touchStart(button);
    fireEvent.pointerCancel(document);
    document.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
  });

  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();
});

it("#736 falls back to floating mode when matchMedia is unavailable even on narrow 390px viewport", () => {
  vi.useFakeTimers();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
  Object.defineProperty(window, "matchMedia", { configurable: true, value: undefined });
  mockSelectionRect(() => new DOMRect(40, 200, 120, 22));

  render(<DockedQuoteHarness locale="zh-CN" />);
  Object.defineProperty(screen.getByTestId("conversation-scroll"), "getBoundingClientRect", {
    value: () => new DOMRect(0, 56, 390, 680),
  });

  selectElementText(screen.getByTestId("top-para"), 0, 16);
  act(() => {
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(200);
  });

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
  Object.defineProperty(screen.getByTestId("conversation-scroll"), "getBoundingClientRect", {
    value: () => new DOMRect(0, 56, 390, 680),
  });

  selectElementText(screen.getByTestId("top-para"), 0, 16);
  act(() => {
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(200);
  });
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();
  expect(screen.getByTestId("reply-quote-button").className).toContain("fixed");

  act(() => {
    media.setMatches(true);
  });
  expect(screen.queryByTestId("reply-quote-bar")).not.toBeNull();
  expect(screen.getByTestId("reply-quote-button").className).not.toContain("fixed");

  act(() => {
    media.setMatches(false);
  });
  expect(screen.queryByTestId("reply-quote-bar")).toBeNull();
  expect(screen.getByTestId("reply-quote-button").className).toContain("fixed");
});
