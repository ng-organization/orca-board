import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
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
  return {
    scrollHeight: scroller.scrollHeight,
    scrollTop: scroller.scrollTop,
    anchorBlockId: firstSlot?.getAttribute("data-block-id") ?? null,
    anchorOffsetTop: firstSlot !== null ? firstSlot.getBoundingClientRect().top : null,
  };
}

function computePrependHeightDelta(scroller: HTMLDivElement, anchor: ScrollAnchorSnapshot): number {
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
  if (sel === null || sel.isCollapsed || sel.rangeCount === 0 || sel.toString().trim().length === 0) return false;
  const range = sel.getRangeAt(0);
  return container.contains(range.commonAncestorContainer) || container.contains(range.startContainer) || container.contains(range.endContainer);
}

// #870 (decision 111): pause auto-follow while text is selected so scrollTop updates cannot dismiss the OS copy menu.
function followBottomOrPauseForSelection(
  el: HTMLDivElement,
  nearBottomRef: RefObject<boolean>,
  lastClientHeightRef: RefObject<number>,
  pausedForSelectionRef: RefObject<boolean>,
  onScrolledChange: (scrolled: boolean) => void,
  onUnseenChange: (unseen: boolean) => void,
): void {
  if (hasActiveSelectionInContainer(el)) {
    pausedForSelectionRef.current = true;
    onUnseenChange(true);
    return;
  }
  pausedForSelectionRef.current = false;
  scrollElementToBottom(el, nearBottomRef, lastClientHeightRef, onScrolledChange);
}

interface CommonScrollParams {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly nearBottomRef: RefObject<boolean>;
  readonly initialScrolledRef: RefObject<boolean>;
  readonly lastClientHeightRef: RefObject<number>;
  readonly onScrolledChange: (scrolled: boolean) => void;
}

function useSelectionResume(params: CommonScrollParams & {
  readonly pausedForSelectionRef: RefObject<boolean>;
  readonly onUnseenChange: (unseen: boolean) => void;
}): void {
  const { scrollRef, nearBottomRef, initialScrolledRef, lastClientHeightRef, pausedForSelectionRef, onScrolledChange, onUnseenChange } = params;
  useEffect(() => {
    const handleSelectionChange = (): void => {
      const el = scrollRef.current;
      if (el === null || !pausedForSelectionRef.current || hasActiveSelectionInContainer(el)) return;
      pausedForSelectionRef.current = false;
      if (initialScrolledRef.current && nearBottomRef.current) {
        scrollElementToBottom(el, nearBottomRef, lastClientHeightRef, onScrolledChange);
        onUnseenChange(false);
      }
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => { document.removeEventListener("selectionchange", handleSelectionChange); };
  }, [initialScrolledRef, lastClientHeightRef, nearBottomRef, onScrolledChange, onUnseenChange, pausedForSelectionRef, scrollRef]);
}

function useStickyBottomOnResize(params: CommonScrollParams): void {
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
    return () => { observer.disconnect(); };
  }, [initialScrolledRef, lastClientHeightRef, nearBottomRef, onScrolledChange, scrollRef]);
}

