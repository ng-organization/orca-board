import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";

interface PausedScrollOutcome {
  readonly isNear: boolean;
  readonly shouldClearUnseen: boolean;
}

/**
 * Single baseline for bottom-following and selection-pause tracking.
 * `baselineTop` is the high-water scrollTop; `scrollTop` is the last observed offset (to measure browser clamping).
 */
export interface SeenPosition {
  readonly baselineTop: number;
  readonly scrollTop: number;
  readonly scrollHeight: number;
}

export function seenPosition(el: HTMLDivElement): SeenPosition {
  const top = el.clientHeight > 0
    ? Math.min(el.scrollTop, Math.max(0, el.scrollHeight - el.clientHeight))
    : el.scrollTop;
  return { baselineTop: top, scrollTop: top, scrollHeight: el.scrollHeight };
}

/**
 * Adjusts `seen` for any downward clamping caused by a taller viewport (`clientHeight`)
 * relative to `seen.scrollHeight`. Only the portion actually clamped off `seen.scrollTop`
 * lowers `baselineTop`, so previously reported upward scroll distance is preserved.
 */
export function applyClamp(seen: SeenPosition, clientHeight: number): SeenPosition {
  const maxTop = Math.max(0, seen.scrollHeight - clientHeight);
  const clampedScrollTop = Math.min(seen.scrollTop, maxTop);
  const clampedDelta = seen.scrollTop - clampedScrollTop;
  if (clampedDelta <= 0) return seen;
  return {
    baselineTop: Math.max(0, seen.baselineTop - clampedDelta),
    scrollTop: clampedScrollTop,
    scrollHeight: seen.scrollHeight,
  };
}

function clampForCurrentLayout(prev: SeenPosition, el: HTMLDivElement): SeenPosition {
  const clampedHeight = Math.min(prev.scrollHeight, el.scrollHeight);
  return applyClamp({ ...prev, scrollHeight: clampedHeight }, el.clientHeight);
}

/** Records a scroll event without lowering `baselineTop` except for browser clamping. */
export function advanceBaseline(prev: SeenPosition, el: HTMLDivElement): SeenPosition {
  const clamped = clampForCurrentLayout(prev, el);
  return {
    baselineTop: Math.max(clamped.baselineTop, el.scrollTop),
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
  };
}

/** Records a content-height update (append/stream/working while paused) after clamping against the previous height. */
function syncBaselineHeight(prev: SeenPosition, el: HTMLDivElement): SeenPosition {
  const clamped = clampForCurrentLayout(prev, el);
  return { ...clamped, scrollHeight: el.scrollHeight };
}

/**
 * Records a DOM-mutation height change without erasing unreported upward scrolls.
 * Reads heights before scrollTop so layout flushes and reports any browser clamping.
 */
export function observeBaselineHeight(
  prev: SeenPosition,
  el: HTMLDivElement,
  nearBottomThresholdPx: number,
): SeenPosition {
  const scrollHeight = el.scrollHeight;
  const clientHeight = el.clientHeight;
  if (clientHeight <= 0 || scrollHeight === prev.scrollHeight) {
    return prev;
  }
  if (scrollHeight > prev.scrollHeight) {
    return { ...clampForCurrentLayout(prev, el), scrollHeight };
  }
  if (scrollHeight - el.scrollTop - clientHeight <= nearBottomThresholdPx) {
    const clamped = applyClamp({ ...prev, scrollHeight }, clientHeight);
    return { ...clamped, scrollHeight };
  }
  return { ...prev, scrollHeight };
}

export interface SelectionScrollPause {
  readonly followOrPause: (el: HTMLDivElement) => void;
  readonly clearPause: () => void;
  readonly reconcileScroll: (
    el: HTMLDivElement,
    isNearBottom: boolean,
    seen: SeenPosition,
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
 * 选区暂停期间内容长高后，仅当用户相对基线水位往上滚超阈值且未贴近新底边时，
 * 才算主动离开底部；往下滚或小幅微调保持贴底意图，取消选区后恢复贴底并收起胶囊。
 */
function reconcilePausedScrollPosition(
  el: HTMLDivElement,
  isNearBottom: boolean,
  seen: SeenPosition,
  nearBottomThresholdPx: number,
  pausedRef: RefObject<boolean>,
): PausedScrollOutcome {
  if (!pausedRef.current) {
    return { isNear: isNearBottom, shouldClearUnseen: isNearBottom };
  }
  if (isNearBottom) {
    if (!hasActiveSelectionInContainer(el)) {
      pausedRef.current = false;
      return { isNear: true, shouldClearUnseen: true };
    }
    return { isNear: true, shouldClearUnseen: false };
  }
  if (seen.baselineTop - el.scrollTop > nearBottomThresholdPx) {
    pausedRef.current = false;
    return { isNear: false, shouldClearUnseen: false };
  }
  return { isNear: true, shouldClearUnseen: false };
}

// #870 (decision 111): pause auto-follow while text is selected so scrollTop updates cannot dismiss the OS copy menu.
export function useSelectionScrollPause(params: {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly initialScrolledRef: RefObject<boolean>;
  readonly lastSeenRef: RefObject<SeenPosition>;
  readonly canFollowBottom: (el: HTMLDivElement) => boolean;
  readonly onFollowBottom: (el: HTMLDivElement) => void;
  readonly onUnseenChange: (unseen: boolean) => void;
}): SelectionScrollPause {
  const { scrollRef, initialScrolledRef, lastSeenRef, canFollowBottom, onFollowBottom, onUnseenChange } = params;
  const pausedRef = useRef<boolean>(false);

  const followOrPause = useCallback(
    (el: HTMLDivElement): void => {
      if (hasActiveSelectionInContainer(el)) {
        pausedRef.current = true;
        lastSeenRef.current = syncBaselineHeight(lastSeenRef.current, el);
        onUnseenChange(true);
        return;
      }
      pausedRef.current = false;
      onFollowBottom(el);
    },
    [lastSeenRef, onFollowBottom, onUnseenChange],
  );

  const clearPause = useCallback((): void => {
    pausedRef.current = false;
  }, []);

  const reconcileScroll = useCallback(
    (
      el: HTMLDivElement,
      isNearBottom: boolean,
      seen: SeenPosition,
      nearBottomThresholdPx: number,
    ): PausedScrollOutcome =>
      reconcilePausedScrollPosition(el, isNearBottom, seen, nearBottomThresholdPx, pausedRef),
    [],
  );

  useEffect(() => {
    const handleSelectionChange = (): void => {
      const el = scrollRef.current;
      if (el === null || !pausedRef.current || hasActiveSelectionInContainer(el)) {
        return;
      }
      pausedRef.current = false;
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
