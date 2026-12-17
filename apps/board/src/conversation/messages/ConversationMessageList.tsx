import type { AgentId, ConversationSessionId } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useLayoutEffect, useRef, useState, type ReactElement } from "react";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import type { ComposerQuote } from "../composer/composer-quote-format.ts";
import type { ConversationStoreSnapshot } from "../session/conversation-store.ts";
import type { LoadOlderCallbacks } from "../session/use-conversation.ts";
import { ConversationBlockItem } from "./ConversationBlocks.tsx";
import { ReplyQuoteButton } from "./ReplyQuoteButton.tsx";

export interface ConversationMessageListProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly agentId: AgentId;
  readonly snapshot: ConversationStoreSnapshot;
  readonly forceScrollBottomNonce: number;
  readonly onLoadOlder: (callbacks?: LoadOlderCallbacks) => void;
  readonly onOpenSession: (sessionId: ConversationSessionId) => void;
  readonly onOpenTerminalFallback: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly onQuote?: (quote: ComposerQuote) => void;
}

const NEAR_BOTTOM_THRESHOLD_PX = 64;
const AUTO_LOAD_OLDER_THRESHOLD_PX = 80;

interface ScrollAnchorSnapshot {
  readonly scrollHeight: number;
  readonly scrollTop: number;
  readonly anchorBlockId: string | null;
  readonly anchorOffsetTop: number | null;
}

function findBlockSlotElement(
  scroller: HTMLDivElement,
  blockId: string,
): Element | null {
  for (const el of Array.from(scroller.querySelectorAll("[data-block-id]"))) {
    if (el.getAttribute("data-block-id") === blockId) return el;
  }
  return null;
}

function capturePrependAnchor(scroller: HTMLDivElement): ScrollAnchorSnapshot {
  const firstSlot = scroller.querySelector("[data-block-id]");
  const anchorBlockId = firstSlot?.getAttribute("data-block-id") ?? null;
  const anchorOffsetTop =
    firstSlot !== null ? firstSlot.getBoundingClientRect().top : null;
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

function findLastOwnerBlockId(snapshot: ConversationStoreSnapshot): string | null {
  if (snapshot.trackedMessages.length > 0 || snapshot.queuedMessages.length > 0) return null;
  for (let i = snapshot.blocks.length - 1; i >= 0; i -= 1) {
    const block = snapshot.blocks[i];
    if (block !== undefined && block.kind === "owner_message") return block.id;
  }
  return null;
}

function ConversationMessageContent(props: {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly agentId: AgentId;
  readonly snapshot: ConversationStoreSnapshot;
  readonly onOpenSession: (sessionId: ConversationSessionId) => void;
  readonly onOpenTerminalFallback: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly onQuote?: (quote: ComposerQuote) => void;
}): ReactElement {
  const { locale, snapshot } = props;
  if (snapshot.mode === "loading") {
    return (
      <p className="detail-loading-text" data-testid="conversation-loading">
        {t(locale, "conversation.loading")}
      </p>
    );
  }
  if (snapshot.mode === "empty") {
    return (
      <div className="conversation-empty-state" data-testid="conversation-empty">
        <h3 className="state-card-title">{t(locale, "conversation.empty_title")}</h3>
        <p className="state-card-body">{t(locale, "conversation.empty_body")}</p>
      </div>
    );
  }
  const lastOwnerBlockId = findLastOwnerBlockId(snapshot);
  return (
    <div className="conversation-blocks" data-testid="conversation-blocks">
      {snapshot.blocks.map((block) => (
        <div key={block.id} className="conversation-block-slot" data-block-id={block.id}>
          <ConversationBlockItem
            locale={locale}
            apiBundle={props.apiBundle}
            agentId={props.agentId}
            block={block}
            resolvedDeliveryState={snapshot.deliveryByBlockId[block.id]}
            isLastOwnerMessage={block.kind === "owner_message" && block.id === lastOwnerBlockId}
            onOpenSession={props.onOpenSession}
            onOpenTerminalFallback={props.onOpenTerminalFallback}
            onUnauthorized={props.onUnauthorized}
            onVersionMismatch={props.onVersionMismatch}
            {...(props.onQuote !== undefined ? { onQuote: props.onQuote } : {})}
          />
        </div>
      ))}
    </div>
  );
}

function scrollElementToBottom(
  el: HTMLDivElement,
  nearBottomRef: React.RefObject<boolean>,
  onScrolledChange: (scrolled: boolean) => void,
): void {
  el.scrollTop = el.scrollHeight;
  nearBottomRef.current = true;
  onScrolledChange(el.scrollTop > 0);
}

function useStickyBottomOnResize(params: {
  readonly scrollRef: React.RefObject<HTMLDivElement | null>;
  readonly nearBottomRef: React.RefObject<boolean>;
  readonly initialScrolledRef: React.RefObject<boolean>;
  readonly onScrolledChange: (scrolled: boolean) => void;
}): void {
  const { scrollRef, nearBottomRef, initialScrolledRef, onScrolledChange } = params;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    let prevWidth = el.clientWidth;
    let prevHeight = el.clientHeight;
    const observer = new ResizeObserver(() => {
      const nextWidth = el.clientWidth;
      const nextHeight = el.clientHeight;
      if (nextHeight > 0 && (nextHeight !== prevHeight || nextWidth !== prevWidth)) {
        if (initialScrolledRef.current && nearBottomRef.current) {
          scrollElementToBottom(el, nearBottomRef, onScrolledChange);
        }
        prevWidth = nextWidth;
        prevHeight = nextHeight;
      }
    });
    observer.observe(el);
    return () => { observer.disconnect(); };
  }, [initialScrolledRef, nearBottomRef, onScrolledChange, scrollRef]);
}

