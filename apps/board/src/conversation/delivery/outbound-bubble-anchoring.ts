import type { GroupedConversationItem } from "../activity/activity-grouping.ts";
import type { QueuedTrayItem } from "../session/conversation-queue-view.ts";

export interface AnchoredOutboundBuckets {
  readonly leadingDelivered: readonly QueuedTrayItem[];
  readonly afterItemDeliveredByIndex: ReadonlyMap<number, readonly QueuedTrayItem[]>;
  readonly trailingDelivered: readonly QueuedTrayItem[];
  readonly trailingQueued: readonly QueuedTrayItem[];
  readonly lastOwnerBlockId: string | null;
  readonly lastOwnerPendingKey: string | null;
}

const EMPTY_ITEMS: readonly QueuedTrayItem[] = [];

function parseIsoMs(iso: string | null | undefined): number {
  return iso !== null && iso !== undefined ? Date.parse(iso) : Number.NaN;
}

function resolveGroupedItemStartMs(item: GroupedConversationItem): number {
  if (item.kind === "single_block") {
    return parseIsoMs(item.block.timestamp);
  }
  for (const block of item.blocks) {
    const ms = parseIsoMs(block.timestamp);
    if (Number.isFinite(ms)) return ms;
  }
  return Number.NaN;
}

function isTimelineAnchoredDeliveredItem(item: QueuedTrayItem): boolean {
  return item.deliveryState !== "queued" && item.retrying !== true && item.failed !== true;
}

function isTimestamplessNonOwnerItem(item: GroupedConversationItem): boolean {
  if (item.kind === "single_block" && item.block.kind === "owner_message") return false;
  return !Number.isFinite(resolveGroupedItemStartMs(item));
}

function hasPrecedingTimestampAtOrBefore(
  items: readonly GroupedConversationItem[],
  beforeIdx: number,
  sentAtMs: number,
): boolean {
  for (let i = beforeIdx - 1; i >= 0; i -= 1) {
    const candidate = items[i];
    if (candidate === undefined) continue;
    const ms = resolveGroupedItemStartMs(candidate);
    if (Number.isFinite(ms) && ms <= sentAtMs) return true;
  }
  return false;
}

function rewindAcrossTimestamplessTurnPrefix(
  items: readonly GroupedConversationItem[],
  firstAfterIdx: number,
  sentAtMs: number,
): number {
  let rewindIdx = firstAfterIdx;
  while (rewindIdx > 0) {
    const prev = items[rewindIdx - 1];
    if (prev === undefined || !isTimestamplessNonOwnerItem(prev)) break;
    rewindIdx -= 1;
  }
  return rewindIdx < firstAfterIdx && hasPrecedingTimestampAtOrBefore(items, rewindIdx, sentAtMs)
    ? rewindIdx
    : firstAfterIdx;
}

function findFirstItemStrictlyAfter(
  items: readonly GroupedConversationItem[],
  sentAtMs: number,
): number {
  if (!Number.isFinite(sentAtMs)) return -1;
  for (let i = 0; i < items.length; i += 1) {
    const candidate = items[i];
    if (candidate === undefined) continue;
    const itemMs = resolveGroupedItemStartMs(candidate);
    if (Number.isFinite(itemMs) && itemMs > sentAtMs) {
      return rewindAcrossTimestamplessTurnPrefix(items, i, sentAtMs);
    }
  }
  return -1;
}

function resolveLastOwnerInTimeline(
  items: readonly GroupedConversationItem[],
  leadingDelivered: readonly QueuedTrayItem[],
  afterItemDeliveredByIndex: ReadonlyMap<number, readonly QueuedTrayItem[]>,
  trailingDelivered: readonly QueuedTrayItem[],
  trailingQueued: readonly QueuedTrayItem[],
): { readonly lastOwnerBlockId: string | null; readonly lastOwnerPendingKey: string | null } {
  const lastQueued = trailingQueued.at(-1);
  if (lastQueued !== undefined) {
    return { lastOwnerBlockId: null, lastOwnerPendingKey: lastQueued.key };
  }
  const lastTrailingDelivered = trailingDelivered.at(-1);
  if (lastTrailingDelivered !== undefined) {
    return { lastOwnerBlockId: null, lastOwnerPendingKey: lastTrailingDelivered.key };
  }
  let lastBlockId: string | null = null;
  let lastPendingKey: string | null = leadingDelivered.at(-1)?.key ?? null;
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    if (item?.kind === "single_block" && item.block.kind === "owner_message") {
      lastBlockId = item.block.id;
      lastPendingKey = null;
    }
    const anchoredAfter = afterItemDeliveredByIndex.get(idx)?.at(-1);
    if (anchoredAfter !== undefined) {
      lastBlockId = null;
      lastPendingKey = anchoredAfter.key;
    }
  }
  return { lastOwnerBlockId: lastBlockId, lastOwnerPendingKey: lastPendingKey };
}

export function anchorPendingOutboundItems(
  items: readonly GroupedConversationItem[],
  pendingItems: readonly QueuedTrayItem[],
): AnchoredOutboundBuckets {
  if (pendingItems.length === 0) {
    const last = resolveLastOwnerInTimeline(items, EMPTY_ITEMS, new Map(), EMPTY_ITEMS, EMPTY_ITEMS);
    return {
      leadingDelivered: EMPTY_ITEMS,
      afterItemDeliveredByIndex: new Map(),
      trailingDelivered: EMPTY_ITEMS,
      trailingQueued: EMPTY_ITEMS,
      ...last,
    };
  }
  const leadingDelivered: QueuedTrayItem[] = [];
  const afterItemDeliveredByIndex = new Map<number, QueuedTrayItem[]>();
  const trailingDelivered: QueuedTrayItem[] = [];
  const trailingQueued: QueuedTrayItem[] = [];

  for (const pending of pendingItems) {
    if (!isTimelineAnchoredDeliveredItem(pending)) {
      trailingQueued.push(pending);
      continue;
    }
    const firstAfterIdx = findFirstItemStrictlyAfter(items, parseIsoMs(pending.sentAt));
    if (firstAfterIdx === -1) {
      trailingDelivered.push(pending);
    } else if (firstAfterIdx === 0) {
      leadingDelivered.push(pending);
    } else {
      const prevIdx = firstAfterIdx - 1;
      const bucket = afterItemDeliveredByIndex.get(prevIdx);
      if (bucket !== undefined) bucket.push(pending);
      else afterItemDeliveredByIndex.set(prevIdx, [pending]);
    }
  }
  const last = resolveLastOwnerInTimeline(
    items, leadingDelivered, afterItemDeliveredByIndex, trailingDelivered, trailingQueued,
  );
  return {
    leadingDelivered,
    afterItemDeliveredByIndex,
    trailingDelivered,
    trailingQueued,
    ...last,
  };
}
