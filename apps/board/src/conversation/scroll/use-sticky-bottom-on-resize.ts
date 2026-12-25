import { useLayoutEffect, type RefObject } from "react";
import {
  applyClamp,
  hasActiveSelectionInContainer,
  observeBaselineHeight,
  seenPosition,
  type SeenPosition,
} from "./use-conversation-scroll-selection.ts";

export const NEAR_BOTTOM_THRESHOLD_PX = 64;

/**
 * Whether the position moved up past the threshold (discounting only what a taller container actually clamped)
 * and is now past the threshold from the bottom.
 */
function hasScrolledAwayFrom(el: HTMLDivElement, seen: SeenPosition): boolean {
  const clamped = applyClamp(seen, el.clientHeight);
  const movedUp = clamped.baselineTop - el.scrollTop > NEAR_BOTTOM_THRESHOLD_PX;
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
 * Keeps the single baseline's `scrollHeight` (and clamped top on shrink) in sync with any DOM change
 * that alters content height without firing a content version update or scroll event.
 */
function observeScrollBaselineHeight(
  el: HTMLDivElement,
  initialScrolledRef: RefObject<boolean>,
  nearBottomRef: RefObject<boolean>,
  lastSeenRef: RefObject<SeenPosition>,
): () => void {
  if (typeof MutationObserver === "undefined") return () => undefined;
  const observer = new MutationObserver(() => {
    if (!initialScrolledRef.current || !nearBottomRef.current) {
      return;
    }
    lastSeenRef.current = observeBaselineHeight(lastSeenRef.current, el, NEAR_BOTTOM_THRESHOLD_PX);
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
  readonly onScrolledChange: (scrolled: boolean) => void;
}): void {
  const {
    scrollRef, nearBottomRef, initialScrolledRef, lastClientHeightRef, lastSeenRef, onScrolledChange,
  } = params;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    const disconnectHeightObserver = observeScrollBaselineHeight(
      el, initialScrolledRef, nearBottomRef, lastSeenRef,
    );
    if (typeof ResizeObserver === "undefined") {
      return disconnectHeightObserver;
    }
    let prevWidth = el.clientWidth;
    let prevHeight = el.clientHeight;
    lastClientHeightRef.current = prevHeight;
    const observer = new ResizeObserver(() => {
      const nextWidth = el.clientWidth;
      const nextHeight = el.clientHeight;
      if (nextHeight > 0 && (nextHeight !== prevHeight || nextWidth !== prevWidth)) {
        lastClientHeightRef.current = nextHeight;
        // Record viewport clamping even while text is selected, so a later shrink does not look like scrolling up.
        if (initialScrolledRef.current && nearBottomRef.current) {
          lastSeenRef.current = applyClamp(lastSeenRef.current, nextHeight);
        }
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
      disconnectHeightObserver();
      observer.disconnect();
    };
  }, [initialScrolledRef, lastClientHeightRef, lastSeenRef, nearBottomRef, onScrolledChange, scrollRef]);
}
