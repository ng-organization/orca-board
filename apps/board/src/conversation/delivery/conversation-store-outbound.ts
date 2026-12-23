import type {
  MessageDeliveryState,
  OutboundMessageId,
  SendAgentMessageOutput,
} from "@orca-board/contract";
import {
  pruneDequeuedForNewOutbound,
  reconcileQueuedAndTrackedWithBlocks,
  syncTrackedWithQueuedMessages,
} from "../session/conversation-queue-view.ts";
import {
  collectBaselineOwnerBlockIds,
  type ConversationStoreSnapshot,
  type RecordedDeliveryEvent,
  type RetryingFailureCode,
  type RetryingOutboundMessage,
  type TrackedOutboundMessage,
} from "../session/conversation-store-state.ts";

export const INITIAL_CONVERSATION_SNAPSHOT: ConversationStoreSnapshot = {
  mode: "loading", emptyReason: null, unknownReason: null, possiblyOutdated: null, sessionId: null, isCurrentSession: true, hasPreviousSessions: false,
  conversationSeq: null, telemetry: null, blocks: [], queuedMessages: [], olderCursor: null, hasMoreOlder: false,
  fallbackReason: null, fallbackTerminalId: null, trackedMessages: [], retryingMessages: [], deliveryByBlockId: {},
  loadingOlder: false, refreshingCached: false, errorCode: null, errorDetail: null, liveAppendVersion: 0, liveContentVersion: 0, prependVersion: 0, telemetryVersion: 0,
};

export type RecordOutboundMessageInput = Omit<
  TrackedOutboundMessage,
  "matchedBlockId" | "matchedQueueId" | "baselineOwnerBlockIds"
> & { readonly baselineOwnerBlockIds?: readonly string[] };

export function toRecordOutboundInput(
  output: SendAgentMessageOutput,
  text: string,
): RecordOutboundMessageInput {
  return {
    messageId: output.messageId,
    text,
    imageCount: output.imageCount,
    sentAt: output.sentAt,
    deliveryState: output.deliveryState,
    ...(output.deliveryTracking !== undefined ? { deliveryTracking: output.deliveryTracking } : {}),
    ...(output.deliveryTrackingReason !== undefined ? { deliveryTrackingReason: output.deliveryTrackingReason } : {}),
  };
}

export function buildMergedOutboundSnapshot(params: {
  readonly snapshot: ConversationStoreSnapshot;
  readonly msg: RecordOutboundMessageInput;
  readonly retryingMessages: readonly RetryingOutboundMessage[];
  readonly recorded: RecordedDeliveryEvent | undefined;
  readonly dequeuedTracked: readonly TrackedOutboundMessage[];
  readonly reloadedBlockIds: ReadonlySet<string>;
}): {
  readonly snapshot: ConversationStoreSnapshot | null;
  readonly dequeuedTracked: readonly TrackedOutboundMessage[];
} {
  const { snapshot, msg, retryingMessages, recorded, reloadedBlockIds } = params;
  if (snapshot.trackedMessages.some((m) => m.messageId === msg.messageId)) {
    const next = retryingMessages !== snapshot.retryingMessages
      ? { ...snapshot, retryingMessages, liveContentVersion: snapshot.liveContentVersion + 1 }
      : null;
    return { snapshot: next, dequeuedTracked: params.dequeuedTracked };
  }
  const effectiveState: MessageDeliveryState = recorded?.deliveryState ?? msg.deliveryState;
  const effectiveMatchedId = recorded?.matchedBlockId ?? null;
  const baselineOwnerBlockIds =
    msg.baselineOwnerBlockIds ?? collectBaselineOwnerBlockIds(snapshot.blocks, msg.messageId, msg.sentAt, effectiveMatchedId);
  const candidate: TrackedOutboundMessage = {
    messageId: msg.messageId, text: msg.text, imageCount: msg.imageCount,
    sentAt: msg.sentAt, deliveryState: effectiveState,
    ...(msg.deliveryTracking !== undefined ? { deliveryTracking: msg.deliveryTracking } : {}),
    ...(msg.deliveryTrackingReason !== undefined ? { deliveryTrackingReason: msg.deliveryTrackingReason } : {}),
    matchedBlockId: effectiveMatchedId, matchedQueueId: null, baselineOwnerBlockIds,
  };
  const pruned = pruneDequeuedForNewOutbound(params.dequeuedTracked, candidate);
  const synced = syncTrackedWithQueuedMessages([...snapshot.trackedMessages, candidate], pruned, snapshot.queuedMessages);
  const rec = reconcileQueuedAndTrackedWithBlocks({
    tracked: synced.tracked, dequeuedTracked: synced.dequeuedTracked,
    blocks: snapshot.blocks, deliveryByBlockId: snapshot.deliveryByBlockId,
    queuedMessages: snapshot.queuedMessages, fallbackEligibleBlockIds: reloadedBlockIds,
  });
  return {
    dequeuedTracked: rec.dequeuedTracked,
    snapshot: {
      ...snapshot, trackedMessages: rec.tracked, retryingMessages,
      deliveryByBlockId: rec.deliveryByBlockId, liveContentVersion: snapshot.liveContentVersion + 1,
    },
  };
}

export function appendRetryingMessage(
  snapshot: ConversationStoreSnapshot,
  msg: RetryingOutboundMessage,
): ConversationStoreSnapshot | null {
  if (snapshot.retryingMessages.some((item) => item.messageId === msg.messageId)) return null;
  return {
    ...snapshot,
    retryingMessages: [...snapshot.retryingMessages, msg],
    liveContentVersion: snapshot.liveContentVersion + 1,
  };
}

export function removeRetryingMessage(
  snapshot: ConversationStoreSnapshot,
  messageId: OutboundMessageId,
): ConversationStoreSnapshot | null {
  const next = snapshot.retryingMessages.filter((item) => item.messageId !== messageId);
  if (next.length === snapshot.retryingMessages.length) return null;
  return { ...snapshot, retryingMessages: next, liveContentVersion: snapshot.liveContentVersion + 1 };
}

export function markRetryingMessageFailed(
  snapshot: ConversationStoreSnapshot,
  messageId: OutboundMessageId,
  failureCode: RetryingFailureCode,
): ConversationStoreSnapshot | null {
  if (!snapshot.retryingMessages.some((item) => item.messageId === messageId)) return null;
  const next = snapshot.retryingMessages.map((item) =>
    item.messageId === messageId ? { ...item, status: "failed" as const, failureCode } : item,
  );
  return { ...snapshot, retryingMessages: next, liveContentVersion: snapshot.liveContentVersion + 1 };
}

export function markAllRetryingMessagesFailed(
  snapshot: ConversationStoreSnapshot,
  failureCode: RetryingFailureCode,
): ConversationStoreSnapshot | null {
  if (!snapshot.retryingMessages.some((item) => item.status !== "failed")) return null;
  const next = snapshot.retryingMessages.map((item) =>
    item.status === "failed" ? item : { ...item, status: "failed" as const, failureCode },
  );
  return { ...snapshot, retryingMessages: next, liveContentVersion: snapshot.liveContentVersion + 1 };
}
