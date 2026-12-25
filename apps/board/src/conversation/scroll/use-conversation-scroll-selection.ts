import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";

interface PausedScrollOutcome {
  readonly isNear: boolean;
  readonly shouldClearUnseen: boolean;
}

/** Where the scroller was when last looked at; heights tell a taller container or shorter content apart from a scroll up. */
export interface SeenPosition {
  readonly scrollTop: number;
  readonly clientHeight: number;
  readonly scrollHeight: number;
}

export function seenPosition(el: HTMLDivElement): SeenPosition {
  return { scrollTop: el.scrollTop, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight };
}

/**
 * Maximum scrollTop the browser could have kept from `seen` under the current viewport height.
 * When content already grew above `seen.scrollTop + clientHeight`, a taller viewport clamps nothing.
 */
export function clampedBaselineTop(seen: SeenPosition, clientHeight: number): number {
  return Math.min(seen.scrollTop, Math.max(0, seen.scrollHeight - clientHeight));
}

export interface SelectionScrollPause {
  readonly followOrPause: (el: HTMLDivElement) => void;
  readonly clearPause: () => void;
  readonly clampPausedTop: (maxScrollTop: number, clientHeight: number, scrollHeight: number) => void;
  readonly reconcileScroll: (
    el: HTMLDivElement,
    isNearBottom: boolean,
    nearBottomThresholdPx: number,
  ) => PausedScrollOutcome;
}

export function hasActiveSelectionInContainer(container: HTMLElement): boolean {
  const sel = document.getSelection();
  if (sel === null || sel.isCollapsed || sel.rangeCount === 0) return false;
  if (sel.toString().trim().length === 0) return false;
  const range = sel.getRangeAt(0);
  return (
    container.contains(range.commonAncestorContainer) ||
    container.contains(range.startContainer) ||
    container.contains(range.endContainer)
  );
}

function advancePausedHighWater(paused: SeenPosition, el: HTMLDivElement): SeenPosition {
  const baselineTop = clampedBaselineTop(paused, el.clientHeight);
  return {
    scrollTop: Math.max(baselineTop, el.scrollTop),
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
  };
}

/**
 * 选区暂停期间内容长高后，仅当用户相对暂停水位往上滚超阈值且未贴近新底边时，
 * 才算主动离开底部；往下滚或小幅微调保持贴底意图，取消选区后恢复贴底并收起胶囊。
 */
function reconcilePausedScrollPosition(
  el: HTMLDivElement,
  isNearBottom: boolean,
  nearBottomThresholdPx: number,
  pausedPositionRef: RefObject<SeenPosition | null>,
): PausedScrollOutcome {
  const paused = pausedPositionRef.current;
  if (paused === null) {
    return { isNear: isNearBottom, shouldClearUnseen: isNearBottom };
  }
  if (isNearBottom) {
    if (!hasActiveSelectionInContainer(el)) {
      pausedPositionRef.current = null;
      return { isNear: true, shouldClearUnseen: true };
    }
    pausedPositionRef.current = advancePausedHighWater(paused, el);
    return { isNear: true, shouldClearUnseen: false };
  }
  const baselineTop = clampedBaselineTop(paused, el.clientHeight);
  if (baselineTop - el.scrollTop > nearBottomThresholdPx) {
    pausedPositionRef.current = null;
    return { isNear: false, shouldClearUnseen: false };
  }
  pausedPositionRef.current = advancePausedHighWater(paused, el);
  return { isNear: true, shouldClearUnseen: false };
}

// #870 (decision 111): pause auto-follow while text is selected so scrollTop updates cannot dismiss the OS copy menu.
export function useSelectionScrollPause(params: {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly initialScrolledRef: RefObject<boolean>;
  readonly canFollowBottom: (el: HTMLDivElement, pausedFrom: SeenPosition) => boolean;
  readonly onFollowBottom: (el: HTMLDivElement) => void;
  readonly onUnseenChange: (unseen: boolean) => void;
}): SelectionScrollPause {
  const { scrollRef, initialScrolledRef, canFollowBottom, onFollowBottom, onUnseenChange } = params;
  const pausedPositionRef = useRef<SeenPosition | null>(null);

  const followOrPause = useCallback(
    (el: HTMLDivElement): void => {
      if (hasActiveSelectionInContainer(el)) {
        const paused = pausedPositionRef.current;
        pausedPositionRef.current = paused === null ? seenPosition(el) : advancePausedHighWater(paused, el);
        onUnseenChange(true);
        return;
      }
      pausedPositionRef.current = null;
      onFollowBottom(el);
    },
    [onFollowBottom, onUnseenChange],
  );

  const clearPause = useCallback((): void => {
    pausedPositionRef.current = null;
  }, []);

  const clampPausedTop = useCallback((maxScrollTop: number, clientHeight: number, scrollHeight: number): void => {
    const paused = pausedPositionRef.current;
    if (paused === null) return;
    if (maxScrollTop < clampedBaselineTop(paused, clientHeight)) {
      pausedPositionRef.current = { scrollTop: maxScrollTop, clientHeight, scrollHeight };
    }
  }, []);

  const reconcileScroll = useCallback(
    (el: HTMLDivElement, isNearBottom: boolean, nearBottomThresholdPx: number): PausedScrollOutcome =>
      reconcilePausedScrollPosition(el, isNearBottom, nearBottomThresholdPx, pausedPositionRef),
    [],
  );

  useEffect(() => {
    const handleSelectionChange = (): void => {
      const el = scrollRef.current;
      const paused = pausedPositionRef.current;
      if (el === null || paused === null || hasActiveSelectionInContainer(el)) {
        return;
      }
      pausedPositionRef.current = null;
      if (initialScrolledRef.current && canFollowBottom(el, paused)) {
        onFollowBottom(el);
        onUnseenChange(false);
      }
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
    };
  }, [canFollowBottom, initialScrolledRef, onFollowBottom, onUnseenChange, scrollRef]);

  return useMemo(
    () => ({ followOrPause, clearPause, clampPausedTop, reconcileScroll }),
    [clampPausedTop, clearPause, followOrPause, reconcileScroll],
  );
}
