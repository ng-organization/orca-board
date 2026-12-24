import { useLayoutEffect, type RefObject } from "react";
import { hasActiveSelectionInContainer } from "./use-conversation-scroll-selection.ts";

export const NEAR_BOTTOM_THRESHOLD_PX = 64;

/** Where the scroller was when last looked at; the height tells a taller container apart from a scroll up. */
export interface SeenPosition {
  readonly scrollTop: number;
  readonly clientHeight: number;
}

export function seenPosition(el: HTMLDivElement): SeenPosition {
  return { scrollTop: el.scrollTop, clientHeight: el.clientHeight };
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
  // A taller container lowers scrollTop by as much as it grew, and nobody scrolled.
  const grown = Math.max(0, el.clientHeight - lastSeenRef.current.clientHeight);
  const movedUp = lastSeenRef.current.scrollTop - el.scrollTop - grown > NEAR_BOTTOM_THRESHOLD_PX;
  // Shorter content also lowers scrollTop; with nothing new rendered since, the page is still at the bottom.
  if (movedUp && el.scrollHeight - el.scrollTop - el.clientHeight > NEAR_BOTTOM_THRESHOLD_PX) {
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

export function useStickyBottomOnResize(params: {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly nearBottomRef: RefObject<boolean>;
  readonly initialScrolledRef: RefObject<boolean>;
  readonly lastClientHeightRef: RefObject<number>;
  readonly lastSeenRef: RefObject<SeenPosition>;
  readonly onScrolledChange: (scrolled: boolean) => void;
}): void {
  const { scrollRef, nearBottomRef, initialScrolledRef, lastClientHeightRef, lastSeenRef, onScrolledChange } = params;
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
        if (!hasActiveSelectionInContainer(el) && initialScrolledRef.current && stillFollowsBottom(el, nearBottomRef, lastSeenRef)) {
          scrollElementToBottom(el, nearBottomRef, lastClientHeightRef, lastSeenRef, onScrolledChange);
        }
        prevWidth = nextWidth;
        prevHeight = nextHeight;
      }
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [initialScrolledRef, lastClientHeightRef, lastSeenRef, nearBottomRef, onScrolledChange, scrollRef]);
}
