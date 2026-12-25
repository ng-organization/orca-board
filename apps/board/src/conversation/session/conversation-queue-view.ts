import { stripEdgeImagePlaceholders, stripTrailingPathLines, type ConversationBlock, type MessageDeliveryState, type MessageDeliveryTracking, type MessageDeliveryUnverifiedReason, type OutboundMessageId, type QueuedConversationMessage } from "@orca-board/contract";
import { normalizeCompareText, reconcileTrackedWithBlocks, type ConversationStoreSnapshot, type RetryingFailureCode, type RetryingOutboundMessage, type TrackedOutboundMessage, type UnlandedMessage } from "./conversation-store-state.ts";

const MAX_DEQUEUED_TRACKED = 32;

export interface QueuedTrayItem {
  readonly key: string; readonly testId: string; readonly badgeTestId: string;
  readonly text: string; readonly imageCount: number; readonly deliveryState: MessageDeliveryState;
  readonly sentAt?: string | undefined;
  readonly deliveryTracking?: MessageDeliveryTracking | undefined;
  readonly deliveryTrackingReason?: MessageDeliveryUnverifiedReason | undefined;
  readonly retrying?: boolean | undefined; readonly retryMessageId?: OutboundMessageId | undefined;
  readonly failed?: boolean | undefined; readonly failureCode?: RetryingFailureCode | undefined;
}

interface QueueTrackedPairing {
  readonly queueToTrackedIndex: ReadonlyMap<number, number>;
  readonly trackedToQueueIndex: ReadonlyMap<number, number>;
}

function matchesQueuedItemContent(
  tracked: TrackedOutboundMessage,
  queued: QueuedConversationMessage,
): boolean {
  const trackedText = normalizeCompareText(tracked.text);
  const queuedText = normalizeCompareText(queued.text);
  const stripped = stripEdgeImagePlaceholders(queued.text);
  if (trackedText.length === 0) {
    return (
      tracked.imageCount > 0 &&
      ((stripped.removedCount === tracked.imageCount && stripped.text.length === 0) ||
        stripTrailingPathLines(queued.text, tracked.imageCount) === "")
    );
  }
  if (tracked.imageCount === 0) return queuedText === trackedText;
  return (
    queuedText === trackedText ||
    (stripped.removedCount === tracked.imageCount && stripped.text === trackedText) ||
    stripTrailingPathLines(queued.text, tracked.imageCount) === trackedText
  );
}

function pairByPredicate(
  queuedMessages: readonly QueuedConversationMessage[],
  tracked: readonly TrackedOutboundMessage[],
  qToT: Map<number, number>,
  tToQ: Map<number, number>,
  matches: (q: QueuedConversationMessage, t: TrackedOutboundMessage) => boolean,
): void {
  for (let qIdx = 0; qIdx < queuedMessages.length; qIdx += 1) {
    const q = queuedMessages[qIdx];
    if (q === undefined || qToT.has(qIdx)) continue;
    for (let tIdx = 0; tIdx < tracked.length; tIdx += 1) {
      const t = tracked[tIdx];
      if (t !== undefined && !tToQ.has(tIdx) && matches(q, t)) {
        qToT.set(qIdx, tIdx);
        tToQ.set(tIdx, qIdx);
        break;
      }
    }
  }
}

function pairTrackedWithQueuedMessages(
  tracked: readonly TrackedOutboundMessage[],
  queuedMessages: readonly QueuedConversationMessage[],
): QueueTrackedPairing {
  const qToT = new Map<number, number>();
  const tToQ = new Map<number, number>();
  if (tracked.length === 0 || queuedMessages.length === 0) {
    return { queueToTrackedIndex: qToT, trackedToQueueIndex: tToQ };
  }
  pairByPredicate(queuedMessages, tracked, qToT, tToQ, (q, t) => t.matchedQueueId === q.id);
  pairByPredicate(
    queuedMessages, tracked, qToT, tToQ,
    (q, t) => q.outboundMessageId !== undefined && t.messageId === q.outboundMessageId,
  );
  pairByPredicate(
    queuedMessages, tracked, qToT, tToQ,
    (q, t) =>
      q.outboundMessageId === undefined &&
      t.matchedQueueId === null &&
      matchesQueuedItemContent(t, q),
  );
  return { queueToTrackedIndex: qToT, trackedToQueueIndex: tToQ };
}

export function dropQueueBoundTracked(
  tracked: readonly TrackedOutboundMessage[],
): readonly TrackedOutboundMessage[] {
  return tracked.filter((item) => item.matchedQueueId === null);
}

export function pruneDequeuedForNewOutbound(
  dequeuedTracked: readonly TrackedOutboundMessage[],
  candidate: Pick<TrackedOutboundMessage, "text" | "imageCount">,
): readonly TrackedOutboundMessage[] {
  if (dequeuedTracked.length === 0) return dequeuedTracked;
  const target = normalizeCompareText(candidate.text);
  return dequeuedTracked.filter((item) => {
    if (item.matchedBlockId !== null) return true;
    const itemText = normalizeCompareText(item.text);
    if (target.length === 0) {
      return !(candidate.imageCount > 0 && itemText.length === 0 && item.imageCount > 0);
    }
    return itemText !== target;
  });
}