interface ScrollEffectsParams {
  readonly scrollRef: React.RefObject<HTMLDivElement | null>;
  readonly anchorRef: React.RefObject<ScrollAnchorSnapshot | null>;
  readonly nearBottomRef: React.RefObject<boolean>;
  readonly initialScrolledRef: React.RefObject<boolean>;
  readonly snapshot: ConversationStoreSnapshot;
  readonly forceScrollBottomNonce: number;
  readonly onUnseen: (version: number) => void;
  readonly onScrolledChange: (scrolled: boolean) => void;
}

function useScrollEffects(params: ScrollEffectsParams): void {
  const { scrollRef, anchorRef, nearBottomRef, initialScrolledRef, snapshot, forceScrollBottomNonce, onUnseen, onScrolledChange } = params;
  const lastForceNonceRef = useRef<number>(0);
  const lastAppendVersionRef = useRef<number>(0);
  const lastPrependVersionRef = useRef<number>(0);

  useStickyBottomOnResize({ scrollRef, nearBottomRef, initialScrolledRef, onScrolledChange });

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null || initialScrolledRef.current || snapshot.mode !== "conversation") return;
    initialScrolledRef.current = true;
    scrollElementToBottom(el, nearBottomRef, onScrolledChange);
  }, [initialScrolledRef, nearBottomRef, onScrolledChange, scrollRef, snapshot.mode]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null || snapshot.prependVersion <= lastPrependVersionRef.current) return;
    lastPrependVersionRef.current = snapshot.prependVersion;
    const anchor = anchorRef.current;
    anchorRef.current = null;
    if (anchor === null) return;
    el.scrollTop = anchor.scrollTop + computePrependHeightDelta(el, anchor);
    onScrolledChange(el.scrollTop > 0);
  }, [anchorRef, onScrolledChange, scrollRef, snapshot.prependVersion]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    if (forceScrollBottomNonce > lastForceNonceRef.current) {
      lastForceNonceRef.current = forceScrollBottomNonce;
      lastAppendVersionRef.current = snapshot.liveAppendVersion;
      scrollElementToBottom(el, nearBottomRef, onScrolledChange);
      return;
    }
    if (snapshot.liveAppendVersion <= lastAppendVersionRef.current) return;
    lastAppendVersionRef.current = snapshot.liveAppendVersion;
    if (nearBottomRef.current) scrollElementToBottom(el, nearBottomRef, onScrolledChange);
    else onUnseen(snapshot.liveAppendVersion);
  }, [forceScrollBottomNonce, nearBottomRef, onScrolledChange, onUnseen, scrollRef, snapshot.liveAppendVersion]);
}

