import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";

interface PausedScrollOutcome {
  readonly isNear: boolean;
  readonly shouldClearUnseen: boolean;
}

export interface PausedScrollPosition {
  readonly scrollTop: number;
  readonly clientHeight: number;
}

export interface SelectionScrollPause {
  readonly followOrPause: (el: HTMLDivElement) => void;
  readonly clearPause: () => void;
  readonly clampPausedTop: (maxScrollTop: number, clientHeight: number) => void;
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

function advancePausedHighWater(
  paused: PausedScrollPosition,
  el: HTMLDivElement,
): PausedScrollPosition {
  const grown = Math.max(0, el.clientHeight - paused.clientHeight);
  if (grown > 0 && el.scrollTop >= paused.scrollTop - grown) {
    return { scrollTop: el.scrollTop, clientHeight: el.clientHeight };
  }
  if (el.scrollTop > paused.scrollTop) {
    return { scrollTop: el.scrollTop, clientHeight: el.clientHeight };
  }
  return paused;
}

/**
 * 选区暂停期间内容长高后，仅当用户相对暂停水位往上滚超阈值且未贴近新底边时，
 * 才算主动离开底部；往下滚或小幅微调保持贴底意图，取消选区后恢复贴底并收起胶囊。
 */
function reconcilePausedScrollPosition(
  el: HTMLDivElement,
  isNearBottom: boolean,
  nearBottomThresholdPx: number,
  pausedPositionRef: RefObject<PausedScrollPosition | null>,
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
  const grown = Math.max(0, el.clientHeight - paused.clientHeight);
  if (paused.scrollTop - el.scrollTop - grown > nearBottomThresholdPx) {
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
  readonly canFollowBottom: (el: HTMLDivElement, pausedFrom: PausedScrollPosition) => boolean;
  readonly onFollowBottom: (el: HTMLDivElement) => void;
  readonly onUnseenChange: (unseen: boolean) => void;
}): SelectionScrollPause {
  const { scrollRef, initialScrolledRef, canFollowBottom, onFollowBottom, onUnseenChange } = params;
  const pausedPositionRef = useRef<PausedScrollPosition | null>(null);

  const followOrPause = useCallback(
    (el: HTMLDivElement): void => {
      if (hasActiveSelectionInContainer(el)) {
        if (pausedPositionRef.current === null) {
          pausedPositionRef.current = { scrollTop: el.scrollTop, clientHeight: el.clientHeight };
        }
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

  const clampPausedTop = useCallback((maxScrollTop: number, clientHeight: number): void => {
    const paused = pausedPositionRef.current;
    if (paused === null) return;
    const grown = Math.max(0, clientHeight - paused.clientHeight);
    if (maxScrollTop < paused.scrollTop - grown) {
      pausedPositionRef.current = { scrollTop: maxScrollTop, clientHeight };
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
