import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { ConversationStoreSnapshot } from "../session/conversation-store.ts";
import type { LoadOlderCallbacks } from "../session/use-conversation.ts";

const NEAR_BOTTOM_THRESHOLD_PX = 64;
const AUTO_LOAD_OLDER_THRESHOLD_PX = 80;

interface ScrollAnchorSnapshot {
  readonly scrollHeight: number;
  readonly scrollTop: number;
  readonly anchorBlockId: string | null;
  readonly anchorOffsetTop: number | null;
}

export interface ConversationScrollControls {
  readonly isScrolled: boolean;
  readonly hasUnseenNew: boolean;
  readonly triggerLoadOlder: () => void;
  readonly jumpToLatest: () => void;
  readonly handleScroll: () => void;
}

function findBlockSlotElement(scroller: HTMLDivElement, blockId: string): Element | null {
  for (const el of Array.from(scroller.querySelectorAll("[data-block-id]"))) {
    if (el.getAttribute("data-block-id") === blockId) return el;
  }
  return null;
}

function capturePrependAnchor(scroller: HTMLDivElement): ScrollAnchorSnapshot {
  const firstSlot = scroller.querySelector("[data-block-id]");
  const anchorBlockId = firstSlot?.getAttribute("data-block-id") ?? null;
  const anchorOffsetTop = firstSlot !== null ? firstSlot.getBoundingClientRect().top : null;
  return {
    scrollHeight: scroller.scrollHeight,
    scrollTop: scroller.scrollTop,
    anchorBlockId,
    anchorOffsetTop,
  };
}

function computePrependHeightDelta(
  scroller: HTMLDivElement,
  anchor: ScrollAnchorSnapshot,
): number {
  if (anchor.anchorBlockId !== null && anchor.anchorOffsetTop !== null) {
    const slot = findBlockSlotElement(scroller, anchor.anchorBlockId);
    if (slot !== null) {
      const topDelta = slot.getBoundingClientRect().top - anchor.anchorOffsetTop;
      if (topDelta > 0) return topDelta;
    }
  }
  return Math.max(0, scroller.scrollHeight - anchor.scrollHeight);
}

function scrollElementToBottom(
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

function hasActiveSelectionInContainer(container: HTMLElement): boolean {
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

function useStickyBottomOnResize(params: {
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

function useAppendAndForceScroll(params: {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly nearBottomRef: RefObject<boolean>;
  readonly initialScrolledRef: RefObject<boolean>;
  readonly lastClientHeightRef: RefObject<number>;
  readonly liveAppendVersion: number;
  readonly liveContentVersion: number;
  readonly forceScrollBottomNonce: number;
  readonly onUnseen: (version: number) => void;
  readonly onScrolledChange: (scrolled: boolean) => void;
}): void {
  const {
    scrollRef, nearBottomRef, initialScrolledRef, lastClientHeightRef,
    liveAppendVersion, liveContentVersion, forceScrollBottomNonce, onUnseen, onScrolledChange,
  } = params;
  const lastForceNonceRef = useRef<number>(0);
  const lastAppendVersionRef = useRef<number>(0);
  const lastContentVersionRef = useRef<number>(0);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    if (forceScrollBottomNonce > lastForceNonceRef.current) {
      lastForceNonceRef.current = forceScrollBottomNonce;
      lastAppendVersionRef.current = liveAppendVersion;
      lastContentVersionRef.current = liveContentVersion;
      initialScrolledRef.current = true;
      scrollElementToBottom(el, nearBottomRef, lastClientHeightRef, onScrolledChange);
      return;
    }
    const appended = liveAppendVersion > lastAppendVersionRef.current;
    const contentUpdated = liveContentVersion > lastContentVersionRef.current;
    if (appended) lastAppendVersionRef.current = liveAppendVersion;
    if (contentUpdated) lastContentVersionRef.current = liveContentVersion;
    if (!appended && !contentUpdated) return;
    if (nearBottomRef.current && initialScrolledRef.current) {
      scrollElementToBottom(el, nearBottomRef, lastClientHeightRef, onScrolledChange);
    } else if (appended) {
      onUnseen(liveAppendVersion);
    }
  }, [
    forceScrollBottomNonce, initialScrolledRef, lastClientHeightRef, liveAppendVersion,
    liveContentVersion, nearBottomRef, onScrolledChange, onUnseen, scrollRef,
  ]);
}

function usePrependScrollRestore(params: {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly anchorRef: RefObject<ScrollAnchorSnapshot | null>;
  readonly prependVersion: number;
  readonly onScrolledChange: (scrolled: boolean) => void;
}): void {
  const { scrollRef, anchorRef, prependVersion, onScrolledChange } = params;
  const lastPrependVersionRef = useRef<number>(0);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null || prependVersion <= lastPrependVersionRef.current) return;
    lastPrependVersionRef.current = prependVersion;
    const anchor = anchorRef.current;
    anchorRef.current = null;
    if (anchor === null) return;
    el.scrollTop = anchor.scrollTop + computePrependHeightDelta(el, anchor);
    onScrolledChange(el.scrollTop > 0);
  }, [anchorRef, onScrolledChange, prependVersion, scrollRef]);
}