function LoadOlderBar(props: {
  readonly locale: Locale;
  readonly loading: boolean;
  readonly onTrigger: () => void;
}): ReactElement {
  return (
    <div className="load-older-bar">
      <button type="button" className="secondary-button" data-testid="load-older-button" disabled={props.loading} onClick={props.onTrigger}>
        {props.loading ? t(props.locale, "conversation.loading_older") : t(props.locale, "conversation.load_older")}
      </button>
    </div>
  );
}

export function ConversationMessageList(props: ConversationMessageListProps): ReactElement {
  const { locale, snapshot, onLoadOlder } = props;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = useRef<ScrollAnchorSnapshot | null>(null);
  const nearBottomRef = useRef<boolean>(true);
  const initialScrolledRef = useRef<boolean>(false);
  const [unseenVersion, setUnseenVersion] = useState<number>(0);
  const [isScrolled, setIsScrolled] = useState<boolean>(false);

  useScrollEffects({
    scrollRef, anchorRef, nearBottomRef, initialScrolledRef, snapshot,
    forceScrollBottomNonce: props.forceScrollBottomNonce, onUnseen: setUnseenVersion, onScrolledChange: setIsScrolled,
  });

  const triggerLoadOlder = (): void => {
    onLoadOlder({
      onBeforePrepend: () => { if (scrollRef.current !== null) anchorRef.current = capturePrependAnchor(scrollRef.current); },
      onSettled: (loaded) => { if (!loaded) anchorRef.current = null; },
    });
  };
  const jumpToLatest = (): void => {
    if (scrollRef.current !== null) scrollElementToBottom(scrollRef.current, nearBottomRef, setIsScrolled);
    setUnseenVersion(0);
  };
  const handleScroll = (): void => {
    const el = scrollRef.current;
    if (el === null) return;
    setIsScrolled(el.scrollTop > 0);
    const isNear = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_THRESHOLD_PX;
    nearBottomRef.current = isNear;
    if (isNear && unseenVersion !== 0) setUnseenVersion(0);
    if (el.scrollTop <= AUTO_LOAD_OLDER_THRESHOLD_PX && snapshot.hasMoreOlder && !snapshot.loadingOlder) triggerLoadOlder();
  };
  const hasUnseenNew = unseenVersion > 0 && unseenVersion <= snapshot.liveAppendVersion;
  return (
    <div className="conversation-scroll-wrap" data-scrolled={isScrolled ? "true" : undefined}>
      <div ref={scrollRef} className="conversation-scroll" data-testid="conversation-scroll" onScroll={handleScroll}>
        {snapshot.hasMoreOlder ? <LoadOlderBar locale={locale} loading={snapshot.loadingOlder} onTrigger={triggerLoadOlder} /> : null}
        <ConversationMessageContent {...props} />
        {hasUnseenNew ? (
          <div className="jump-latest-anchor">
            <button type="button" className="jump-latest-pill" data-testid="jump-latest-button" onClick={jumpToLatest}>
              {t(locale, "conversation.jump_to_latest")}
            </button>
          </div>
        ) : null}
      </div>
      <ReplyQuoteButton locale={locale} scrollRef={scrollRef} onQuote={props.onQuote} />
    </div>
  );
}
