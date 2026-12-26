// 引用按钮测试的共用夹具：触屏 / 鼠标切换、滚动区和选区的几何桩、手指按下到抬起的事件序列、改选区。
// happy-dom 量不出版面，几何一律用桩：滚动区可视区 56–636；页面上一有 reply-quote-bar，底边就缩到 579
// （引用条是滚动区外的一行，挂出来把滚动区顶矮 57px）。真实排版和真实手势由浏览器测试守。
import type { Locale } from "@orca-board/i18n";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { findTextNode } from "../../conversation/messages/quote-selection-test-fixture.tsx";
import { renderConversation } from "../../conversation/messages/reply-markdown-test-fixture.tsx";

const SCROLLER_HEIGHT = 580;
const BAR_HEIGHT = 57;
export const SCROLLER_TOP = 56;
export const FULL_BOTTOM = SCROLLER_TOP + SCROLLER_HEIGHT;
export const DOCKED_BOTTOM = FULL_BOTTOM - BAR_HEIGHT;
export const START_SCROLL_TOP = 120;
export const MARGIN = 8;
const LINE = { left: 16, width: 358, lastWidth: 150, height: 22 } as const;
export const SELECTION_RIGHT = LINE.left + LINE.lastWidth;
/** 选区防抖（150ms）已过；松手后挂条的等待（一帧左右）已过。 */
export const DEBOUNCE_PASSED_MS = 200;
export const ONE_FRAME_MS = 80;

export type Pointer = "coarse" | "fine";
/** modern：addEventListener；legacy：旧浏览器只有 addListener；missing：没有 matchMedia。 */
export type MediaApi = "modern" | "legacy" | "missing";

type WindowKey = "matchMedia" | "innerWidth" | "innerHeight";
const originalWindow = (["matchMedia", "innerWidth", "innerHeight"] as const).map((key: WindowKey) => ({ key, descriptor: Object.getOwnPropertyDescriptor(window, key) }));

export function setupQuoteTests(): void {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    document.getSelection()?.removeAllRanges();
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const { key, descriptor } of originalWindow) {
      if (descriptor === undefined) Reflect.deleteProperty(window, key);
      else Object.defineProperty(window, key, descriptor);
    }
  });
}

/** 窗口设成手机大小 390×844（happy-dom 默认 1024×768），每条测完自动还原。 */
export function stubPhoneWindow(): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
}

export function stubPointer(initial: Pointer, api: MediaApi = "modern"): { readonly switchTo: (next: Pointer) => void } {
  let pointer = initial;
  const listeners = new Set<() => void>();
  const listen = api === "legacy"
    ? { addListener: (cb: () => void) => { listeners.add(cb); }, removeListener: (cb: () => void) => { listeners.delete(cb); } }
    : {
      addEventListener: (type: string, cb: () => void) => { if (type === "change") listeners.add(cb); },
      removeEventListener: (type: string, cb: () => void) => { if (type === "change") listeners.delete(cb); },
    };
  const matchMedia = (media: string) => ({ media, matches: media === `(pointer: ${pointer})`, ...listen });
  Object.defineProperty(window, "matchMedia", { configurable: true, value: api === "missing" ? undefined : matchMedia });
  return { switchTo: (next) => { pointer = next; act(() => { for (const cb of listeners) cb(); }); } };
}

export const queryBar = (): HTMLElement | null => screen.queryByTestId("reply-quote-bar");
export const queryButton = (): HTMLElement | null => screen.queryByTestId("reply-quote-button");

export interface MountedReplies {
  readonly scroller: HTMLElement;
  readonly onQuote: ReturnType<typeof renderConversation>["onQuote"];
  readonly media: ReturnType<typeof stubPointer>;
}

/** 渲染真实的对话列表和 Markdown 排版，滚动区停在 scrollTop=120。 */
export function mountReplies(
  pointer: Pointer,
  blocks: Parameters<typeof renderConversation>[0],
  options: { readonly locale?: Locale; readonly api?: MediaApi } = {},
): MountedReplies {
  const media = stubPointer(pointer, options.api);
  const { onQuote } = renderConversation(blocks, { locale: options.locale ?? "zh-CN" });
  const scroller = screen.getByTestId("conversation-scroll");
  const rect = (): DOMRect => new DOMRect(0, SCROLLER_TOP, 390, queryBar() === null ? SCROLLER_HEIGHT : SCROLLER_HEIGHT - BAR_HEIGHT);
  Object.defineProperty(scroller, "getBoundingClientRect", { configurable: true, value: rect });
  scroller.scrollTop = START_SCROLL_TOP;
  return { scroller, onQuote, media };
}

interface SelectionPlace {
  /** 选区最后一行的底边（scrollTop=120 时）。 */
  readonly bottom: number;
  readonly lines?: number;
  /** 整段选区的顶边，默认按行数往上推。 */
  readonly top?: number;
  /** false：选区位置不跟着 scrollTop 走，重复补滚会累加出来。 */
  readonly followScroll?: boolean;
}