export function pruneStaleDequeuedAfterAppend(params: {
  readonly beforeCount: number;
  readonly afterDequeued: readonly TrackedOutboundMessage[];
  readonly appendedBlocks: readonly ConversationBlock[];
}): readonly TrackedOutboundMessage[] {
  if (params.afterDequeued.length === 0) return params.afterDequeued;
  const hasPostPromptTurn = params.appendedBlocks.some(
    (b) => b.kind === "assistant_reply" || b.kind === "divider",
  );
  const hadUnmatchedOwnerAppend =
    params.afterDequeued.length === params.beforeCount &&
    params.appendedBlocks.some((b) => b.kind === "owner_message");
  if (!hasPostPromptTurn && !hadUnmatchedOwnerAppend) return params.afterDequeued;
  return params.afterDequeued.filter((item) => item.matchedBlockId !== null);
}

export function syncTrackedWithQueuedMessages(
  tracked: readonly TrackedOutboundMessage[],
  dequeuedTracked: readonly TrackedOutboundMessage[],
  queuedMessages: readonly QueuedConversationMessage[],
): {
  readonly tracked: readonly TrackedOutboundMessage[];
  readonly dequeuedTracked: readonly TrackedOutboundMessage[];
} {
  if (tracked.length === 0) return { tracked, dequeuedTracked };
  const { trackedToQueueIndex } = pairTrackedWithQueuedMessages(tracked, queuedMessages);
  const nextTracked: TrackedOutboundMessage[] = [];
  const nextDequeued = [...dequeuedTracked];

  for (let tIdx = 0; tIdx < tracked.length; tIdx += 1) {
    const item = tracked[tIdx];
    if (item === undefined) continue;
    const pairedQIdx = trackedToQueueIndex.get(tIdx);
    const pairedQueue = pairedQIdx !== undefined ? queuedMessages[pairedQIdx] : undefined;
    if (pairedQueue !== undefined) {
      nextTracked.push(
        item.matchedQueueId === pairedQueue.id ? item : { ...item, matchedQueueId: pairedQueue.id },
      );
    } else if (item.matchedQueueId !== null) {
      nextDequeued.push({ ...item, matchedQueueId: null });
    } else {
      nextTracked.push(item);
    }
  }
  const boundedDequeued =
    nextDequeued.length > MAX_DEQUEUED_TRACKED
      ? nextDequeued.slice(nextDequeued.length - MAX_DEQUEUED_TRACKED)
      : nextDequeued;
  return { tracked: nextTracked, dequeuedTracked: boundedDequeued };
}

export function reconcileQueuedAndTrackedWithBlocks(params: {
  readonly tracked: readonly TrackedOutboundMessage[];
  readonly dequeuedTracked: readonly TrackedOutboundMessage[];
  readonly blocks: readonly ConversationBlock[];
  readonly deliveryByBlockId: Readonly<Record<string, MessageDeliveryState>>;
  readonly fallbackEligibleBlockIds?: ReadonlySet<string>;
  readonly queuedMessages: readonly QueuedConversationMessage[];
}): {
  readonly tracked: readonly TrackedOutboundMessage[];
  readonly dequeuedTracked: readonly TrackedOutboundMessage[];
  readonly deliveryByBlockId: Readonly<Record<string, MessageDeliveryState>>;
} {
  const activeQueuedIds = new Set(params.queuedMessages.map((q) => q.id));
  const recTracked = reconcileTrackedWithBlocks(
    params.tracked,
    params.blocks,
    params.deliveryByBlockId,
    params.fallbackEligibleBlockIds,
    activeQueuedIds,
  );
  const recDequeued = reconcileTrackedWithBlocks(
    params.dequeuedTracked,
    params.blocks,
    recTracked.deliveryByBlockId,
    params.fallbackEligibleBlockIds,
  );
  return {
    tracked: recTracked.tracked,
    dequeuedTracked: recDequeued.tracked,
    deliveryByBlockId: recDequeued.deliveryByBlockId,
  };
}

/** Everything this view knows was sent but does not show in the conversation yet. */
export function listUnlandedMessages(
  snapshot: Pick<ConversationStoreSnapshot, "trackedMessages" | "queuedMessages">,
  dequeuedTracked: readonly TrackedOutboundMessage[],
): readonly UnlandedMessage[] {
  const tracked = [...snapshot.trackedMessages, ...dequeuedTracked];
  const trackedQueueIds = new Set(tracked.map((item) => item.matchedQueueId));
  return [
    ...tracked,
    ...snapshot.queuedMessages
      .filter((queued) => !trackedQueueIds.has(queued.id))
      .map((queued) => ({ messageId: queued.outboundMessageId, text: queued.text, imageCount: 0 })),
  ];
}

