import { useEffect, useRef, type RefObject } from "react";

const DIRECTION_LOCK_SLOP_PX = 10;
const SWIPE_OPEN_MIN_DX_PX = 56;
const FLICK_OPEN_MIN_DX_PX = 32;
const FLICK_OPEN_MIN_VELOCITY_PX_PER_MS = 0.45;
const HORIZONTAL_DOMINANCE_RATIO = 1.5;
const PINCH_ZOOM_SCALE_THRESHOLD = 1.01;

const SWIPE_IGNORE_TARGET_SELECTOR = [
  '[data-testid="terminal-screen-view"]',
  '[data-testid="terminal-live-screen"]',
  ".conversation-view--terminal",
  "pre",
  ".safe-markdown-code-block",
  ".message-code-block",
  "table",
  ".safe-markdown-table-wrap",
  '[data-testid="file-diff-group"]',
  '[data-testid="file-diff-view"]',
  "input",
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[role="slider"]',
  "[data-base-ui-swipe-ignore]",
].join(", ");

const OPEN_OVERLAY_SELECTOR =
  '[role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"]';

const PASSIVE_LISTENER_OPTIONS: AddEventListenerOptions = { passive: true };

export interface UseSwipeOpenDrawerOptions {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly enabled: boolean;
  readonly onOpenDrawer: () => void;
}

interface ActiveTouchSwipe {
  readonly touchId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startTimeMs: number;
  lastX: number;
  lastY: number;
  lastTimeMs: number;
  lockedHorizontal: boolean;
}

function resolveEventElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function resolveEventTimeMs(event: TouchEvent): number {
  return Number.isFinite(event.timeStamp) && event.timeStamp > 0
    ? event.timeStamp
    : performance.now();
}

function findTouchById(touches: TouchList, touchId: number): Touch | null {
  for (let idx = 0; idx < touches.length; idx += 1) {
    const item = touches[idx];
    if (item !== undefined && item.identifier === touchId) return item;
  }
  return null;
}

function isVisibleOverlay(el: HTMLElement, win: Window | null): boolean {
  if (Boolean(el.hidden) || el.closest("[hidden]") !== null) return false;
  if (el.hasAttribute("data-closed") || el.getAttribute("aria-hidden") === "true") {
    return false;
  }
  if (win === null) return true;
  const style = win.getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden";
}

function hasVisibleOpenOverlay(doc: Document, win: Window | null): boolean {
  for (const el of doc.querySelectorAll<HTMLElement>(OPEN_OVERLAY_SELECTOR)) {
    if (isVisibleOverlay(el, win)) return true;
  }
  return false;
}

function hasActiveTextSelection(doc: Document): boolean {
  const selection = doc.getSelection();
  return selection !== null && !selection.isCollapsed;
}

function isHorizontallyScrollable(el: Element, win: Window): boolean {
  const overflowX = win.getComputedStyle(el).overflowX;
  if (overflowX !== "auto" && overflowX !== "scroll" && overflowX !== "overlay") {
    return false;
  }
  return el.scrollWidth > el.clientWidth + 1;
}

function hasBlockedAncestor(
  origin: Element,
  container: HTMLElement,
  win: Window | null,
): boolean {
  if (origin.closest(SWIPE_IGNORE_TARGET_SELECTOR) !== null) return true;
  let current: Element | null = origin;
  while (current !== null && current !== container) {
    if (current instanceof HTMLElement && current.isContentEditable) return true;
    if (win !== null && isHorizontallyScrollable(current, win)) return true;
    current = current.parentElement;
  }
  return false;
}

function shouldIgnoreSwipeStart(
  target: EventTarget | null,
  container: HTMLElement,
): boolean {
  const origin = resolveEventElement(target);
  if (origin === null || !container.contains(origin)) return true;
  const doc = container.ownerDocument;
  const win = doc.defaultView;
  const viewportScale = win?.visualViewport?.scale ?? 1;
  if (viewportScale > PINCH_ZOOM_SCALE_THRESHOLD) return true;
  if (hasActiveTextSelection(doc)) return true;
  if (hasVisibleOpenOverlay(doc, win)) return true;
  return hasBlockedAncestor(origin, container, win);
}