/** 给选区定位置：每行一个矩形，最后一行较窄；scrollTop 每多 1px，选区就往上移 1px。再调一次就是挪位置。 */
export function placeSelection(scroller: HTMLElement, place: SelectionPlace): void {
  const { bottom, lines = 1, top = bottom - LINE.height * lines, followScroll = true } = place;
  const shift = (): number => (followScroll ? scroller.scrollTop - START_SCROLL_TOP : 0);
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(LINE.left, top - shift(), LINE.width, bottom - top));
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() => {
    const rects = [...Array(lines).keys()].map((i) =>
      new DOMRect(LINE.left, bottom - LINE.height * (lines - i) - shift(), i === lines - 1 ? LINE.lastWidth : LINE.width, LINE.height));
    return Object.assign(rects, { item: (i: number) => rects[i] ?? null });
  });
}

export const wait = (ms: number): void => { act(() => { vi.advanceTimersByTime(ms); }); };

/** 改选区（或清空），发 selectionchange，再等 waitMs。 */
export function changeSelection(change: () => void, waitMs = DEBOUNCE_PASSED_MS): void {
  act(() => { change(); document.dispatchEvent(new Event("selectionchange")); });
  wait(waitMs);
}

export function setRange(start: Node, startOffset: number, end: Node, endOffset: number): void {
  const sel = document.getSelection();
  if (sel === null) throw new Error("no selection object");
  sel.setBaseAndExtent(start, startOffset, end, endOffset);
}

/** 从 from 的第一个字选到 to 的最后一个字；原地改，不会中途折叠（真机拖把手也不会）。 */
export function selectSpan(root: HTMLElement, from: string, to: string = from): void {
  const start = findTextNode(root, from), end = findTextNode(root, to);
  setRange(start, start.data.indexOf(from), end, end.data.indexOf(to) + to.length);
}

export const clearSelection = (): void => { document.getSelection()?.removeAllRanges(); };

/** 含有这几个字的元素（手指就按在它上面）。 */
export const elementOf = (root: HTMLElement, text: string): Element => findTextNode(root, text).parentElement ?? root;

export interface Point { readonly x: number; readonly y: number }
const touchAt = (p: Point, id: number) => ({ identifier: id, clientX: p.x, clientY: p.y });
const pointerAt = (p: Point, id: number) => ({ pointerType: "touch", pointerId: id, clientX: p.x, clientY: p.y });

/** 一根手指按下（iOS Safari 次序：pointerdown 在前，touchstart 在后）；others 是已经按在屏上的手指。 */
export function press(target: Element, p: Point, id = 1, others: readonly Point[] = []): void {
  act(() => {
    fireEvent.pointerDown(target, { ...pointerAt(p, id), isPrimary: others.length === 0 });
    fireEvent.touchStart(target, { touches: [...others.map((o, i) => touchAt(o, i + 1)), touchAt(p, id)], changedTouches: [touchAt(p, id)] });
  });
}

export function moveFinger(target: Element, p: Point, id = 1): void {
  act(() => {
    fireEvent.pointerMove(target, pointerAt(p, id));
    fireEvent.touchMove(target, { touches: [touchAt(p, id)], changedTouches: [touchAt(p, id)] });
  });
}

/** 一根手指抬起（或被系统 cancel）；remaining 是还按在屏上的手指，空就是全部抬起。 */
export function lift(target: Element, p: Point, options: { readonly id?: number; readonly remaining?: readonly Point[]; readonly cancel?: boolean } = {}): void {
  const { id = 1, remaining = [], cancel = false } = options;
  act(() => {
    fireEvent[cancel ? "pointerCancel" : "pointerUp"](target, pointerAt(p, id));
    fireEvent[cancel ? "touchCancel" : "touchEnd"](target, { touches: remaining.map((o) => touchAt(o, id + 1)), changedTouches: [touchAt(p, id)] });
  });
}

/** 引用条在滚动区外、滚动区后面，是不会被压缩的一行，预览里有选中的字。返回里面的按钮。 */
export function expectDockedBar(scroller: HTMLElement, text: string): HTMLElement {
  const bar = screen.getByTestId("reply-quote-bar");
  expect(scroller.contains(bar)).toBe(false);
  expect(scroller.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(bar.className).toContain("shrink-0");
  expect(bar.className).not.toMatch(/\b(?:absolute|fixed|sticky)\b/u);
  const button = within(bar).getByRole("button");
  expect(button.textContent).toContain(text);
  return button;
}

const ON_BAR: Point = { x: 120, y: DOCKED_BOTTOM + 28 };

/** 手指按住引用按钮 heldMs，再松手点下去。 */
export function tapQuoteButton(button: HTMLElement, heldMs = 0): void {
  press(button, ON_BAR, 2);
  wait(heldMs);
  expect(queryButton()).toBe(button);
  lift(button, ON_BAR, { id: 2 });
  act(() => { fireEvent.click(button); });
}

export function dispatchDownLikeBrowser(target: HTMLElement, type: "pointerdown" | "mousedown"): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  act(() => {
    target.dispatchEvent(event);
    if (!event.defaultPrevented) {
      document.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    }
  });
  return event;
}
