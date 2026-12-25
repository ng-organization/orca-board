import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";

interface PausedScrollOutcome {
  readonly isNear: boolean;
  readonly shouldClearUnseen: boolean;
}

export interface SelectionScrollPause {
  readonly followOrPause: (el: HTMLDivElement) => void;
  readonly clearPause: () => void;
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

/**
 * 选区暂停期间内容长高后，仅当用户相对暂停水位往上滚超阈值且未贴近新底边时，
 * 才算主动离开底部；往下滚或小幅微调保持贴底意图，取消选区后恢复贴底并收起胶囊。
 */
function reconcilePausedScrollPosition(
  el: HTMLDivElement,
  isNearBottom: boolean,
  nearBottomThresholdPx: number,
  pausedScrollTopRef: RefObject<number | null>,
): PausedScrollOutcome {
  const pausedTop = pausedScrollTopRef.current;
  if (pausedTop === null) {
    return { isNear: isNearBottom, shouldClearUnseen: isNearBottom };
  }
  if (isNearBottom) {
    if (!hasActiveSelectionInContainer(el)) {
      pausedScrollTopRef.current = null;
      return { isNear: true, shouldClearUnseen: true };
    }
    pausedScrollTopRef.current = Math.max(pausedTop, el.scrollTop);
    return { isNear: true, shouldClearUnseen: false };
  }
  if (pausedTop - el.scrollTop > nearBottomThresholdPx) {
    pausedScrollTopRef.current = null;
    return { isNear: false, shouldClearUnseen: false };
  }
  pausedScrollTopRef.current = Math.max(pausedTop, el.scrollTop);
  return { isNear: true, shouldClearUnseen: false };
}

// #870 (decision 111): pause auto-follow while text is selected so scrollTop updates cannot dismiss the OS copy menu.
export function useSelectionScrollPause(params: {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly initialScrolledRef: RefObject<boolean>;
  readonly canFollowBottom: (el: HTMLDivElement) => boolean;
  readonly onFollowBottom: (el: HTMLDivElement) => void;
  readonly onUnseenChange: (unseen: boolean) => void;
}): SelectionScrollPause {
  const { scrollRef, initialScrolledRef, canFollowBottom, onFollowBottom, onUnseenChange } = params;
  const pausedScrollTopRef = useRef<number | null>(null);

  const followOrPause = useCallback(
    (el: HTMLDivElement): void => {
      if (hasActiveSelectionInContainer(el)) {
        if (pausedScrollTopRef.current === null) {
          pausedScrollTopRef.current = el.scrollTop;
        }
        onUnseenChange(true);
        return;
      }
      pausedScrollTopRef.current = null;
      onFollowBottom(el);
    },
    [onFollowBottom, onUnseenChange],
  );

  const clearPause = useCallback((): void => {
    pausedScrollTopRef.current = null;
  }, []);

  const reconcileScroll = useCallback(
    (el: HTMLDivElement, isNearBottom: boolean, nearBottomThresholdPx: number): PausedScrollOutcome =>
      reconcilePausedScrollPosition(el, isNearBottom, nearBottomThresholdPx, pausedScrollTopRef),
    [],
  );

  useEffect(() => {
    const handleSelectionChange = (): void => {
      const el = scrollRef.current;
      if (el === null || pausedScrollTopRef.current === null || hasActiveSelectionInContainer(el)) {
        return;
      }
      pausedScrollTopRef.current = null;
      if (initialScrolledRef.current && canFollowBottom(el)) {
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
    () => ({ followOrPause, clearPause, reconcileScroll }),
    [clearPause, followOrPause, reconcileScroll],
  );
}
