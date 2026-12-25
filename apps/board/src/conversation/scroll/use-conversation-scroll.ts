import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { ConversationStoreSnapshot } from "../session/conversation-store.ts";
import type { LoadOlderCallbacks } from "../session/use-conversation.ts";
import {
  advanceBaseline,
  seenPosition,
  useSelectionScrollPause,
  type SeenPosition,
  type SelectionScrollPause,
} from "./use-conversation-scroll-selection.ts";
import { useLandAtLatestOnAlert } from "./use-land-at-latest-on-alert.ts";
import {
  NEAR_BOTTOM_THRESHOLD_PX,
  scrollElementToBottom,
  stillFollowsBottom,
  useStickyBottomOnResize,
} from "./use-sticky-bottom-on-resize.ts";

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

function useAppendAndForceScroll(params: {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly nearBottomRef: RefObject<boolean>;
  readonly initialScrolledRef: RefObject<boolean>;
  readonly lastSeenRef: RefObject<SeenPosition>;
  readonly selectionPause: SelectionScrollPause;
  readonly liveAppendVersion: number;
  readonly liveContentVersion: number;
  readonly forceScrollBottomNonce: number;
  readonly onFollowBottom: (el: HTMLDivElement) => void;
  readonly onUnseenChange: (unseen: boolean) => void;
}): void {
  const {
    scrollRef, nearBottomRef, initialScrolledRef, lastSeenRef, selectionPause,
    liveAppendVersion, liveContentVersion, forceScrollBottomNonce, onFollowBottom, onUnseenChange,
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
      selectionPause.clearPause();
      onFollowBottom(el);
      onUnseenChange(false);
      return;
    }
    const appended = liveAppendVersion > lastAppendVersionRef.current;
    const contentUpdated = liveContentVersion > lastContentVersionRef.current;
    if (appended) lastAppendVersionRef.current = liveAppendVersion;
    if (contentUpdated) lastContentVersionRef.current = liveContentVersion;
    if (!appended && !contentUpdated) return;
    const wasNearBottom = nearBottomRef.current;
    if (stillFollowsBottom(el, nearBottomRef, lastSeenRef) && initialScrolledRef.current) {
      selectionPause.followOrPause(el);
    } else if (appended || (contentUpdated && wasNearBottom && initialScrolledRef.current)) {
      onUnseenChange(true);
    }
  }, [
    forceScrollBottomNonce, initialScrolledRef, lastSeenRef, liveAppendVersion, liveContentVersion,
    nearBottomRef, onFollowBottom, onUnseenChange, scrollRef, selectionPause,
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
  readonly lastSeenRef: RefObject<SeenPosition>;
  readonly selectionPause: SelectionScrollPause;
  readonly hasMoreOlder: boolean;
  readonly loadingOlder: boolean;
  readonly onLoadOlder: (callbacks?: LoadOlderCallbacks) => void;
  readonly onFollowBottom: (el: HTMLDivElement) => void;
  readonly setIsScrolled: (scrolled: boolean) => void;
  readonly setHasUnseenNew: (unseen: boolean) => void;
}) {
  const {
    scrollRef, anchorRef, nearBottomRef, lastClientHeightRef, lastSeenRef, selectionPause,
    hasMoreOlder, loadingOlder, onLoadOlder, onFollowBottom, setIsScrolled, setHasUnseenNew,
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
    selectionPause.clearPause();
    if (scrollRef.current !== null) {
      onFollowBottom(scrollRef.current);
    }
    setHasUnseenNew(false);
  }, [onFollowBottom, scrollRef, selectionPause, setHasUnseenNew]);

  const handleScroll = useCallback((): void => {
    const el = scrollRef.current;
    if (el === null) return;
    const nextSeen = advanceBaseline(lastSeenRef.current, el);
    lastSeenRef.current = nextSeen;
    setIsScrolled(el.scrollTop > 0);
    const effectiveHeight =
      nearBottomRef.current && el.clientHeight < lastClientHeightRef.current
        ? lastClientHeightRef.current
        : el.clientHeight;
    const isNearBottom = el.scrollHeight - el.scrollTop - effectiveHeight <= NEAR_BOTTOM_THRESHOLD_PX;
    const wasNearBottom = nearBottomRef.current;
    const { isNear, shouldClearUnseen } = selectionPause.reconcileScroll(el, isNearBottom, nextSeen, NEAR_BOTTOM_THRESHOLD_PX);
    nearBottomRef.current = isNear;
    if (!wasNearBottom && isNear) {
      lastSeenRef.current = seenPosition(el);
    }
    if (shouldClearUnseen) setHasUnseenNew(false);
    if (el.scrollTop <= AUTO_LOAD_OLDER_THRESHOLD_PX && hasMoreOlder && !loadingOlder) {
      triggerLoadOlder();
    }
  }, [
    hasMoreOlder, lastClientHeightRef, lastSeenRef, loadingOlder, nearBottomRef,
    scrollRef, selectionPause, setHasUnseenNew, setIsScrolled, triggerLoadOlder,
  ]);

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
  const lastSeenRef = useRef<SeenPosition>({ baselineTop: 0, scrollTop: 0, scrollHeight: 0 });
  const prevIsWorkingRef = useRef<boolean>(isWorking);
  const [hasUnseenNew, setHasUnseenNew] = useState<boolean>(false);
  const [isScrolled, setIsScrolled] = useState<boolean>(false);

  const followBottom = useCallback((el: HTMLDivElement): void => {
    scrollElementToBottom(el, nearBottomRef, lastClientHeightRef, lastSeenRef, setIsScrolled);
  }, []);
  const checkStillFollowsBottom = useCallback(
    (el: HTMLDivElement): boolean => stillFollowsBottom(el, nearBottomRef, lastSeenRef),
    [],
  );

  const selectionPause = useSelectionScrollPause({
    scrollRef, initialScrolledRef, lastSeenRef, canFollowBottom: checkStillFollowsBottom, onFollowBottom: followBottom, onUnseenChange: setHasUnseenNew,
  });

  useStickyBottomOnResize({
    scrollRef, nearBottomRef, initialScrolledRef, lastClientHeightRef, lastSeenRef, onScrolledChange: setIsScrolled,
  });
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el !== null && !initialScrolledRef.current && hasContent) {
      initialScrolledRef.current = true;
      followBottom(el);
    }
  }, [followBottom, hasContent, scrollRef]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const changed = prevIsWorkingRef.current !== isWorking;
    prevIsWorkingRef.current = isWorking;
    if (changed && el !== null && initialScrolledRef.current && stillFollowsBottom(el, nearBottomRef, lastSeenRef)) {
      selectionPause.followOrPause(el);
    }
  }, [isWorking, scrollRef, selectionPause]);
  usePrependScrollRestore({ scrollRef, anchorRef, prependVersion: snapshot.prependVersion, onScrolledChange: setIsScrolled });
  useAppendAndForceScroll({
    scrollRef, nearBottomRef, initialScrolledRef, lastSeenRef, selectionPause,
    liveAppendVersion: snapshot.liveAppendVersion, liveContentVersion: snapshot.liveContentVersion,
    forceScrollBottomNonce, onFollowBottom: followBottom, onUnseenChange: setHasUnseenNew,
  });
  const actions = useScrollActionHandlers({
    scrollRef, anchorRef, nearBottomRef, lastClientHeightRef, lastSeenRef, selectionPause,
    hasMoreOlder: snapshot.hasMoreOlder, loadingOlder: snapshot.loadingOlder,
    onLoadOlder, onFollowBottom: followBottom, setIsScrolled, setHasUnseenNew,
  });
  useLandAtLatestOnAlert(scrollRef, actions.jumpToLatest);
  return { isScrolled, hasUnseenNew, ...actions };
}
