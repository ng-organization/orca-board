import type { ComposerQuote } from "../composer/composer-quote-format.ts";

export interface QuoteButtonPosition {
  readonly top: number;
  readonly left: number;
}

export interface QuoteButtonSize {
  readonly width: number;
  readonly height: number;
}

export interface ViewportBounds {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface ActiveQuoteState {
  readonly quote: ComposerQuote;
  readonly position: QuoteButtonPosition;
}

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
const DEFAULT_BUTTON_WIDTH_PX = 76;
const DEFAULT_BUTTON_HEIGHT_PX = 44;

function resolveBoundaryElement(
  node: Node,
  offset: number,
  isEnd: boolean,
): Element | null {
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
  while (start < lines.length && (lines[start]?.trim().length ?? 0) === 0) {
    start += 1;
  }
  let end = lines.length - 1;
  while (end >= start && (lines[end]?.trim().length ?? 0) === 0) end -= 1;
  return start > end ? "" : lines.slice(start, end + 1).join("\n");
}

function findSingleAssistantReplyElements(
  range: Range,
  container: HTMLElement,
): { readonly startEl: Element; readonly endEl: Element } | null {
  const startEl = resolveBoundaryElement(
    range.startContainer,
    range.startOffset,
    false,
  );
  const endEl = resolveBoundaryElement(range.endContainer, range.endOffset, true);
  if (
    startEl === null ||
    endEl === null ||
    startEl.closest(ASSISTANT_TEXT_CONTENT_SELECTOR) === null ||
    endEl.closest(ASSISTANT_TEXT_CONTENT_SELECTOR) === null
  ) {
    return null;
  }
  const startReply = startEl.closest(ASSISTANT_REPLY_SELECTOR);
  const endReply = endEl.closest(ASSISTANT_REPLY_SELECTOR);
  if (
    startReply === null ||
    startReply !== endReply ||
    !container.contains(startReply)
  ) {
    return null;
  }
  return { startEl, endEl };
}

export function extractReplyQuoteFromSelection(
  selection: Selection | null,
  container: HTMLElement,
): { readonly quote: ComposerQuote; readonly range: Range } | null {
  if (selection === null || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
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

/**
 * Resolves the anchor rect for the floating quote pill from the selection's last
 * non-empty text line rect (Decision #83), falling back to range.getBoundingClientRect().
 */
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
    hasRealScroller &&
    hasRealSelection &&
    (selectionRect.bottom <= scrollerRect.top ||
      selectionRect.top >= scrollerRect.bottom)
  ) {
    return null;
  }
  const belowTop = selectionRect.bottom + SELECTION_GAP_PX;
  const idealLeft = selectionRect.right + SELECTION_OFFSET_X_PX;
  const minTop = viewport.top + VIEWPORT_MARGIN_PX;
  const maxTop = Math.max(
    minTop,
    viewport.top + viewport.height - buttonSize.height - VIEWPORT_MARGIN_PX,
  );
  const top =
    viewport.height > 0
      ? Math.min(Math.max(minTop, belowTop), maxTop)
      : belowTop;
  const minLeft = viewport.left + VIEWPORT_MARGIN_PX;
  const maxLeft = Math.max(
    minLeft,
    viewport.left + viewport.width - buttonSize.width - VIEWPORT_MARGIN_PX,
  );
  const left =
    viewport.width > 0
      ? Math.min(Math.max(minLeft, idealLeft), maxLeft)
      : Math.max(0, idealLeft);
  return { top: Math.round(top), left: Math.round(left) };
}

function readButtonSize(button: HTMLButtonElement | null): QuoteButtonSize {
  if (button !== null) {
    const rect = button.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return { width: rect.width, height: rect.height };
    }
  }
  return { width: DEFAULT_BUTTON_WIDTH_PX, height: DEFAULT_BUTTON_HEIGHT_PX };
}

export function readIsCoarsePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(COARSE_POINTER_QUERY).matches;
}

export function subscribeCoarsePointer(onStoreChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => undefined;
  }
  const mql = window.matchMedia(COARSE_POINTER_QUERY);
  mql.addEventListener("change", onStoreChange);
  return () => {
    mql.removeEventListener("change", onStoreChange);
  };
}

export function evaluateSelectionQuote(
  scroller: HTMLDivElement | null,
  button: HTMLButtonElement | null,
  docked = false,
): ActiveQuoteState | null {
  if (scroller === null) return null;
  const extracted = extractReplyQuoteFromSelection(
    document.getSelection(),
    scroller,
  );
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

export function attachSelectionListeners(
  scroller: HTMLDivElement | null,
  handlers: SelectionHandlers,
): () => void {
  const vv = getVisualViewport();
  document.addEventListener("selectionchange", handlers.onSelectionChange);
  document.addEventListener("mouseup", handlers.onMouseUp);
  document.addEventListener("pointerdown", handlers.onOutsideDown);
  document.addEventListener("mousedown", handlers.onOutsideDown);
  document.addEventListener("pointerup", handlers.onRelease);
  document.addEventListener("touchend", handlers.onRelease);
  document.addEventListener("pointercancel", handlers.onRelease);
  document.addEventListener("touchcancel", handlers.onRelease);
  document.addEventListener("keydown", handlers.onKeyDown);
  window.addEventListener("scroll", handlers.onReposition, { passive: true });
  window.addEventListener("resize", handlers.onReposition, { passive: true });
  scroller?.addEventListener("scroll", handlers.onReposition, { passive: true });
  vv?.addEventListener("resize", handlers.onReposition);
  vv?.addEventListener("scroll", handlers.onReposition);
  return () => {
    document.removeEventListener("selectionchange", handlers.onSelectionChange);
    document.removeEventListener("mouseup", handlers.onMouseUp);
    document.removeEventListener("pointerdown", handlers.onOutsideDown);
    document.removeEventListener("mousedown", handlers.onOutsideDown);
    document.removeEventListener("pointerup", handlers.onRelease);
    document.removeEventListener("touchend", handlers.onRelease);
    document.removeEventListener("pointercancel", handlers.onRelease);
    document.removeEventListener("touchcancel", handlers.onRelease);
    document.removeEventListener("keydown", handlers.onKeyDown);
    window.removeEventListener("scroll", handlers.onReposition);
    window.removeEventListener("resize", handlers.onReposition);
    scroller?.removeEventListener("scroll", handlers.onReposition);
    vv?.removeEventListener("resize", handlers.onReposition);
    vv?.removeEventListener("scroll", handlers.onReposition);
  };
}
