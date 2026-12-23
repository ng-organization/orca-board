import type {
  AgentId,
  AgentSummary,
  ConversationSessionId,
  ConversationUnknownReason,
  OutboundMessageId,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { Fragment, useMemo, useRef, type ReactElement } from "react";
import { ApprovalDecisionRecordRow } from "../../questions/ApprovalDecisionRecordRow.tsx";
import { groupDecisionRecordsByAnchor, type AnchoredDecisionBuckets } from "../../questions/decision-record-anchoring.ts";
import type { ApprovalDecisionRecord } from "../../questions/question-store.ts";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { ActivityTraceGroup } from "../activity/ActivityTraceGroup.tsx";
import { groupConversationBlocks, type GroupedConversationItem } from "../activity/activity-grouping.ts";
import { FileDiffGroup } from "../activity/FileDiffGroup.tsx";
import { LiveActivityBar } from "../activity/LiveActivityBar.tsx";
import type { ComposerQuote } from "../composer/composer-quote-format.ts";
import { anchorPendingOutboundItems, type AnchoredOutboundBuckets } from "../delivery/outbound-bubble-anchoring.ts";
import { useConversationScroll } from "../scroll/use-conversation-scroll.ts";
import { selectQueuedTrayItems, type QueuedTrayItem } from "../session/conversation-queue-view.ts";
import type { ConversationStoreSnapshot } from "../session/conversation-store.ts";
import { formatUnknownReason } from "../session/unknown-reason-labels.ts";
import type { LoadOlderCallbacks } from "../session/use-conversation.ts";
import { ConversationBlockItem } from "./ConversationBlocks.tsx";
import { QueuedOwnerMessageView } from "./ConversationMessageBubbles.tsx";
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
  readonly onCancelRetry?: ((messageId: OutboundMessageId) => void) | undefined;
  readonly agent?: AgentSummary | null;
  readonly viewingPreviousSession?: boolean;
  readonly referenceNowMs?: number;
  readonly decisionRecords?: readonly ApprovalDecisionRecord[];
}

const EMPTY_DECISION_RECORDS: readonly ApprovalDecisionRecord[] = [];

function ConversationEmptyState(props: {
  readonly locale: Locale;
  /** `null` when the agent really has not spoken yet. */
  readonly unknownReason: ConversationUnknownReason | null;
}): ReactElement {
  const { locale, unknownReason } = props;
  return (
    <div
      data-testid="conversation-empty"
      className="m-auto flex max-w-(--size-empty-max-width) flex-col items-center gap-2 px-4 py-6 text-center"
    >
      <span
        aria-hidden="true"
        className="mb-0.5 inline-flex size-12 items-center justify-center rounded-full bg-bg-subtle text-text-muted"
      >
        <svg className="size-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      </span>
      <h3 className="m-0 text-project leading-tight font-semibold text-text-primary">
        {t(locale, unknownReason !== null ? "conversation.empty_not_found_title" : "conversation.empty_title")}
      </h3>
      <p className="m-0 text-caption leading-body text-text-muted">
        {unknownReason !== null ? formatUnknownReason(locale, unknownReason) : t(locale, "conversation.empty_body")}
      </p>
    </div>
  );
}

function GroupedItemSlot(props: {
  readonly item: GroupedConversationItem;
  readonly listProps: ConversationMessageListProps;
  readonly lastOwnerBlockId: string | null;
}): ReactElement {
  const { item, listProps, lastOwnerBlockId } = props;
  const common = {
    locale: listProps.locale,
    apiBundle: listProps.apiBundle,
    agentId: listProps.agentId,
    onUnauthorized: listProps.onUnauthorized,
    onVersionMismatch: listProps.onVersionMismatch,
  };
  if (item.kind === "activity_group") return <ActivityTraceGroup {...common} blocks={item.blocks} />;
  if (item.kind === "diff_group") return <FileDiffGroup {...common} blocks={item.blocks} />;
  return (
    <ConversationBlockItem
      {...common}
      block={item.block}
      resolvedDeliveryState={listProps.snapshot.deliveryByBlockId[item.block.id]}
      isLastOwnerMessage={item.block.kind === "owner_message" && item.block.id === lastOwnerBlockId}
      onOpenSession={listProps.onOpenSession}
      onOpenTerminalFallback={listProps.onOpenTerminalFallback}
      {...(listProps.onQuote !== undefined ? { onQuote: listProps.onQuote } : {})}
    />
  );
}

