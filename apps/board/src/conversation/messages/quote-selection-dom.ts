import type { ComposerQuote } from "../composer/composer-quote-format.ts";

export interface QuoteButtonPosition { readonly top: number; readonly left: number }
export interface QuoteButtonSize { readonly width: number; readonly height: number }
export interface ViewportBounds { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
export interface ActiveQuoteState { readonly quote: ComposerQuote; readonly position: QuoteButtonPosition }

export interface SelectionHandlers {
  readonly onSelectionChange: () => void;
  readonly onMouseUp: (event: MouseEvent) => void;
  readonly onOutsideDown: (event: Event) => void;
  readonly onRelease: (event: Event) => void;
  readonly onKeyDown: (event: KeyboardEvent) => void;
  readonly onReposition: () => void;
}

const COARSE_POINTER_QUERY = "(pointer: coarse)";
const ASSISTANT_REPLY_SELECTOR = 'article[data-quote-reply="true"]';
const ASSISTANT_TEXT_CONTENT_SELECTOR = '[data-quote-content="true"]';
const CODE_BLOCK_SELECTOR = "pre.message-code-block";
const SELECTION_GAP_PX = 8;
const SELECTION_OFFSET_X_PX = 8;
const VIEWPORT_MARGIN_PX = 8;
const DOCKED_SCROLL_MARGIN_PX = 8;
const DEFAULT_BUTTON_SIZE: QuoteButtonSize = { width: 76, height: 44 };

function resolveBoundaryElement(node: Node, offset: number, isEnd: boolean): Element | null {
  if (!(node instanceof Element)) return node.parentElement;
  const childIndex = isEnd ? offset - 1 : offset;
  if (childIndex >= 0 && childIndex < node.childNodes.length) {
    const child = node.childNodes.item(childIndex);
    if (child instanceof Element) return child;
  }
  return node;
}

export function trimCodeBlankEdgeLines(raw: string): string {
  const lines = raw.replace(/\r\n?/gu, "\n").split("\n");
  let start = 0;
  while (start < lines.length && (lines[start]?.trim().length ?? 0) === 0) start += 1;
  let end = lines.length - 1;
  while (end >= start && (lines[end]?.trim().length ?? 0) === 0) end -= 1;
  return start > end ? "" : lines.slice(start, end + 1).join("\n");
}

function findSingleAssistantReplyElements(
  range: Range,
  container: HTMLElement,
): { readonly startEl: Element; readonly endEl: Element } | null {
  const startEl = resolveBoundaryElement(range.startContainer, range.startOffset, false);
  const endEl = resolveBoundaryElement(range.endContainer, range.endOffset, true);
  if (
    startEl === null || endEl === null ||
    startEl.closest(ASSISTANT_TEXT_CONTENT_SELECTOR) === null ||
    endEl.closest(ASSISTANT_TEXT_CONTENT_SELECTOR) === null
  ) {
    return null;
  }
  const startReply = startEl.closest(ASSISTANT_REPLY_SELECTOR);
  const endReply = endEl.closest(ASSISTANT_REPLY_SELECTOR);
  if (startReply === null || startReply !== endReply || !container.contains(startReply)) return null;
  return { startEl, endEl };
}

export function extractReplyQuoteFromSelection(
  selection: Selection | null,
  container: HTMLElement,
): { readonly quote: ComposerQuote; readonly range: Range } | null {
  if (selection === null || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (range.collapsed) return null;
  const elements = findSingleAssistantReplyElements(range, container);
  if (elements === null) return null;
  const startCode = elements.startEl.closest(CODE_BLOCK_SELECTOR);
  const endCode = elements.endEl.closest(CODE_BLOCK_SELECTOR);
  const fromCode = startCode !== null && startCode === endCode;
  const rawText = selection.toString();
  const text = fromCode ? trimCodeBlankEdgeLines(rawText) : rawText.trim();
  return text.length === 0 ? null : { quote: { text, fromCode }, range };
}

/** Resolves the anchor rect from the last non-empty text line rect (Decision #83). */
export function getSelectionRect(range: Range): DOMRect {
  const rects = range.getClientRects();
  for (let i = rects.length - 1; i >= 0; i -= 1) {
    const item = rects.item(i);
    if (item !== null && item.width > 0 && item.height > 0) return item;
  }
  for (let i = rects.length - 1; i >= 0; i -= 1) {
    const item = rects.item(i);
    if (item !== null && (item.width > 0 || item.height > 0)) return item;
  }
  return range.getBoundingClientRect();
}

function getVisualViewport(): VisualViewport | null {
  const raw: unknown = Reflect.get(window, "visualViewport");
  return raw !== null && typeof raw === "object" ? window.visualViewport : null;
}

export function readViewportBounds(): ViewportBounds {
  const vv = getVisualViewport();
  if (vv !== null && vv.width > 0 && vv.height > 0) {
    return {
      left: vv.offsetLeft,
      top: vv.offsetTop,
      width: Math.min(window.innerWidth, vv.width),
      height: Math.min(window.innerHeight, vv.height),
    };
  }
  return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

function clampAxis(ideal: number, size: number, origin: number, span: number): number {
  const min = origin + VIEWPORT_MARGIN_PX;
  const max = Math.max(min, origin + span - size - VIEWPORT_MARGIN_PX);
  return Math.round(span > 0 ? Math.min(Math.max(min, ideal), max) : Math.max(0, ideal));
}

export function computeClampedQuotePosition(params: {
  readonly selectionRect: DOMRect;
  readonly scrollerRect: DOMRect;
  readonly viewport: ViewportBounds;
  readonly buttonSize: QuoteButtonSize;
}): QuoteButtonPosition | null {
  const { selectionRect, scrollerRect, viewport, buttonSize } = params;
  const hasRealScroller = scrollerRect.width > 0 && scrollerRect.height > 0;
  const hasRealSelection = selectionRect.width > 0 || selectionRect.height > 0;
  if (
    hasRealScroller && hasRealSelection &&
    (selectionRect.bottom <= scrollerRect.top || selectionRect.top >= scrollerRect.bottom)
  ) {
    return null;
  }
  const belowTop = selectionRect.bottom + SELECTION_GAP_PX;
  const idealLeft = selectionRect.right + SELECTION_OFFSET_X_PX;
  return {
    top: viewport.height > 0 ? clampAxis(belowTop, buttonSize.height, viewport.top, viewport.height) : Math.round(belowTop),
    left: clampAxis(idealLeft, buttonSize.width, viewport.left, viewport.width),
  };
}

function readButtonSize(button: HTMLButtonElement | null): QuoteButtonSize {
  if (button !== null) {
    const rect = button.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return { width: rect.width, height: rect.height };
  }
  return DEFAULT_BUTTON_SIZE;
}

export function readIsCoarsePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(COARSE_POINTER_QUERY).matches;
}

export function subscribeCoarsePointer(onStoreChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => undefined;
  const mql = window.matchMedia(COARSE_POINTER_QUERY);
  if (typeof mql.addEventListener === "function") {
    mql.addEventListener("change", onStoreChange);
    return () => { mql.removeEventListener("change", onStoreChange); };
  }
  const addLegacy: unknown = Reflect.get(mql, "addListener");
  const removeLegacy: unknown = Reflect.get(mql, "removeListener");
  if (typeof addLegacy === "function") {
    Reflect.apply(addLegacy, mql, [onStoreChange]);
    return () => {
      if (typeof removeLegacy === "function") Reflect.apply(removeLegacy, mql, [onStoreChange]);
    };
  }
  return () => undefined;
}

export function isTargetInsideQuoteControl(target: EventTarget | null, button: HTMLButtonElement | null, bar: HTMLDivElement | null): boolean {
  if (!(target instanceof Node)) return false;
  return (button !== null && button.contains(target)) || (bar !== null && bar.contains(target));
}

function readFiniteCoord(source: object, key: string): number | null {
  const value: unknown = Reflect.get(source, key);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readReleasePoint(event: Event): { readonly x: number; readonly y: number } | null {
  const touches: unknown = Reflect.get(event, "changedTouches");
  const source: unknown = typeof touches === "object" && touches !== null ? Reflect.get(touches, "0") : event;
  if (typeof source !== "object" || source === null) return null;
  const x = readFiniteCoord(source, "clientX");
  const y = readFiniteCoord(source, "clientY");
  return x !== null && y !== null ? { x, y } : null;
}

export function isReleaseOutsideButton(event: Event, button: HTMLButtonElement | null, bar: HTMLDivElement | null): boolean {
  if (event.type === "pointercancel" || event.type === "touchcancel") return true;
  const rect = button?.getBoundingClientRect() ?? null;
  const point = readReleasePoint(event);
  if (rect !== null && rect.width > 0 && rect.height > 0 && point !== null) {
    return point.x < rect.left || point.x > rect.right || point.y < rect.top || point.y > rect.bottom;
  }
  return !isTargetInsideQuoteControl(event.target, button, bar);
}

function computeDockedScrollDelta(params: {
  readonly selectionRect: DOMRect;
  readonly selectionTop: number;
  readonly scrollerRect: DOMRect;
}): number {
  const { selectionRect, selectionTop, scrollerRect } = params;
  if (scrollerRect.width <= 0 || scrollerRect.height <= 0) return 0;
  if (selectionRect.width <= 0 && selectionRect.height <= 0) return 0;
  // Skip margin-only scrolling when the selection is already visible so iOS Safari keeps the edit menu (#886).
  if (selectionRect.bottom <= scrollerRect.bottom) return 0;
  const overflowBottom = selectionRect.bottom - (scrollerRect.bottom - DOCKED_SCROLL_MARGIN_PX);
  const maxDelta = Math.max(0, Math.floor(selectionTop - scrollerRect.top - DOCKED_SCROLL_MARGIN_PX));
  return Math.min(Math.ceil(overflowBottom), maxDelta);
}

export function scrollSelectionIntoDockedView(scroller: HTMLDivElement): void {
  const extracted = extractReplyQuoteFromSelection(document.getSelection(), scroller);
  if (extracted === null) return;
  const selectionRect = getSelectionRect(extracted.range);
  const fullRect = extracted.range.getBoundingClientRect();
  const hasFullRect = fullRect.width > 0 || fullRect.height > 0;
  const selectionTop = hasFullRect ? Math.min(selectionRect.top, fullRect.top) : selectionRect.top;
  const delta = computeDockedScrollDelta({ selectionRect, selectionTop, scrollerRect: scroller.getBoundingClientRect() });
  if (delta > 0) scroller.scrollTop += delta;
}

export function evaluateSelectionQuote(
  scroller: HTMLDivElement | null,
  button: HTMLButtonElement | null,
  docked = false,
): ActiveQuoteState | null {
  if (scroller === null) return null;
  const extracted = extractReplyQuoteFromSelection(document.getSelection(), scroller);
  if (extracted === null) return null;
  if (docked) return { quote: extracted.quote, position: { top: 0, left: 0 } };
  const position = computeClampedQuotePosition({
    selectionRect: getSelectionRect(extracted.range),
    scrollerRect: scroller.getBoundingClientRect(),
    viewport: readViewportBounds(),
    buttonSize: readButtonSize(button),
  });
  return position === null ? null : { quote: extracted.quote, position };
}

export function createSyncScheduler(
  runSync: () => void,
  deferWhilePressing: () => boolean,
): { readonly clear: () => void; readonly schedule: (delayMs: number) => void } {
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let dueAt: number | null = null;
  const clear = (): void => {
    if (timerId !== null) clearTimeout(timerId);
    timerId = null;
    dueAt = null;
  };
  const schedule = (delayMs: number): void => {
    const nextDue = Date.now() + delayMs;
    if (timerId !== null && dueAt !== null && dueAt <= nextDue) return;
    clear();
    dueAt = nextDue;
    timerId = setTimeout(() => {
      timerId = null;
      dueAt = null;
      if (!deferWhilePressing()) runSync();
    }, delayMs);
  };
  return { clear, schedule };
}

export function attachSelectionListeners(scroller: HTMLDivElement | null, handlers: SelectionHandlers): () => void {
  const vv = getVisualViewport();
  const apply = (on: boolean): void => {
    const doc = <K extends keyof DocumentEventMap>(type: K, listener: (ev: DocumentEventMap[K]) => void): void => {
      if (on) document.addEventListener(type, listener);
      else document.removeEventListener(type, listener);
    };
    const method = on ? "addEventListener" : "removeEventListener";
    const opts = on ? { passive: true } : undefined;
    doc("selectionchange", handlers.onSelectionChange);
    doc("mouseup", handlers.onMouseUp);
    doc("pointerdown", handlers.onOutsideDown);
    doc("mousedown", handlers.onOutsideDown);
    doc("pointerup", handlers.onRelease);
    doc("touchend", handlers.onRelease);
    doc("pointercancel", handlers.onRelease);
    doc("touchcancel", handlers.onRelease);
    doc("keydown", handlers.onKeyDown);
    window[method]("scroll", handlers.onReposition, opts);
    window[method]("resize", handlers.onReposition, opts);
    scroller?.[method]("scroll", handlers.onReposition, opts);
    vv?.[method]("resize", handlers.onReposition);
    vv?.[method]("scroll", handlers.onReposition);
  };
  apply(true);
  return () => { apply(false); };
}

export function attachTouchHoldListeners(
  onHoldStart: (event: TouchEvent) => void,
  onHoldRelease: () => void,
): () => void {
  const onRelease = (event: TouchEvent): void => {
    if (event.touches.length === 0) onHoldRelease();
  };
  const opts = { passive: true } as const;
  document.addEventListener("touchstart", onHoldStart, opts);
  document.addEventListener("touchend", onRelease, opts);
  document.addEventListener("touchcancel", onRelease, opts);
  return () => {
    document.removeEventListener("touchstart", onHoldStart);
    document.removeEventListener("touchend", onRelease);
    document.removeEventListener("touchcancel", onRelease);
  };
}
