// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ReplyQuoteButton,
  computeClampedQuotePosition,
  getSelectionRect,
  trimCodeBlankEdgeLines,
} from "./ReplyQuoteButton.tsx";

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("trimCodeBlankEdgeLines", () => {
  it("keeps leading indentation and internal blank lines while trimming blank outer lines", () => {
    expect(
      trimCodeBlankEdgeLines("\n   \n  if (ok) {\n\n    run();\n  }\n  \n"),
    ).toBe("  if (ok) {\n\n    run();\n  }");
  });

  it("normalizes CRLF and CR line endings", () => {
    expect(trimCodeBlankEdgeLines("\r\n  alpha();\r\n  beta();\r\n")).toBe("  alpha();\n  beta();");
  });

  it("returns empty string when only whitespace and blank lines are selected", () => {
    expect(trimCodeBlankEdgeLines("   \n\t\n  ")).toBe("");
  });
});

describe("getSelectionRect", () => {
  it("returns the last non-empty client rect on multiline selection and skips trailing zero-width rect", () => {
    const firstLine = new DOMRect(16, 180, 350, 22);
    const lastLine = new DOMRect(16, 204, 112, 22);
    const trailingCaret = new DOMRect(16, 228, 0, 22);
    const rects = [firstLine, lastLine, trailingCaret];
    const range = document.createRange();
    Object.defineProperty(range, "getBoundingClientRect", { value: () => new DOMRect(16, 180, 350, 70) });
    Object.defineProperty(range, "getClientRects", {
      value: () => ({ length: rects.length, item: (i: number) => rects[i] ?? null }),
    });
    expect(getSelectionRect(range)).toBe(lastLine);
  });
});

const mobileViewport = { left: 0, top: 0, width: 390, height: 844 };
const scrollerRect = new DOMRect(0, 56, 390, 680);
const buttonSize = { width: 76, height: 44 };

describe("computeClampedQuotePosition placement", () => {
  it("places button below and to the bottom-right of the last selected line on 390px mobile viewport", () => {
    const pos = computeClampedQuotePosition({
      selectionRect: new DOMRect(120, 200, 150, 24), scrollerRect, viewport: mobileViewport, buttonSize,
    });
    expect(pos).toEqual({ top: 232, left: 278 });
  });

  it("clamps horizontal position inside viewport when selection touches left or right edge", () => {
    const leftEdge = computeClampedQuotePosition({
      selectionRect: new DOMRect(-20, 200, 10, 20), scrollerRect, viewport: mobileViewport, buttonSize,
    });
    expect(leftEdge).toEqual({ top: 228, left: 8 });
    const rightEdge = computeClampedQuotePosition({
      selectionRect: new DOMRect(370, 200, 20, 20), scrollerRect, viewport: mobileViewport, buttonSize,
    });
    expect(rightEdge).toEqual({ top: 228, left: 306 });
  });

  it("keeps entire 44px button inside viewport when selection is near bottom edge", () => {
    const nearBottom = computeClampedQuotePosition({
      selectionRect: new DOMRect(100, 790, 120, 24),
      scrollerRect: new DOMRect(0, 56, 390, 788),
      viewport: mobileViewport, buttonSize,
    });
    expect(nearBottom).toEqual({ top: 792, left: 228 });
  });
});

describe("computeClampedQuotePosition visibility and visualViewport", () => {
  it("returns null when selection has scrolled completely outside visible scroller", () => {
    expect(computeClampedQuotePosition({
      selectionRect: new DOMRect(40, 20, 120, 20), scrollerRect, viewport: mobileViewport, buttonSize,
    })).toBeNull();
    expect(computeClampedQuotePosition({
      selectionRect: new DOMRect(40, 750, 120, 20), scrollerRect, viewport: mobileViewport, buttonSize,
    })).toBeNull();
  });

  it("respects visualViewport offset and shrunk height when soft keyboard is visible", () => {
    const pos = computeClampedQuotePosition({
      selectionRect: new DOMRect(100, 480, 120, 20), scrollerRect,
      viewport: { left: 0, top: 10, width: 390, height: 500 }, buttonSize,
    });
    expect(pos).toEqual({ top: 458, left: 228 });
  });
});

function QuoteHarness(): ReactElement {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  return (
    <div ref={scrollRef} data-testid="quote-scroller">
      <article data-quote-reply="true">
        <div data-quote-content="true">
          <p data-testid="quote-para">First selection target and second selection target.</p>
        </div>
      </article>
      <ReplyQuoteButton locale="zh-CN" scrollRef={scrollRef} onQuote={() => undefined} />
    </div>
  );
}

function selectTextInPara(para: HTMLElement, start: number, end: number): void {
  const textNode = para.firstChild;
  if (!(textNode instanceof Text)) throw new Error("missing paragraph text node");
  const sel = document.getSelection();
  if (sel === null) throw new Error("missing selection");
  sel.removeAllRanges();
  const range = document.createRange();
  range.setStart(textNode, start);
  range.setEnd(textNode, end);
  sel.addRange(range);
}

it("updates ReplyQuoteButton immediately on 0ms macrotask when selectionchange fires right after mouseup", () => {
  vi.useFakeTimers();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });

  let activeRect = new DOMRect(40, 180, 100, 22);
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => activeRect);
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() =>
    Object.assign([activeRect], { item: (i: number) => (i === 0 ? activeRect : null) }),
  );

  render(<QuoteHarness />);
  Object.defineProperty(screen.getByTestId("quote-scroller"), "getBoundingClientRect", { value: () => scrollerRect });
  const para = screen.getByTestId("quote-para");

  selectTextInPara(para, 0, 15);
  act(() => {
    document.dispatchEvent(new Event("selectionchange"));
    fireEvent.mouseUp(para);
    vi.advanceTimersByTime(0);
  });
  expect(Number.parseFloat(screen.getByTestId("reply-quote-button").style.top)).toBe(210);
  expect(Number.parseFloat(screen.getByTestId("reply-quote-button").style.left)).toBe(148);

  activeRect = new DOMRect(40, 240, 180, 22);
  selectTextInPara(para, 0, 32);
  act(() => {
    fireEvent.mouseUp(para);
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(0);
  });
  expect(Number.parseFloat(screen.getByTestId("reply-quote-button").style.top)).toBe(270);
  expect(Number.parseFloat(screen.getByTestId("reply-quote-button").style.left)).toBe(228);
});

it("does not flash ReplyQuoteButton synchronously on mouseup when clicking inside selection collapses it before 0ms macrotask", () => {
  vi.useFakeTimers();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });

  const rect = new DOMRect(40, 180, 100, 22);
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => rect);
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() =>
    Object.assign([rect], { item: (i: number) => (i === 0 ? rect : null) }),
  );

  render(<QuoteHarness />);
  Object.defineProperty(screen.getByTestId("quote-scroller"), "getBoundingClientRect", { value: () => scrollerRect });
  const para = screen.getByTestId("quote-para");

  selectTextInPara(para, 0, 15);
  act(() => {
    fireEvent.mouseUp(para);
    vi.advanceTimersByTime(0);
  });
  expect(screen.queryByTestId("reply-quote-button")).not.toBeNull();

  act(() => {
    fireEvent.mouseDown(para);
    fireEvent.mouseUp(para);
  });
  expect(screen.queryByTestId("reply-quote-button")).toBeNull();

  act(() => {
    document.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(200);
  });
  expect(screen.queryByTestId("reply-quote-button")).toBeNull();
});
