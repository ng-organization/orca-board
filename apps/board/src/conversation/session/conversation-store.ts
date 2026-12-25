import { shouldApplyConversationEvent, type ConversationBlock, type ConversationEvent, type GetConversationOutput, type MessageDeliveryState, type OutboundMessageId, type QueuedConversationMessage, type SendAgentMessageOutput } from "@orca-board/contract";
import type { BoardApiErrorCode, InternalErrorDetail } from "../../shared/api/api-client.ts";
import { ObservableState } from "../../shared/store/observable-store.ts";
import { dropQueueBoundTracked, listUnlandedMessages, pruneStaleDequeuedAfterAppend, reconcileQueuedAndTrackedWithBlocks, syncTrackedWithQueuedMessages } from "./conversation-queue-view.ts";
import { INITIAL_CONVERSATION_SNAPSHOT, appendRetryingMessage, buildMergedOutboundSnapshot, markAllRetryingMessagesFailed, markRetryingMessageFailed, removeRetryingMessage, toRecordOutboundInput, type RecordOutboundMessageInput } from "../delivery/conversation-store-outbound.ts";
import { applyDeliveryUpdatedEvent, computePageApplyVersions, mergeAppendedBlocks, mergePrependedBlocks, mergeResyncedBlocks, resetTelemetryForNewSession, updateTrackedListForDelivery, type ConversationStoreSnapshot, type ConversationViewMode, type RecordedDeliveryEvent, type RetryingFailureCode, type RetryingOutboundMessage, type TrackedOutboundMessage, type UnlandedMessage } from "./conversation-store-state.ts";

export type { ConversationStoreSnapshot, ConversationViewMode, TrackedOutboundMessage };
export type ConversationEventApplyStatus = "applied" | "ignored" | "reload_required";

export interface ConversationStore {
  getSnapshot(): ConversationStoreSnapshot;
  listUnlanded(): readonly UnlandedMessage[];
  subscribe(listener: () => void): () => void;
  applyCachedPage(page: GetConversationOutput): void;
  applyInitialPage(page: GetConversationOutput): void;
  applyResyncedPage(page: GetConversationOutput): void;
  prependOlderPage(page: GetConversationOutput): void;
  applyEvent(event: ConversationEvent): ConversationEventApplyStatus;
  recordOutboundMessage(msg: RecordOutboundMessageInput): void;
  addRetryingOutboundMessage(msg: RetryingOutboundMessage): void;
  removeRetryingOutboundMessage(messageId: OutboundMessageId): void;
  markRetryingOutboundMessageFailed(messageId: OutboundMessageId, failureCode: RetryingFailureCode): void;
  markAllRetryingOutboundMessagesFailed(failureCode: RetryingFailureCode): void;
  resolveRetryingOutboundMessage(clientMessageId: OutboundMessageId, output: SendAgentMessageOutput, text: string): void;
  setLoadingOlder(loading: boolean): void;
  setError(code: BoardApiErrorCode | null, detail?: InternalErrorDetail | null): void;
  reset(): void;
}

const INITIAL_SNAPSHOT = INITIAL_CONVERSATION_SNAPSHOT;

type LiveConversationEvent = Exclude<ConversationEvent, { readonly kind: "conversation_reset" }>;

