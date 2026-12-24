import { useLayoutEffect, type RefObject } from "react";
import { hasActiveSelectionInContainer } from "./use-conversation-scroll-selection.ts";

export function scrollElementToBottom(
  el: HTMLDivElement,
  nearBottomRef: RefObject<boolean>,
  lastClientHeightRef: RefObject<number>,
  onScrolledChange: (scrolled: boolean) => void,
): void {
  el.scrollTop = el.scrollHeight;
  nearBottomRef.current = true;
  lastClientHeightRef.current = el.clientHeight;
  onScrolledChange(el.scrollTop > 0);
}

export function useStickyBottomOnResize(params: {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly nearBottomRef: RefObject<boolean>;
  readonly initialScrolledRef: RefObject<boolean>;
  readonly lastClientHeightRef: RefObject<number>;
  readonly onScrolledChange: (scrolled: boolean) => void;
}): void {
  const { scrollRef, nearBottomRef, initialScrolledRef, lastClientHeightRef, onScrolledChange } = params;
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
        if (!hasActiveSelectionInContainer(el) && initialScrolledRef.current && nearBottomRef.current) {
          scrollElementToBottom(el, nearBottomRef, lastClientHeightRef, onScrolledChange);
        }
        prevWidth = nextWidth;
        prevHeight = nextHeight;
      }
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [initialScrolledRef, lastClientHeightRef, nearBottomRef, onScrolledChange, scrollRef]);
}