function useScrollActionHandlers(params: {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly anchorRef: RefObject<ScrollAnchorSnapshot | null>;
  readonly nearBottomRef: RefObject<boolean>;
  readonly lastClientHeightRef: RefObject<number>;
  readonly hasMoreOlder: boolean;
  readonly loadingOlder: boolean;
  readonly onLoadOlder: (callbacks?: LoadOlderCallbacks) => void;
  readonly setIsScrolled: (scrolled: boolean) => void;
  readonly setUnseenVersion: React.Dispatch<React.SetStateAction<number>>;
}) {
  const {
    scrollRef, anchorRef, nearBottomRef, lastClientHeightRef,
    hasMoreOlder, loadingOlder, onLoadOlder, setIsScrolled, setUnseenVersion,
  } = params;

  const triggerLoadOlder = useCallback((): void => {
    onLoadOlder({
      onBeforePrepend: () => {
        if (scrollRef.current !== null) anchorRef.current = capturePrependAnchor(scrollRef.current);
      },
      onSettled: (loaded) => {
        if (!loaded) anchorRef.current = null;
      },
    });
  }, [anchorRef, onLoadOlder, scrollRef]);

  const jumpToLatest = useCallback((): void => {
    if (scrollRef.current !== null) {
      scrollElementToBottom(scrollRef.current, nearBottomRef, lastClientHeightRef, setIsScrolled);
    }
    setUnseenVersion(0);
  }, [lastClientHeightRef, nearBottomRef, scrollRef, setIsScrolled, setUnseenVersion]);

  const handleScroll = useCallback((): void => {
    const el = scrollRef.current;
    if (el === null) return;
    setIsScrolled(el.scrollTop > 0);
    const effectiveHeight =
      nearBottomRef.current && el.clientHeight < lastClientHeightRef.current
        ? lastClientHeightRef.current
        : el.clientHeight;
    const isNear = el.scrollHeight - el.scrollTop - effectiveHeight <= NEAR_BOTTOM_THRESHOLD_PX;
    nearBottomRef.current = isNear;
    if (isNear) setUnseenVersion((prev) => (prev !== 0 ? 0 : prev));
    if (el.scrollTop <= AUTO_LOAD_OLDER_THRESHOLD_PX && hasMoreOlder && !loadingOlder) {
      triggerLoadOlder();
    }
  }, [hasMoreOlder, lastClientHeightRef, loadingOlder, nearBottomRef, scrollRef, setIsScrolled, setUnseenVersion, triggerLoadOlder]);

  return { triggerLoadOlder, jumpToLatest, handleScroll };
}

export function useConversationScroll(params: {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly snapshot: ConversationStoreSnapshot;
  readonly isWorking: boolean;
  readonly hasContent?: boolean;
  readonly forceScrollBottomNonce: number;
  readonly onLoadOlder: (callbacks?: LoadOlderCallbacks) => void;
}): ConversationScrollControls {
  const { scrollRef, snapshot, isWorking, forceScrollBottomNonce, onLoadOlder } = params;
  const hasContent = params.hasContent ?? snapshot.mode === "conversation";
  const anchorRef = useRef<ScrollAnchorSnapshot | null>(null);
  const nearBottomRef = useRef<boolean>(true);
  const initialScrolledRef = useRef<boolean>(false);
  const lastClientHeightRef = useRef<number>(0);
  const [unseenVersion, setUnseenVersion] = useState<number>(0);
  const [isScrolled, setIsScrolled] = useState<boolean>(false);

  useStickyBottomOnResize({ scrollRef, nearBottomRef, initialScrolledRef, lastClientHeightRef, onScrolledChange: setIsScrolled });
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el !== null && !initialScrolledRef.current && hasContent) {
      initialScrolledRef.current = true;
      scrollElementToBottom(el, nearBottomRef, lastClientHeightRef, setIsScrolled);
    }
  }, [hasContent, scrollRef]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el !== null && initialScrolledRef.current && nearBottomRef.current) {
      scrollElementToBottom(el, nearBottomRef, lastClientHeightRef, setIsScrolled);
    }
  }, [isWorking, scrollRef]);
  usePrependScrollRestore({ scrollRef, anchorRef, prependVersion: snapshot.prependVersion, onScrolledChange: setIsScrolled });
  useAppendAndForceScroll({
    scrollRef, nearBottomRef, initialScrolledRef, lastClientHeightRef,
    liveAppendVersion: snapshot.liveAppendVersion, liveContentVersion: snapshot.liveContentVersion,
    forceScrollBottomNonce, onUnseen: setUnseenVersion, onScrolledChange: setIsScrolled,
  });
  const actions = useScrollActionHandlers({
    scrollRef, anchorRef, nearBottomRef, lastClientHeightRef,
    hasMoreOlder: snapshot.hasMoreOlder, loadingOlder: snapshot.loadingOlder,
    onLoadOlder, setIsScrolled, setUnseenVersion,
  });
  return { isScrolled, hasUnseenNew: unseenVersion > 0 && unseenVersion <= snapshot.liveAppendVersion, ...actions };
}