class ConversationStoreImpl
  extends ObservableState<ConversationStoreSnapshot>
  implements ConversationStore
{
  private readonly deliveryByMessageId = new Map<string, RecordedDeliveryEvent>();
  private readonly reloadedBlockIds = new Set<string>();
  private dequeuedTracked: readonly TrackedOutboundMessage[] = [];

  constructor() {
    super(INITIAL_SNAPSHOT);
  }

  listUnlanded(): readonly UnlandedMessage[] {
    return listUnlandedMessages(this.snapshot, this.dequeuedTracked);
  }

  private reconcileWithDequeued(
    tracked: readonly TrackedOutboundMessage[],
    blocks: readonly ConversationBlock[],
    deliveryByBlockId: Readonly<Record<string, MessageDeliveryState>>,
    queuedMessages: readonly QueuedConversationMessage[],
    fallbackEligibleBlockIds?: ReadonlySet<string>,
  ): { readonly tracked: readonly TrackedOutboundMessage[]; readonly deliveryByBlockId: Readonly<Record<string, MessageDeliveryState>> } {
    const res = reconcileQueuedAndTrackedWithBlocks({
      tracked, dequeuedTracked: this.dequeuedTracked, blocks, deliveryByBlockId, queuedMessages,
      ...(fallbackEligibleBlockIds !== undefined ? { fallbackEligibleBlockIds } : {}),
    });
    this.dequeuedTracked = res.dequeuedTracked;
    return { tracked: res.tracked, deliveryByBlockId: res.deliveryByBlockId };
  }

  private prepareInitialPageState(page: GetConversationOutput): {
    readonly keepTracked: readonly TrackedOutboundMessage[];
    readonly baseDelivery: Readonly<Record<string, MessageDeliveryState>>;
  } {
    const sessionChanged =
      !page.isCurrentSession ||
      (this.snapshot.sessionId !== null && page.sessionId !== this.snapshot.sessionId);
    if (sessionChanged || page.mode !== "conversation") this.dequeuedTracked = [];
    if (sessionChanged) this.reloadedBlockIds.clear();
    if (!page.isCurrentSession) return { keepTracked: [], baseDelivery: {} };
    const keepTracked =
      sessionChanged || page.mode === "empty"
        ? dropQueueBoundTracked(this.snapshot.trackedMessages)
        : this.snapshot.trackedMessages;
    return { keepTracked, baseDelivery: sessionChanged ? {} : this.snapshot.deliveryByBlockId };
  }

  private resolvePageEligibleBlocks(
    pageBlocks: readonly ConversationBlock[],
    prevBlockIds: ReadonlySet<string>,
    refreshingCached: boolean,
    wasColdInitialLoad: boolean,
  ): ReadonlySet<string> {
    if (refreshingCached) return this.reloadedBlockIds;
    if (wasColdInitialLoad) return new Set(pageBlocks.map((b) => b.id));
    for (const block of pageBlocks) {
      if (!prevBlockIds.has(block.id)) this.reloadedBlockIds.add(block.id);
    }
    return this.reloadedBlockIds;
  }

  applyCachedPage(page: GetConversationOutput): void {
    this.applyPageSnapshot(page, true);
  }

  applyInitialPage(page: GetConversationOutput): void {
    this.applyPageSnapshot(page, false);
  }

  private applyPageSnapshot(page: GetConversationOutput, refreshingCached: boolean): void {
    const wasColdInitialLoad =
      !refreshingCached && this.snapshot.mode === "loading" && !this.snapshot.refreshingCached;
    const prevBlockIds = new Set(this.snapshot.blocks.map((b) => b.id));
    const { keepTracked, baseDelivery } = this.prepareInitialPageState(page);
    const telemetry = page.telemetry ?? null;
    const baseVersions = computePageApplyVersions(this.snapshot, page, refreshingCached);
    const keepRetrying = this.snapshot.retryingMessages;
    if (page.mode === "empty") {
      this.setSnapshot({
        ...INITIAL_SNAPSHOT, ...baseVersions, mode: "empty", emptyReason: page.emptyReason ?? null, unknownReason: page.unknownReason ?? null, isCurrentSession: true,
        hasPreviousSessions: page.hasPreviousSessions, conversationSeq: page.conversationSeq, telemetry,
        trackedMessages: keepTracked, retryingMessages: keepRetrying, deliveryByBlockId: baseDelivery, refreshingCached,
      });
      return;
    }
    if (page.mode === "terminal_fallback") {
      this.setSnapshot({
        ...INITIAL_SNAPSHOT, ...baseVersions, mode: "terminal_fallback",
        sessionId: page.sessionId, isCurrentSession: page.isCurrentSession,
        hasPreviousSessions: page.hasPreviousSessions, conversationSeq: page.conversationSeq, telemetry,
        fallbackReason: page.fallbackReason, fallbackTerminalId: page.terminalId,
        trackedMessages: keepTracked, retryingMessages: keepRetrying, deliveryByBlockId: baseDelivery, refreshingCached,
      });
      return;
    }
    const eligibleIds = this.resolvePageEligibleBlocks(page.blocks, prevBlockIds, refreshingCached, wasColdInitialLoad);
    const nextQueued = page.isCurrentSession ? (page.queuedMessages ?? []) : [];
    const synced = syncTrackedWithQueuedMessages(keepTracked, this.dequeuedTracked, nextQueued);
    this.dequeuedTracked = synced.dequeuedTracked;
    const rec = this.reconcileWithDequeued(synced.tracked, page.blocks, baseDelivery, nextQueued, eligibleIds);
    this.dequeuedTracked = [];
    this.setSnapshot({
      ...INITIAL_SNAPSHOT, ...baseVersions, mode: "conversation",
      sessionId: page.sessionId, isCurrentSession: page.isCurrentSession, possiblyOutdated: page.possiblyOutdated ?? null,
      hasPreviousSessions: page.hasPreviousSessions, conversationSeq: page.conversationSeq, telemetry,
      blocks: page.blocks, queuedMessages: nextQueued, olderCursor: page.olderCursor, hasMoreOlder: page.hasMoreOlder,
      trackedMessages: rec.tracked, retryingMessages: keepRetrying, deliveryByBlockId: rec.deliveryByBlockId, refreshingCached,
    });
  }

  applyResyncedPage(page: GetConversationOutput): void {
    const cur = this.snapshot;
    if (page.mode !== "conversation" || cur.mode !== "conversation" || cur.sessionId !== page.sessionId || !page.isCurrentSession) {
      this.applyInitialPage(page);
      return;
    }
    const firstIncoming = page.blocks[0];
    if (firstIncoming !== undefined && !cur.blocks.some((b) => b.id === firstIncoming.id)) {
      this.applyInitialPage(page);
      return;
    }
    const existingIds = new Set(cur.blocks.map((b) => b.id));
    for (const block of page.blocks) {
      if (!existingIds.has(block.id)) this.reloadedBlockIds.add(block.id);
    }
    const nextQueued = page.queuedMessages ?? [];
    const synced = syncTrackedWithQueuedMessages(cur.trackedMessages, this.dequeuedTracked, nextQueued);
    this.dequeuedTracked = synced.dequeuedTracked;
    const mergedBlocks = mergeResyncedBlocks(cur.blocks, page.blocks);
    const addedNewBlock = mergedBlocks.some((b) => !existingIds.has(b.id));
    const rec = this.reconcileWithDequeued(synced.tracked, mergedBlocks, cur.deliveryByBlockId, nextQueued, this.reloadedBlockIds);
    this.dequeuedTracked = [];
    this.setSnapshot({
      ...cur, possiblyOutdated: page.possiblyOutdated ?? null, hasPreviousSessions: page.hasPreviousSessions, conversationSeq: page.conversationSeq,
      telemetry: page.telemetry !== undefined ? page.telemetry : cur.telemetry,
      blocks: mergedBlocks, queuedMessages: nextQueued, trackedMessages: rec.tracked, deliveryByBlockId: rec.deliveryByBlockId,
      liveAppendVersion: addedNewBlock ? cur.liveAppendVersion + 1 : cur.liveAppendVersion,
      liveContentVersion: cur.liveContentVersion + 1, refreshingCached: false, errorCode: null, errorDetail: null,
    });
  }

  prependOlderPage(page: GetConversationOutput): void {
    if (page.mode !== "conversation") {
      this.setSnapshot({ ...this.snapshot, loadingOlder: false });
      return;
    }
    this.setSnapshot({
      ...this.snapshot, blocks: mergePrependedBlocks(page.blocks, this.snapshot.blocks),
      olderCursor: page.olderCursor, hasMoreOlder: page.hasMoreOlder, loadingOlder: false,
      prependVersion: this.snapshot.prependVersion + 1, errorCode: null, errorDetail: null,
    });
  }

  private applyLiveBlocksAppended(
    event: Extract<LiveConversationEvent, { readonly kind: "conversation_blocks_appended" }>,
    nextSeq: number | null,
  ): ConversationStoreSnapshot {
    const existingIds = new Set(this.snapshot.blocks.map((b) => b.id));
    const newlyAppended = event.blocks.filter((b) => !existingIds.has(b.id));
    for (const block of newlyAppended) this.reloadedBlockIds.add(block.id);
    const appendedIds = new Set(newlyAppended.map((b) => b.id));
    const nextBlocks = mergeAppendedBlocks(this.snapshot.blocks, event.blocks);
    const beforeCount = this.dequeuedTracked.length;
    const rec = this.reconcileWithDequeued(
      this.snapshot.trackedMessages, nextBlocks, this.snapshot.deliveryByBlockId,
      this.snapshot.queuedMessages, appendedIds,
    );
    this.dequeuedTracked = pruneStaleDequeuedAfterAppend({ beforeCount, afterDequeued: this.dequeuedTracked, appendedBlocks: newlyAppended });
    return {
      ...this.snapshot, mode: "conversation", emptyReason: null, unknownReason: null, sessionId: event.sessionId,
      conversationSeq: nextSeq, blocks: nextBlocks, trackedMessages: rec.tracked,
      deliveryByBlockId: rec.deliveryByBlockId,
      liveAppendVersion: this.snapshot.liveAppendVersion + 1,
      liveContentVersion: this.snapshot.liveContentVersion + 1, errorCode: null, errorDetail: null,
    };
  }

  private computeLiveUpdate(event: LiveConversationEvent, nextSeq: number | null): ConversationStoreSnapshot {
    switch (event.kind) {
      case "conversation_blocks_appended":
        return this.applyLiveBlocksAppended(event, nextSeq);
      case "conversation_block_updated":
        return {
          ...this.snapshot, mode: "conversation", emptyReason: null, unknownReason: null, sessionId: event.sessionId,
          conversationSeq: nextSeq, blocks: mergeAppendedBlocks(this.snapshot.blocks, [event.block]),
          liveContentVersion: this.snapshot.liveContentVersion + 1, errorCode: null, errorDetail: null,
        };
      case "conversation_delivery_updated": {
        this.deliveryByMessageId.set(event.messageId, { deliveryState: event.deliveryState, matchedBlockId: event.matchedBlockId });
        const blockPresent = event.matchedBlockId !== null && this.snapshot.blocks.some((b) => b.id === event.matchedBlockId);
        this.dequeuedTracked = updateTrackedListForDelivery(this.dequeuedTracked, event, blockPresent);
        return applyDeliveryUpdatedEvent(this.snapshot, event, nextSeq);
      }
      case "conversation_queue_updated": {
        const synced = syncTrackedWithQueuedMessages(this.snapshot.trackedMessages, this.dequeuedTracked, event.queuedMessages);
        this.dequeuedTracked = synced.dequeuedTracked;
        return {
          ...this.snapshot, sessionId: this.snapshot.sessionId ?? event.sessionId,
          conversationSeq: nextSeq, queuedMessages: event.queuedMessages,
          trackedMessages: synced.tracked, liveContentVersion: this.snapshot.liveContentVersion + 1, errorCode: null, errorDetail: null,
        };
      }
      case "conversation_session_switched":
        this.dequeuedTracked = [];
        return {
          ...this.snapshot, mode: "conversation", emptyReason: null, unknownReason: null, sessionId: event.sessionId,
          isCurrentSession: true, possiblyOutdated: null, hasPreviousSessions: true, conversationSeq: nextSeq,
          telemetry: resetTelemetryForNewSession(this.snapshot.telemetry),
          blocks: mergeAppendedBlocks(this.snapshot.blocks, [event.divider]),
          queuedMessages: [], trackedMessages: dropQueueBoundTracked(this.snapshot.trackedMessages),
          liveAppendVersion: this.snapshot.liveAppendVersion + 1,
          liveContentVersion: this.snapshot.liveContentVersion + 1, errorCode: null, errorDetail: null,
        };
      case "conversation_telemetry_updated":
        return {
          ...this.snapshot,
          conversationSeq: nextSeq,
          telemetry: event.telemetry,
          telemetryVersion: this.snapshot.telemetryVersion + 1, errorCode: null, errorDetail: null,
        };
    }
  }

  applyEvent(event: ConversationEvent): ConversationEventApplyStatus {
    const decision = shouldApplyConversationEvent(event, this.snapshot.conversationSeq);
    if (decision.reload) {
      if (decision.apply) this.setSnapshot({ ...this.snapshot, conversationSeq: decision.nextSeq });
      return "reload_required";
    }
    if (!decision.apply || event.kind === "conversation_reset") return "ignored";
    this.setSnapshot(this.computeLiveUpdate(event, decision.nextSeq));
    return "applied";
  }

  private mergeOutboundMessage(
    msg: RecordOutboundMessageInput,
    retryingMessages: readonly RetryingOutboundMessage[],
  ): void {
    const res = buildMergedOutboundSnapshot({
      snapshot: this.snapshot, msg, retryingMessages,
      recorded: this.deliveryByMessageId.get(msg.messageId),
      dequeuedTracked: this.dequeuedTracked, reloadedBlockIds: this.reloadedBlockIds,
    });
    this.dequeuedTracked = res.dequeuedTracked;
    if (res.snapshot !== null) this.setSnapshot(res.snapshot);
  }

  recordOutboundMessage(msg: RecordOutboundMessageInput): void {
    this.mergeOutboundMessage(msg, this.snapshot.retryingMessages);
  }

  addRetryingOutboundMessage(msg: RetryingOutboundMessage): void { const n = appendRetryingMessage(this.snapshot, msg); if (n !== null) this.setSnapshot(n); }
  removeRetryingOutboundMessage(messageId: OutboundMessageId): void { const n = removeRetryingMessage(this.snapshot, messageId); if (n !== null) this.setSnapshot(n); }
  markRetryingOutboundMessageFailed(messageId: OutboundMessageId, code: RetryingFailureCode): void { const n = markRetryingMessageFailed(this.snapshot, messageId, code); if (n !== null) this.setSnapshot(n); }
  markAllRetryingOutboundMessagesFailed(code: RetryingFailureCode): void { const n = markAllRetryingMessagesFailed(this.snapshot, code); if (n !== null) this.setSnapshot(n); }

  resolveRetryingOutboundMessage(clientMessageId: OutboundMessageId, output: SendAgentMessageOutput, text: string): void {
    const nextRetrying = this.snapshot.retryingMessages.filter((item) => item.messageId !== clientMessageId);
    this.mergeOutboundMessage(toRecordOutboundInput(output, text), nextRetrying);
  }

  setLoadingOlder(loading: boolean): void {
    if (this.snapshot.loadingOlder === loading) return;
    this.setSnapshot({ ...this.snapshot, loadingOlder: loading });
  }

  setError(code: BoardApiErrorCode | null, detail: InternalErrorDetail | null = null): void {
    const nextDetail = code === "INTERNAL_ERROR" ? detail : null;
    const nextRefreshing = code !== null ? false : this.snapshot.refreshingCached;
    if (
      this.snapshot.errorCode === code &&
      this.snapshot.errorDetail === nextDetail &&
      this.snapshot.refreshingCached === nextRefreshing
    ) return;
    this.setSnapshot({ ...this.snapshot, errorCode: code, errorDetail: nextDetail, refreshingCached: nextRefreshing });
  }

  reset(): void {
    this.deliveryByMessageId.clear();
    this.reloadedBlockIds.clear();
    this.dequeuedTracked = [];
    this.setSnapshot(INITIAL_SNAPSHOT);
  }
}

export function createConversationStore(): ConversationStore {
  return new ConversationStoreImpl();
}