function collectSettledOutboundIds(blocks: readonly ConversationBlock[]): ReadonlySet<string> {
  const settled = new Set<string>();
  for (const block of blocks) {
    if (block.kind === "owner_message" && block.outboundMessageId !== undefined) {
      settled.add(block.outboundMessageId);
    }
  }
  return settled;
}

function toQueuedTrayEntry(
  q: QueuedConversationMessage,
  paired: TrackedOutboundMessage | undefined,
): QueuedTrayItem {
  const text =
    paired !== undefined && paired.imageCount > 0 && paired.text.length > 0 ? paired.text : q.text;
  if (paired !== undefined) {
    return {
      key: `outbound:${paired.messageId}`,
      testId: `outbound-msg-${paired.messageId}`,
      badgeTestId: `delivery-badge-${paired.messageId}`,
      text,
      imageCount: paired.imageCount,
      deliveryState: "queued",
      ...(paired.deliveryTracking !== undefined ? { deliveryTracking: paired.deliveryTracking } : {}),
      ...(paired.deliveryTrackingReason !== undefined ? { deliveryTrackingReason: paired.deliveryTrackingReason } : {}),
    };
  }
  return {
    key: `queue:${q.id}`,
    testId: `queued-msg-${q.id}`,
    badgeTestId: `delivery-badge-${q.id}`,
    text,
    imageCount: 0,
    deliveryState: "queued",
  };
}

function appendServerQueuedItems(
  snapshot: ConversationStoreSnapshot,
  queueToTrackedIndex: ReadonlyMap<number, number>,
  settledOutboundIds: ReadonlySet<string>,
  items: QueuedTrayItem[],
): void {
  for (let qIdx = 0; qIdx < snapshot.queuedMessages.length; qIdx += 1) {
    const q = snapshot.queuedMessages[qIdx];
    if (q === undefined) continue;
    if (q.outboundMessageId !== undefined && settledOutboundIds.has(q.outboundMessageId)) continue;
    const pairedIdx = queueToTrackedIndex.get(qIdx);
    const paired = pairedIdx !== undefined ? snapshot.trackedMessages[pairedIdx] : undefined;
    if (paired !== undefined && settledOutboundIds.has(paired.messageId)) continue;
    items.push(toQueuedTrayEntry(q, paired));
  }
}

function appendUnpairedTrackedItems(
  tracked: readonly TrackedOutboundMessage[],
  trackedToQueueIndex: ReadonlyMap<number, number>,
  settledOutboundIds: ReadonlySet<string>,
  items: QueuedTrayItem[],
): void {
  for (let tIdx = 0; tIdx < tracked.length; tIdx += 1) {
    if (trackedToQueueIndex.has(tIdx)) continue;
    const t = tracked[tIdx];
    if (t === undefined || settledOutboundIds.has(t.messageId)) continue;
    items.push({
      key: `outbound:${t.messageId}`,
      testId: `outbound-msg-${t.messageId}`,
      badgeTestId: `delivery-badge-${t.messageId}`,
      text: t.text,
      imageCount: t.imageCount,
      deliveryState: t.deliveryState,
      ...(t.deliveryState !== "queued" ? { sentAt: t.sentAt } : {}),
      ...(t.deliveryTracking !== undefined ? { deliveryTracking: t.deliveryTracking } : {}),
      ...(t.deliveryTrackingReason !== undefined ? { deliveryTrackingReason: t.deliveryTrackingReason } : {}),
    });
  }
}

function appendRetryingItems(
  retryingMessages: readonly RetryingOutboundMessage[],
  items: QueuedTrayItem[],
): void {
  for (const r of retryingMessages) {
    const base = {
      key: `outbound:${r.messageId}`, testId: `outbound-msg-${r.messageId}`,
      badgeTestId: `delivery-badge-${r.messageId}`, text: r.text, imageCount: r.imageCount, deliveryState: "queued" as const,
    };
    items.push(
      r.status === "failed"
        ? { ...base, failed: true, ...(r.failureCode !== undefined ? { failureCode: r.failureCode } : {}) }
        : { ...base, retrying: true, retryMessageId: r.messageId },
    );
  }
}

export function selectQueuedTrayItems(
  snapshot: ConversationStoreSnapshot,
): readonly QueuedTrayItem[] {
  if (!snapshot.isCurrentSession || snapshot.mode === "terminal_fallback") return [];
  if (
    snapshot.queuedMessages.length === 0 &&
    snapshot.trackedMessages.length === 0 &&
    snapshot.retryingMessages.length === 0
  ) {
    return [];
  }
  const settledOutboundIds = collectSettledOutboundIds(snapshot.blocks);
  const pairing = pairTrackedWithQueuedMessages(snapshot.trackedMessages, snapshot.queuedMessages);
  const items: QueuedTrayItem[] = [];
  appendServerQueuedItems(snapshot, pairing.queueToTrackedIndex, settledOutboundIds, items);
  appendUnpairedTrackedItems(
    snapshot.trackedMessages, pairing.trackedToQueueIndex, settledOutboundIds, items,
  );
  appendRetryingItems(snapshot.retryingMessages, items);
  return items;
}