function createTouchSwipeSession(
  event: TouchEvent,
  container: HTMLElement,
): ActiveTouchSwipe | null {
  if (event.touches.length !== 1) return null;
  const touch = event.touches[0];
  if (touch === undefined || shouldIgnoreSwipeStart(event.target, container)) return null;
  const nowMs = resolveEventTimeMs(event);
  return {
    touchId: touch.identifier,
    startX: touch.clientX,
    startY: touch.clientY,
    startTimeMs: nowMs,
    lastX: touch.clientX,
    lastY: touch.clientY,
    lastTimeMs: nowMs,
    lockedHorizontal: false,
  };
}

function advanceTouchSwipeSession(
  active: ActiveTouchSwipe,
  event: TouchEvent,
): ActiveTouchSwipe | null {
  if (event.touches.length !== 1) return null;
  const touch = findTouchById(event.touches, active.touchId);
  if (touch === null) return null;
  active.lastX = touch.clientX;
  active.lastY = touch.clientY;
  active.lastTimeMs = resolveEventTimeMs(event);
  const dx = touch.clientX - active.startX;
  const absDx = Math.abs(dx);
  const absDy = Math.abs(touch.clientY - active.startY);
  if (!active.lockedHorizontal && absDx < DIRECTION_LOCK_SLOP_PX && absDy < DIRECTION_LOCK_SLOP_PX) {
    return active;
  }
  if (dx <= 0 || absDy >= absDx) return null;
  active.lockedHorizontal = true;
  return active;
}

function didSwipeQualifyToOpen(
  active: ActiveTouchSwipe,
  event: TouchEvent,
): boolean {
  if (!active.lockedHorizontal) return false;
  const changed = findTouchById(event.changedTouches, active.touchId);
  const endX = changed !== null ? changed.clientX : active.lastX;
  const endY = changed !== null ? changed.clientY : active.lastY;
  const endTimeMs = Math.max(active.lastTimeMs, resolveEventTimeMs(event));
  const dx = endX - active.startX;
  const absDy = Math.abs(endY - active.startY);
  if (dx <= 0 || dx <= absDy * HORIZONTAL_DOMINANCE_RATIO) return false;
  if (dx >= SWIPE_OPEN_MIN_DX_PX) return true;
  const dt = endTimeMs - active.startTimeMs;
  const vx = dt > 0 ? dx / dt : 0;
  return dx >= FLICK_OPEN_MIN_DX_PX && vx >= FLICK_OPEN_MIN_VELOCITY_PX_PER_MS;
}

function attachSwipeOpenListeners(
  container: HTMLElement,
  onOpen: () => void,
): () => void {
  let active: ActiveTouchSwipe | null = null;

  const handleTouchStart = (event: TouchEvent): void => {
    active = createTouchSwipeSession(event, container);
  };
  const handleTouchMove = (event: TouchEvent): void => {
    if (active !== null) active = advanceTouchSwipeSession(active, event);
  };
  const handleTouchEnd = (event: TouchEvent): void => {
    if (active === null) return;
    const ended = active;
    active = null;
    if (didSwipeQualifyToOpen(ended, event)) onOpen();
  };
  const handleTouchCancel = (): void => {
    active = null;
  };

  container.addEventListener("touchstart", handleTouchStart, PASSIVE_LISTENER_OPTIONS);
  container.addEventListener("touchmove", handleTouchMove, PASSIVE_LISTENER_OPTIONS);
  container.addEventListener("touchend", handleTouchEnd, PASSIVE_LISTENER_OPTIONS);
  container.addEventListener("touchcancel", handleTouchCancel, PASSIVE_LISTENER_OPTIONS);
  return () => {
    active = null;
    container.removeEventListener("touchstart", handleTouchStart);
    container.removeEventListener("touchmove", handleTouchMove);
    container.removeEventListener("touchend", handleTouchEnd);
    container.removeEventListener("touchcancel", handleTouchCancel);
  };
}

export function useSwipeOpenDrawer(options: UseSwipeOpenDrawerOptions): void {
  const { containerRef, enabled, onOpenDrawer } = options;
  const onOpenRef = useRef(onOpenDrawer);

  useEffect(() => {
    onOpenRef.current = onOpenDrawer;
  }, [onOpenDrawer]);

  useEffect(() => {
    if (!enabled) return undefined;
    const container = containerRef.current;
    if (container === null) return undefined;
    return attachSwipeOpenListeners(container, () => {
      onOpenRef.current();
    });
  }, [containerRef, enabled]);
}
