import { useLayoutEffect, type RefObject } from "react";
import { hasActiveSelectionInContainer } from "./use-conversation-scroll-selection.ts";

export const NEAR_BOTTOM_THRESHOLD_PX = 64;

/** Where the scroller was when last looked at; heights tell a taller container or shorter content apart from a scroll up. */
export interface SeenPosition {
  readonly scrollTop: number;
  readonly clientHeight: number;
  readonly scrollHeight: number;
}

export type ScrollHeightPosition = Pick<SeenPosition, "scrollTop" | "clientHeight">;

export function seenPosition(el: HTMLDivElement): SeenPosition {
  return { scrollTop: el.scrollTop, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight };
}

/**
 * Whether the position moved up past the threshold (discounting container growth) and is now past the threshold from the bottom.
 */
export function hasScrolledAwayFrom(el: HTMLDivElement, seen: ScrollHeightPosition): boolean {
  // A taller container lowers scrollTop by as much as it grew, and nobody scrolled.
  const grown = Math.max(0, el.clientHeight - seen.clientHeight);
  const movedUp = seen.scrollTop - el.scrollTop - grown > NEAR_BOTTOM_THRESHOLD_PX;
  // Shorter content also lowers scrollTop; with nothing new rendered since, the page is still at the bottom.
  return movedUp && el.scrollHeight - el.scrollTop - el.clientHeight > NEAR_BOTTOM_THRESHOLD_PX;
}

/**
 * Asked before every automatic follow. The browser reports a scroll on the next frame, so the position can already be
 * above where it was last seen while nearBottomRef still says "at the bottom" (#1728).
 */
export function stillFollowsBottom(
  el: HTMLDivElement,
  nearBottomRef: RefObject<boolean>,
  lastSeenRef: RefObject<SeenPosition>,
): boolean {
  if (hasScrolledAwayFrom(el, lastSeenRef.current)) {
    nearBottomRef.current = false;
  }
  return nearBottomRef.current;
}

export function scrollElementToBottom(
  el: HTMLDivElement,
  nearBottomRef: RefObject<boolean>,
  lastClientHeightRef: RefObject<number>,
  lastSeenRef: RefObject<SeenPosition>,
  onScrolledChange: (scrolled: boolean) => void,
): void {
  el.scrollTop = el.scrollHeight;
  // Read back: the browser clamps the value written above.
  lastSeenRef.current = seenPosition(el);
  nearBottomRef.current = true;
  lastClientHeightRef.current = el.clientHeight;
  onScrolledChange(el.scrollTop > 0);
}

/**
 * Any DOM change that shrinks scrollHeight (collapsing a disclosure, removing a duplicate pending bubble, shortening text, etc.)
 * lets the browser clamp scrollTop before any scroll event arrives. Clamp the stored baseline to the new bottom when still near it,
 * so a following append cannot look like a manual scroll up — without erasing an upward scroll that happened in the same frame.
 */
function observeShrinkScrollBaseline(
  el: HTMLDivElement,
  initialScrolledRef: RefObject<boolean>,
  nearBottomRef: RefObject<boolean>,
  lastSeenRef: RefObject<SeenPosition>,
  onShrinkClamp: (maxScrollTop: number, clientHeight: number) => void,
): () => void {
  if (typeof MutationObserver === "undefined") return () => undefined;
  const observer = new MutationObserver(() => {
    if (!initialScrolledRef.current || !nearBottomRef.current) {
      return;
    }
    // Read heights before scrollTop so the browser flushes layout and returns the clamped position.
    const scrollHeight = el.scrollHeight;
    const clientHeight = el.clientHeight;
    if (clientHeight <= 0 || scrollHeight >= lastSeenRef.current.scrollHeight) {
      return;
    }
    const scrollTop = el.scrollTop;
    if (scrollHeight - scrollTop - clientHeight <= NEAR_BOTTOM_THRESHOLD_PX) {
      const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
      const clampedPrevTop = Math.min(lastSeenRef.current.scrollTop, maxScrollTop);
      lastSeenRef.current = { scrollTop: clampedPrevTop, clientHeight, scrollHeight };
      onShrinkClamp(maxScrollTop, clientHeight);
    }
  });
  observer.observe(el, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
  return () => {
    observer.disconnect();
  };
}

export function useStickyBottomOnResize(params: {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly nearBottomRef: RefObject<boolean>;
  readonly initialScrolledRef: RefObject<boolean>;
  readonly lastClientHeightRef: RefObject<number>;
  readonly lastSeenRef: RefObject<SeenPosition>;
  readonly onShrinkClamp: (maxScrollTop: number, clientHeight: number) => void;
  readonly onScrolledChange: (scrolled: boolean) => void;
}): void {
  const {
    scrollRef, nearBottomRef, initialScrolledRef, lastClientHeightRef, lastSeenRef, onShrinkClamp, onScrolledChange,
  } = params;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    const disconnectShrinkObserver = observeShrinkScrollBaseline(
      el, initialScrolledRef, nearBottomRef, lastSeenRef, onShrinkClamp,
    );
    if (typeof ResizeObserver === "undefined") {
      return disconnectShrinkObserver;
    }
    let prevWidth = el.clientWidth;
    let prevHeight = el.clientHeight;
    lastClientHeightRef.current = prevHeight;
    const observer = new ResizeObserver(() => {
      const nextWidth = el.clientWidth;
      const nextHeight = el.clientHeight;
      if (nextHeight > 0 && (nextHeight !== prevHeight || nextWidth !== prevWidth)) {
        lastClientHeightRef.current = nextHeight;
        // #817: avoid pulling text out from under an active selection when docked controls resize the scroller.
        if (!hasActiveSelectionInContainer(el) && initialScrolledRef.current && stillFollowsBottom(el, nearBottomRef, lastSeenRef)) {
          scrollElementToBottom(el, nearBottomRef, lastClientHeightRef, lastSeenRef, onScrolledChange);
        }
        prevWidth = nextWidth;
        prevHeight = nextHeight;
      }
    });
    observer.observe(el);
    return () => {
      disconnectShrinkObserver();
      observer.disconnect();
    };
  }, [initialScrolledRef, lastClientHeightRef, lastSeenRef, nearBottomRef, onScrolledChange, onShrinkClamp, scrollRef]);
}