function PendingBubbleList(props: {
  readonly locale: Locale;
  readonly items: readonly QueuedTrayItem[] | undefined;
  readonly lastOwnerPendingKey: string | null;
  readonly onCancelRetry?: ((messageId: OutboundMessageId) => void) | undefined;
}): ReactElement | null {
  if (props.items === undefined || props.items.length === 0) return null;
  return (
    <>
      {props.items.map((pending) => (
        <QueuedOwnerMessageView
          key={pending.key} locale={props.locale} item={pending}
          isLastOwnerMessage={pending.key === props.lastOwnerPendingKey}
          onCancelRetry={props.onCancelRetry}
        />
      ))}
    </>
  );
}

function AnchoredConversationItems(props: {
  readonly locale: Locale;
  readonly items: readonly GroupedConversationItem[];
  readonly buckets: AnchoredDecisionBuckets;
  readonly outboundBuckets: AnchoredOutboundBuckets;
  readonly listProps: ConversationMessageListProps;
}): ReactElement {
  const { locale, items, buckets, outboundBuckets, listProps } = props;
  const { lastOwnerBlockId, lastOwnerPendingKey } = outboundBuckets;
  return (
    <>
      {buckets.leading.map((record) => <ApprovalDecisionRecordRow key={record.id} locale={locale} record={record} />)}
      <PendingBubbleList locale={locale} items={outboundBuckets.leadingDelivered} lastOwnerPendingKey={lastOwnerPendingKey} onCancelRetry={listProps.onCancelRetry} />
      {items.map((item, idx) => (
        <Fragment key={item.slotId}>
          <div data-block-id={item.slotId} className="flex w-full min-w-0 flex-col">
            <GroupedItemSlot item={item} listProps={listProps} lastOwnerBlockId={lastOwnerBlockId} />
          </div>
          {buckets.afterItemByIndex.get(idx)?.map((record) => (
            <ApprovalDecisionRecordRow key={record.id} locale={locale} record={record} />
          ))}
          <PendingBubbleList locale={locale} items={outboundBuckets.afterItemDeliveredByIndex.get(idx)} lastOwnerPendingKey={lastOwnerPendingKey} onCancelRetry={listProps.onCancelRetry} />
        </Fragment>
      ))}
      {buckets.trailing.map((record) => <ApprovalDecisionRecordRow key={record.id} locale={locale} record={record} />)}
      <PendingBubbleList locale={locale} items={outboundBuckets.trailingDelivered} lastOwnerPendingKey={lastOwnerPendingKey} onCancelRetry={listProps.onCancelRetry} />
    </>
  );
}

function ConversationMessageContent(
  props: ConversationMessageListProps & {
    readonly queuedItems: readonly QueuedTrayItem[];
    readonly decisionRecords: readonly ApprovalDecisionRecord[];
  },
): ReactElement {
  const { locale, snapshot, queuedItems, decisionRecords } = props;
  const agent = props.agent ?? null;
  const viewingPrevious = props.viewingPreviousSession === true;
  const isWorking = !viewingPrevious && agent?.status === "working";
  const grouped = useMemo(
    () => groupConversationBlocks(snapshot.blocks, { absorbTrailingRunningTools: isWorking }),
    [isWorking, snapshot.blocks],
  );
  const decisionBuckets = useMemo(
    () => groupDecisionRecordsByAnchor(grouped.items, decisionRecords),
    [grouped.items, decisionRecords],
  );
  const outboundBuckets = useMemo(
    () => anchorPendingOutboundItems(grouped.items, queuedItems),
    [grouped.items, queuedItems],
  );
  if (snapshot.mode === "loading") {
    return (
      <p data-testid="conversation-loading" className="my-6 text-center text-caption text-text-muted">
        {t(locale, "conversation.loading")}
      </p>
    );
  }
  if (snapshot.mode === "empty" && queuedItems.length === 0 && decisionRecords.length === 0) {
    return <ConversationEmptyState locale={locale} unknownReason={snapshot.unknownReason} />;
  }
  return (
    <div data-testid="conversation-blocks" className="mx-auto flex w-full max-w-(--size-desktop-content-max) flex-col gap-3">
      <AnchoredConversationItems
        locale={locale} items={grouped.items} buckets={decisionBuckets}
        outboundBuckets={outboundBuckets} listProps={props}
      />
      <LiveActivityBar
        locale={locale} agent={agent} viewingPreviousSession={viewingPrevious}
        trailingRunningTool={grouped.trailingRunningTool}
        {...(props.referenceNowMs !== undefined ? { referenceNowMs: props.referenceNowMs } : {})}
      />
      <PendingBubbleList
        locale={locale} items={outboundBuckets.trailingQueued}
        lastOwnerPendingKey={outboundBuckets.lastOwnerPendingKey} onCancelRetry={props.onCancelRetry}
      />
    </div>
  );
}

