import {
  shouldApplyConversationEvent,
  type ConversationEvent,
  type GetConversationOutput,
} from "@orca-board/contract";
import type { BoardApiErrorCode } from "../../shared/api-client.ts";
import {
  applyDeliveryUpdatedEvent,
  collectBaselineOwnerBlockIds,
  mergeAppendedBlocks,
  mergePrependedBlocks,
  reconcileTrackedWithBlocks,
  type ConversationStoreSnapshot,
  type ConversationViewMode,
  type RecordedDeliveryEvent,
  type TrackedOutboundMessage,
} from "./conversation-store-state.ts";
import { ObservableState } from "../../shared/observable-store.ts";

export type {
  ConversationStoreSnapshot,
  ConversationViewMode,
  TrackedOutboundMessage,
};

export type ConversationEventApplyStatus =
  | "applied"
  | "ignored"
  | "reload_required";

type RecordOutboundMessageInput = Omit<
  TrackedOutboundMessage,
  "matchedBlockId" | "baselineOwnerBlockIds"
> & {
  readonly baselineOwnerBlockIds?: readonly string[];
};

export interface ConversationStore {
  getSnapshot(): ConversationStoreSnapshot;
  subscribe(listener: () => void): () => void;
  applyInitialPage(page: GetConversationOutput): void;
  applyResyncedPage(page: GetConversationOutput): void;
  prependOlderPage(page: GetConversationOutput): void;
  applyEvent(event: ConversationEvent): ConversationEventApplyStatus;
  recordOutboundMessage(msg: RecordOutboundMessageInput): void;
  setLoadingOlder(loading: boolean): void;
  setError(code: BoardApiErrorCode | null): void;
  reset(): void;
}

const INITIAL_SNAPSHOT: ConversationStoreSnapshot = {
  mode: "loading",
  sessionId: null,
  isCurrentSession: true,
  hasPreviousSessions: false,
  conversationSeq: null,
  blocks: [],
  olderCursor: null,
  hasMoreOlder: false,
  fallbackReason: null,
  fallbackTerminalId: null,
  trackedMessages: [],
  deliveryByBlockId: {},
  loadingOlder: false,
  errorCode: null,
  liveAppendVersion: 0,
  prependVersion: 0,
};

type LiveConversationEvent = Exclude<
  ConversationEvent,
  { readonly kind: "conversation_reset" }
>;

