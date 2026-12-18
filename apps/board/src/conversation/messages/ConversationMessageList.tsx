import type {
  AgentId,
  AgentSummary,
  ConversationSessionId,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useMemo, useRef, type ReactElement } from "react";
import type { ApprovalDecisionRecord } from "../../questions/question-store.ts";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { ActivityTraceGroup } from "../activity/ActivityTraceGroup.tsx";
import {
  groupConversationBlocks,
  type GroupedConversationItem,
} from "../activity/activity-grouping.ts";
import { FileDiffGroup } from "../activity/FileDiffGroup.tsx";
import { LiveActivityBar } from "../activity/LiveActivityBar.tsx";
import type { ComposerQuote } from "../composer/composer-quote-format.ts";
import { selectQueuedTrayItems, type QueuedTrayItem } from "../session/conversation-queue-view.ts";
import type { ConversationStoreSnapshot } from "../session/conversation-store.ts";
import type { LoadOlderCallbacks } from "../session/use-conversation.ts";
import { ConversationBlockItem } from "./ConversationBlocks.tsx";
import { QueuedOwnerMessageView } from "./ConversationMessageBubbles.tsx";
import { ReplyQuoteButton } from "./ReplyQuoteButton.tsx";
import { useConversationScroll } from "./use-conversation-scroll.ts";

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
  readonly agent?: AgentSummary | null;
  readonly viewingPreviousSession?: boolean;
  readonly referenceNowMs?: number;
  readonly decisionRecords?: readonly ApprovalDecisionRecord[];
}

const EMPTY_DECISION_RECORDS: readonly ApprovalDecisionRecord[] = [];

function findLastOwnerBlockId(
  snapshot: ConversationStoreSnapshot,
  hasQueuedItems: boolean,
): string | null {
  if (hasQueuedItems || snapshot.trackedMessages.length > 0 || snapshot.queuedMessages.length > 0) {
    return null;
  }
  for (let i = snapshot.blocks.length - 1; i >= 0; i -= 1) {
    const block = snapshot.blocks[i];
    if (block !== undefined && block.kind === "owner_message") return block.id;
  }
  return null;
}

function ConversationEmptyState(props: { readonly locale: Locale }): ReactElement {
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
        {t(props.locale, "conversation.empty_title")}
      </h3>
      <p className="m-0 text-caption leading-body text-text-muted">
        {t(props.locale, "conversation.empty_body")}
      </p>
    </div>
  );
}

function ApprovalDecisionRecordRow(props: {
  readonly locale: Locale;
  readonly record: ApprovalDecisionRecord;
}): ReactElement {
  const { locale, record } = props;
  const isApproved = record.kind === "approved";
  const prefix = isApproved
    ? t(locale, "questions.decision_approved")
    : t(locale, "questions.decision_denied");

  return (
    <div
      className="flex max-w-full min-w-0 items-center gap-1.5 px-0.5 py-0.5 text-caption leading-body text-text-muted"
      data-testid={`approval-decision-${record.id}`}
    >
      {isApproved ? (
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="shrink-0 text-text-muted"
          aria-hidden="true"
        >
          <polyline points="20 6 9 17 4 12" />
        </svg>
      ) : (
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="shrink-0 text-text-muted"
          aria-hidden="true"
        >
          <path d="M18 6L6 18M6 6l12 12" />
        </svg>
      )}
      <span className="min-w-0 truncate text-text-muted">
        {prefix}
        <code className="font-mono text-caption text-text-muted">
          {t(locale, "questions.raw_text", { text: record.summary })}
        </code>
      </span>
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
  if (snapshot.mode === "loading") {
    return (
      <p data-testid="conversation-loading" className="my-6 text-center text-caption text-text-muted">
        {t(locale, "conversation.loading")}
      </p>
    );
  }
  if (snapshot.mode === "empty" && queuedItems.length === 0 && decisionRecords.length === 0) {
    return <ConversationEmptyState locale={locale} />;
  }
  const lastOwnerBlockId = findLastOwnerBlockId(snapshot, queuedItems.length > 0);
  return (
    <div data-testid="conversation-blocks" className="mx-auto flex w-full max-w-(--size-desktop-content-max) flex-col gap-3">
      {grouped.items.map((item) => (
        <div key={item.slotId} data-block-id={item.slotId} className="flex w-full min-w-0 flex-col">
          <GroupedItemSlot item={item} listProps={props} lastOwnerBlockId={lastOwnerBlockId} />
        </div>
      ))}
      {decisionRecords.map((record) => (
        <ApprovalDecisionRecordRow key={record.id} locale={locale} record={record} />
      ))}
      <LiveActivityBar
        locale={locale} agent={agent} viewingPreviousSession={viewingPrevious}
        trailingRunningTool={grouped.trailingRunningTool}
        {...(props.referenceNowMs !== undefined ? { referenceNowMs: props.referenceNowMs } : {})}
      />
      {queuedItems.map((item, idx) => (
        <QueuedOwnerMessageView key={item.key} locale={locale} item={item} isLastOwnerMessage={idx === queuedItems.length - 1} />
      ))}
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
  const decisionRecords = viewingPrevious
    ? EMPTY_DECISION_RECORDS
    : (props.decisionRecords ?? EMPTY_DECISION_RECORDS);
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