function useAppendAndForceScroll(params: CommonScrollParams & {
  readonly pausedForSelectionRef: RefObject<boolean>;
  readonly liveAppendVersion: number;
  readonly liveContentVersion: number;
  readonly forceScrollBottomNonce: number;
  readonly onUnseenChange: (unseen: boolean) => void;
}): void {
  const {
    scrollRef, nearBottomRef, initialScrolledRef, lastClientHeightRef, pausedForSelectionRef,
    liveAppendVersion, liveContentVersion, forceScrollBottomNonce, onUnseenChange, onScrolledChange,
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
      pausedForSelectionRef.current = false;
      scrollElementToBottom(el, nearBottomRef, lastClientHeightRef, onScrolledChange);
      onUnseenChange(false);
      return;
    }
    const appended = liveAppendVersion > lastAppendVersionRef.current;
    const contentUpdated = liveContentVersion > lastContentVersionRef.current;
    if (appended) lastAppendVersionRef.current = liveAppendVersion;
    if (contentUpdated) lastContentVersionRef.current = liveContentVersion;
    if (!appended && !contentUpdated) return;
    if (nearBottomRef.current && initialScrolledRef.current) {
      followBottomOrPauseForSelection(el, nearBottomRef, lastClientHeightRef, pausedForSelectionRef, onScrolledChange, onUnseenChange);
    } else if (appended) {
      onUnseenChange(true);
    }
  }, [
    forceScrollBottomNonce, initialScrolledRef, lastClientHeightRef, liveAppendVersion, liveContentVersion,
    nearBottomRef, onScrolledChange, onUnseenChange, pausedForSelectionRef, scrollRef,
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
  readonly pausedForSelectionRef: RefObject<boolean>;
  readonly hasMoreOlder: boolean;
  readonly loadingOlder: boolean;
  readonly onLoadOlder: (callbacks?: LoadOlderCallbacks) => void;
  readonly setIsScrolled: (scrolled: boolean) => void;
  readonly setHasUnseenNew: (unseen: boolean) => void;
}) {
  const {
    scrollRef, anchorRef, nearBottomRef, lastClientHeightRef, pausedForSelectionRef,
    hasMoreOlder, loadingOlder, onLoadOlder, setIsScrolled, setHasUnseenNew,
  } = params;

  const triggerLoadOlder = useCallback((): void => {
    onLoadOlder({
      onBeforePrepend: () => { if (scrollRef.current !== null) anchorRef.current = capturePrependAnchor(scrollRef.current); },
      onSettled: (loaded) => { if (!loaded) anchorRef.current = null; },
    });
  }, [anchorRef, onLoadOlder, scrollRef]);

  const jumpToLatest = useCallback((): void => {
    pausedForSelectionRef.current = false;
    if (scrollRef.current !== null) scrollElementToBottom(scrollRef.current, nearBottomRef, lastClientHeightRef, setIsScrolled);
    setHasUnseenNew(false);
  }, [lastClientHeightRef, nearBottomRef, pausedForSelectionRef, scrollRef, setHasUnseenNew, setIsScrolled]);

  const handleScroll = useCallback((): void => {
    const el = scrollRef.current;
    if (el === null) return;
    setIsScrolled(el.scrollTop > 0);
    const effectiveHeight = nearBottomRef.current && el.clientHeight < lastClientHeightRef.current ? lastClientHeightRef.current : el.clientHeight;
    const isNear = el.scrollHeight - el.scrollTop - effectiveHeight <= NEAR_BOTTOM_THRESHOLD_PX;
    nearBottomRef.current = isNear;
    if (isNear && !(pausedForSelectionRef.current && hasActiveSelectionInContainer(el))) setHasUnseenNew(false);
    if (el.scrollTop <= AUTO_LOAD_OLDER_THRESHOLD_PX && hasMoreOlder && !loadingOlder) triggerLoadOlder();
  }, [hasMoreOlder, lastClientHeightRef, loadingOlder, nearBottomRef, pausedForSelectionRef, scrollRef, setHasUnseenNew, setIsScrolled, triggerLoadOlder]);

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
  const pausedForSelectionRef = useRef<boolean>(false);
  const prevIsWorkingRef = useRef<boolean>(isWorking);
  const [hasUnseenNew, setHasUnseenNew] = useState<boolean>(false);
  const [isScrolled, setIsScrolled] = useState<boolean>(false);

  useStickyBottomOnResize({ scrollRef, nearBottomRef, initialScrolledRef, lastClientHeightRef, onScrolledChange: setIsScrolled });
  useSelectionResume({ scrollRef, nearBottomRef, initialScrolledRef, lastClientHeightRef, pausedForSelectionRef, onScrolledChange: setIsScrolled, onUnseenChange: setHasUnseenNew });
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el !== null && !initialScrolledRef.current && hasContent) {
      initialScrolledRef.current = true;
      scrollElementToBottom(el, nearBottomRef, lastClientHeightRef, setIsScrolled);
    }
  }, [hasContent, scrollRef]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const changed = prevIsWorkingRef.current !== isWorking;
    prevIsWorkingRef.current = isWorking;
    if (changed && el !== null && initialScrolledRef.current && nearBottomRef.current) {
      followBottomOrPauseForSelection(el, nearBottomRef, lastClientHeightRef, pausedForSelectionRef, setIsScrolled, setHasUnseenNew);
    }
  }, [isWorking, scrollRef]);
  usePrependScrollRestore({ scrollRef, anchorRef, prependVersion: snapshot.prependVersion, onScrolledChange: setIsScrolled });
  useAppendAndForceScroll({
    scrollRef, nearBottomRef, initialScrolledRef, lastClientHeightRef, pausedForSelectionRef,
    liveAppendVersion: snapshot.liveAppendVersion, liveContentVersion: snapshot.liveContentVersion,
    forceScrollBottomNonce, onUnseenChange: setHasUnseenNew, onScrolledChange: setIsScrolled,
  });
  const actions = useScrollActionHandlers({
    scrollRef, anchorRef, nearBottomRef, lastClientHeightRef, pausedForSelectionRef,
    hasMoreOlder: snapshot.hasMoreOlder, loadingOlder: snapshot.loadingOlder,
    onLoadOlder, setIsScrolled, setHasUnseenNew,
  });
  return { isScrolled, hasUnseenNew, ...actions };
}