class ConversationStoreImpl
  extends ObservableState<ConversationStoreSnapshot>
  implements ConversationStore
{
  private readonly deliveryByMessageId = new Map<string, RecordedDeliveryEvent>();
  private readonly reloadedBlockIds = new Set<string>();

  constructor() {
    super(INITIAL_SNAPSHOT);
  }

  applyInitialPage(page: GetConversationOutput): void {
    const keepTracked = page.isCurrentSession ? this.snapshot.trackedMessages : [];
    const baseDelivery = page.isCurrentSession ? this.snapshot.deliveryByBlockId : {};
    const baseVersions = {
      liveAppendVersion: this.snapshot.liveAppendVersion,
      prependVersion: this.snapshot.prependVersion,
    };
    if (page.mode === "empty") {
      this.setSnapshot({
        ...INITIAL_SNAPSHOT, ...baseVersions, mode: "empty", isCurrentSession: true,
        hasPreviousSessions: page.hasPreviousSessions, conversationSeq: page.conversationSeq,
        trackedMessages: keepTracked, deliveryByBlockId: baseDelivery,
      });
      return;
    }
    if (page.mode === "terminal_fallback") {
      this.setSnapshot({
        ...INITIAL_SNAPSHOT, ...baseVersions, mode: "terminal_fallback",
        sessionId: page.sessionId, isCurrentSession: page.isCurrentSession,
        hasPreviousSessions: page.hasPreviousSessions, conversationSeq: page.conversationSeq,
        fallbackReason: page.fallbackReason, fallbackTerminalId: page.terminalId,
        trackedMessages: keepTracked, deliveryByBlockId: baseDelivery,
      });
      return;
    }
    for (const block of page.blocks) this.reloadedBlockIds.add(block.id);
    const rec = reconcileTrackedWithBlocks(keepTracked, page.blocks, baseDelivery, this.reloadedBlockIds);
    this.setSnapshot({
      ...INITIAL_SNAPSHOT, ...baseVersions, mode: "conversation",
      sessionId: page.sessionId, isCurrentSession: page.isCurrentSession,
      hasPreviousSessions: page.hasPreviousSessions, conversationSeq: page.conversationSeq,
      blocks: page.blocks, olderCursor: page.olderCursor, hasMoreOlder: page.hasMoreOlder,
      trackedMessages: rec.tracked, deliveryByBlockId: rec.deliveryByBlockId,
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
    const addedNewBlock = page.blocks.some((b) => !existingIds.has(b.id));
    for (const block of page.blocks) this.reloadedBlockIds.add(block.id);
    const mergedBlocks = mergeAppendedBlocks(cur.blocks, page.blocks);
    const rec = reconcileTrackedWithBlocks(cur.trackedMessages, mergedBlocks, cur.deliveryByBlockId, this.reloadedBlockIds);
    this.setSnapshot({
      ...cur, hasPreviousSessions: page.hasPreviousSessions, conversationSeq: page.conversationSeq,
      blocks: mergedBlocks, trackedMessages: rec.tracked, deliveryByBlockId: rec.deliveryByBlockId,
      liveAppendVersion: addedNewBlock ? cur.liveAppendVersion + 1 : cur.liveAppendVersion,
      errorCode: null,
    });
  }

  prependOlderPage(page: GetConversationOutput): void {
    if (page.mode !== "conversation") {
      this.setSnapshot({ ...this.snapshot, loadingOlder: false });
      return;
    }
    for (const block of page.blocks) this.reloadedBlockIds.add(block.id);
    this.setSnapshot({
      ...this.snapshot,
      blocks: mergePrependedBlocks(page.blocks, this.snapshot.blocks),
      olderCursor: page.olderCursor,
      hasMoreOlder: page.hasMoreOlder,
      loadingOlder: false,
      prependVersion: this.snapshot.prependVersion + 1,
      errorCode: null,
    });
  }

  private computeLiveUpdate(
    event: LiveConversationEvent,
    nextSeq: number | null,
  ): ConversationStoreSnapshot {
    switch (event.kind) {
      case "conversation_blocks_appended": {
        const nextBlocks = mergeAppendedBlocks(this.snapshot.blocks, event.blocks);
        const rec = reconcileTrackedWithBlocks(this.snapshot.trackedMessages, nextBlocks, this.snapshot.deliveryByBlockId);
        return {
          ...this.snapshot, mode: "conversation", sessionId: event.sessionId,
          conversationSeq: nextSeq, blocks: nextBlocks, trackedMessages: rec.tracked,
          deliveryByBlockId: rec.deliveryByBlockId,
          liveAppendVersion: this.snapshot.liveAppendVersion + 1, errorCode: null,
        };
      }
      case "conversation_block_updated":
        return {
          ...this.snapshot, mode: "conversation", sessionId: event.sessionId,
          conversationSeq: nextSeq, blocks: mergeAppendedBlocks(this.snapshot.blocks, [event.block]),
          errorCode: null,
        };
      case "conversation_delivery_updated":
        this.deliveryByMessageId.set(event.messageId, {
          deliveryState: event.deliveryState, matchedBlockId: event.matchedBlockId,
        });
        return applyDeliveryUpdatedEvent(this.snapshot, event, nextSeq);
      case "conversation_queue_updated":
        return {
          ...this.snapshot,
          conversationSeq: nextSeq,
          errorCode: null,
        };
      case "conversation_session_switched":
        return {
          ...this.snapshot, mode: "conversation", sessionId: event.sessionId,
          isCurrentSession: true, hasPreviousSessions: true, conversationSeq: nextSeq,
          blocks: mergeAppendedBlocks(this.snapshot.blocks, [event.divider]),
          liveAppendVersion: this.snapshot.liveAppendVersion + 1, errorCode: null,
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

  recordOutboundMessage(msg: RecordOutboundMessageInput): void {
    if (this.snapshot.trackedMessages.some((m) => m.messageId === msg.messageId)) return;
    const recorded = this.deliveryByMessageId.get(msg.messageId);
    const effectiveState = recorded?.deliveryState ?? msg.deliveryState;
    const effectiveMatchedId = recorded?.matchedBlockId ?? null;
    const baselineOwnerBlockIds =
      msg.baselineOwnerBlockIds ??
      collectBaselineOwnerBlockIds(this.snapshot.blocks, msg.messageId, msg.sentAt, effectiveMatchedId);
    const candidate: TrackedOutboundMessage = {
      messageId: msg.messageId, text: msg.text, imageCount: msg.imageCount,
      sentAt: msg.sentAt, deliveryState: effectiveState,
      matchedBlockId: effectiveMatchedId, baselineOwnerBlockIds,
    };
    const rec = reconcileTrackedWithBlocks(
      [...this.snapshot.trackedMessages, candidate],
      this.snapshot.blocks,
      this.snapshot.deliveryByBlockId,
      this.reloadedBlockIds,
    );
    const addedPending = rec.tracked.length > this.snapshot.trackedMessages.length;
    this.setSnapshot({
      ...this.snapshot, trackedMessages: rec.tracked, deliveryByBlockId: rec.deliveryByBlockId,
      liveAppendVersion: addedPending ? this.snapshot.liveAppendVersion + 1 : this.snapshot.liveAppendVersion,
    });
  }

  setLoadingOlder(loading: boolean): void {
    if (this.snapshot.loadingOlder === loading) return;
    this.setSnapshot({ ...this.snapshot, loadingOlder: loading });
  }

  setError(code: BoardApiErrorCode | null): void {
    if (this.snapshot.errorCode === code) return;
    this.setSnapshot({ ...this.snapshot, errorCode: code });
  }

  reset(): void {
    this.deliveryByMessageId.clear();
    this.reloadedBlockIds.clear();
    this.setSnapshot(INITIAL_SNAPSHOT);
  }
}

export function createConversationStore(): ConversationStore {
  return new ConversationStoreImpl();
}
