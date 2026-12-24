import { useLayoutEffect, type RefObject } from "react";
import { hasActiveSelectionInContainer } from "./use-conversation-scroll-selection.ts";

export const NEAR_BOTTOM_THRESHOLD_PX = 64;

/**
 * Asked before every automatic follow. The browser reports a scroll on the next frame, so the position can already be
 * above where it was last seen while nearBottomRef still says "at the bottom" (#1728).
 */
export function stillFollowsBottom(
  el: HTMLDivElement,
  nearBottomRef: RefObject<boolean>,
  lastSeenTopRef: RefObject<number>,
): boolean {
  const movedUp = lastSeenTopRef.current - el.scrollTop > NEAR_BOTTOM_THRESHOLD_PX;
  // Shorter content or a taller container also lowers scrollTop, but leaves the page at the bottom.
  if (movedUp && el.scrollHeight - el.scrollTop - el.clientHeight > NEAR_BOTTOM_THRESHOLD_PX) {
    nearBottomRef.current = false;
  }
  return nearBottomRef.current;
}

export function scrollElementToBottom(
  el: HTMLDivElement,
  nearBottomRef: RefObject<boolean>,
  lastClientHeightRef: RefObject<number>,
  lastSeenTopRef: RefObject<number>,
  onScrolledChange: (scrolled: boolean) => void,
): void {
  el.scrollTop = el.scrollHeight;
  // Read back: the browser clamps the value written above.
  lastSeenTopRef.current = el.scrollTop;
  nearBottomRef.current = true;
  lastClientHeightRef.current = el.clientHeight;
  onScrolledChange(el.scrollTop > 0);
}

export function useStickyBottomOnResize(params: {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly nearBottomRef: RefObject<boolean>;
  readonly initialScrolledRef: RefObject<boolean>;
  readonly lastClientHeightRef: RefObject<number>;
  readonly lastSeenTopRef: RefObject<number>;
  readonly onScrolledChange: (scrolled: boolean) => void;
}): void {
  const { scrollRef, nearBottomRef, initialScrolledRef, lastClientHeightRef, lastSeenTopRef, onScrolledChange } = params;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    let prevWidth = el.clientWidth;
    let prevHeight = el.clientHeight;
    lastClientHeightRef.current = prevHeight;
    const observer = new ResizeObserver(() => {
      const nextWidth = el.clientWidth;
      const nextHeight = el.clientHeight;
      if (nextHeight > 0 && (nextHeight !== prevHeight || nextWidth !== prevWidth)) {
        lastClientHeightRef.current = nextHeight;
        // #817: avoid pulling text out from under an active selection when docked controls resize the scroller.
        if (!hasActiveSelectionInContainer(el) && initialScrolledRef.current && stillFollowsBottom(el, nearBottomRef, lastSeenTopRef)) {
          scrollElementToBottom(el, nearBottomRef, lastClientHeightRef, lastSeenTopRef, onScrolledChange);
        }
        prevWidth = nextWidth;
        prevHeight = nextHeight;
      }
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [initialScrolledRef, lastClientHeightRef, lastSeenTopRef, nearBottomRef, onScrolledChange, scrollRef]);
}