function LoadOlderBar(props: {
  readonly locale: Locale;
  readonly loading: boolean;
  readonly onTrigger: () => void;
}): ReactElement {
  return (
    <div className="mx-auto flex w-full max-w-(--size-desktop-content-max) justify-center pb-1.5">
      <button
        type="button"
        data-testid="load-older-button"
        disabled={props.loading}
        onClick={props.onTrigger}
        className="cursor-pointer appearance-none rounded-md border border-solid border-border-subtle bg-bg-raised px-2 py-1 font-sans text-caption font-medium whitespace-nowrap text-text-primary hover:border-border-strong hover:bg-bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50"
      >
        {props.loading ? t(props.locale, "conversation.loading_older") : t(props.locale, "conversation.load_older")}
      </button>
    </div>
  );
}

function JumpToLatestPill(props: { readonly locale: Locale; readonly onJump: () => void }): ReactElement {
  return (
    <div className="sticky bottom-0 z-10 -mt-3 flex h-0 w-full justify-center overflow-visible">
      <button
        type="button"
        data-testid="jump-latest-button"
        onClick={props.onJump}
        className="absolute bottom-0 cursor-pointer appearance-none rounded-full border border-solid border-border-strong bg-bg-raised px-3 py-1 font-sans text-caption font-semibold whitespace-nowrap text-accent shadow-float hover:bg-bg-raised-hover"
      >
        {t(props.locale, "conversation.jump_to_latest")}
      </button>
    </div>
  );
}

export function ConversationMessageList(props: ConversationMessageListProps): ReactElement {
  const { locale, snapshot, onLoadOlder } = props;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const viewingPrevious = props.viewingPreviousSession === true;
  const isWorking = !viewingPrevious && props.agent?.status === "working";
  const decisionRecords = useMemo(() => {
    if (viewingPrevious || props.decisionRecords === undefined || props.decisionRecords.length === 0) {
      return EMPTY_DECISION_RECORDS;
    }
    return props.decisionRecords.filter((record) => record.sessionId === snapshot.sessionId);
  }, [props.decisionRecords, snapshot.sessionId, viewingPrevious]);
  const queuedItems = useMemo(
    () => (viewingPrevious ? [] : selectQueuedTrayItems(snapshot)),
    [snapshot, viewingPrevious],
  );
  const scroll = useConversationScroll({
    scrollRef,
    snapshot,
    isWorking,
    hasContent: snapshot.mode === "conversation" || queuedItems.length > 0 || decisionRecords.length > 0,
    forceScrollBottomNonce: props.forceScrollBottomNonce,
    onLoadOlder,
  });

  return (
    <div className="conversation-scroll-wrap" data-scrolled={scroll.isScrolled ? "true" : undefined}>
      <div
        ref={scrollRef}
        className="conversation-scroll"
        data-testid="conversation-scroll"
        onScroll={scroll.handleScroll}
      >
        {snapshot.hasMoreOlder ? (
          <LoadOlderBar locale={locale} loading={snapshot.loadingOlder} onTrigger={scroll.triggerLoadOlder} />
        ) : null}
        <ConversationMessageContent {...props} queuedItems={queuedItems} decisionRecords={decisionRecords} />
        {scroll.hasUnseenNew ? <JumpToLatestPill locale={locale} onJump={scroll.jumpToLatest} /> : null}
      </div>
      <ReplyQuoteButton locale={locale} scrollRef={scrollRef} onQuote={props.onQuote} />
    </div>
  );
}
