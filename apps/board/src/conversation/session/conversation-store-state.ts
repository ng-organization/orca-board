import {
  normalizeConversationCompareText, stripEdgeImagePlaceholders, stripTrailingPathLines,
  type ConversationBlock, type ConversationBlockId, type ConversationCursor, type ConversationDeliveryUpdatedEvent,
  type ConversationEmptyReason, type ConversationFallbackReason, type ConversationPossiblyOutdated, type ConversationSessionId,
  type ConversationTelemetry, type ConversationUnknownReason, type GetConversationOutput, type MessageDeliveryState, type MessageDeliveryTracking,
  type MessageDeliveryUnverifiedReason, type OutboundMessageId, type OwnerMessageBlock,
  type QueuedConversationMessage, type TerminalId,
} from "@orca-board/contract";
import type { BoardApiErrorCode, InternalErrorDetail } from "../../shared/api/api-client.ts";

export interface TrackedOutboundMessage {
  readonly messageId: OutboundMessageId;
  readonly text: string;
  readonly imageCount: number;
  readonly sentAt: string;
  readonly deliveryState: MessageDeliveryState;
  readonly deliveryTracking?: MessageDeliveryTracking | undefined;
  readonly deliveryTrackingReason?: MessageDeliveryUnverifiedReason | undefined;
  readonly matchedBlockId: ConversationBlockId | null;
  readonly matchedQueueId: ConversationBlockId | null;
  readonly baselineOwnerBlockIds: readonly string[];
}

export type RetryingFailureCode = BoardApiErrorCode | "RETRY_EXPIRED";

export interface RetryingOutboundMessage {
  readonly messageId: OutboundMessageId;
  readonly text: string;
  readonly imageCount: number;
  readonly status?: "retrying" | "failed" | undefined;
  readonly failureCode?: RetryingFailureCode | undefined;
}

export interface RecordedDeliveryEvent {
  readonly deliveryState: MessageDeliveryState;
  readonly matchedBlockId: ConversationBlockId | null;
}

export type ConversationViewMode = "loading" | "empty" | "conversation" | "terminal_fallback";

export interface ConversationStoreSnapshot {
  readonly mode: ConversationViewMode;
  readonly emptyReason: ConversationEmptyReason | null;
  /** Why the conversation could not be found; only set together with `session_not_found`. */
  readonly unknownReason: ConversationUnknownReason | null;
  /** Set while the shown conversation stands in for a latest one that could not be looked up. */
  readonly possiblyOutdated: ConversationPossiblyOutdated | null;
  readonly sessionId: ConversationSessionId | null;
  readonly isCurrentSession: boolean;
  readonly hasPreviousSessions: boolean;
  readonly conversationSeq: number | null;
  readonly telemetry: ConversationTelemetry | null;
  readonly blocks: readonly ConversationBlock[];
  readonly queuedMessages: readonly QueuedConversationMessage[];
  readonly olderCursor: ConversationCursor | null;
  readonly hasMoreOlder: boolean;
  readonly fallbackReason: ConversationFallbackReason | null;
  readonly fallbackTerminalId: TerminalId | null;
  readonly trackedMessages: readonly TrackedOutboundMessage[];
  readonly retryingMessages: readonly RetryingOutboundMessage[];
  readonly deliveryByBlockId: Readonly<Record<string, MessageDeliveryState>>;
  readonly loadingOlder: boolean;
  readonly refreshingCached: boolean;
  readonly errorCode: BoardApiErrorCode | null;
  readonly errorDetail: InternalErrorDetail | null;
  readonly liveAppendVersion: number;
  readonly liveContentVersion: number;
  readonly prependVersion: number;
  readonly telemetryVersion: number;
}

/** The model stays on screen; usage and "could not find out" belong to the previous session and must not carry over. */
export function resetTelemetryForNewSession(telemetry: ConversationTelemetry | null): ConversationTelemetry | null {
  if (telemetry === null) return null;
  const { modelId, modelShortName, modelFullName, effort } = telemetry;
  const neverReports = telemetry.contextUsageMissing?.status === "not_reported";
  return {
    modelId, modelShortName, modelFullName, effort, contextUsage: null,
    contextUsageMissing: { status: neverReports ? "not_reported" : "no_reply_yet" },
  };
}

const CLOCK_SKEW_TOLERANCE_MS = 15_000;

export function normalizeCompareText(raw: string): string {
  return normalizeConversationCompareText(raw);
}

/**
 * How messages that read the same are told apart when a conversation entry carries no message id.
 *
 * Each undelivered message keeps one number: how many other messages with the same content had not
 * reached the conversation yet and can take an entry it could be mistaken for. It is delivered by
 * content only when the conversation holds more such entries than that. Counting too many only costs
 * one more retry, which the server drops by message id; counting too few loses a message.
 */
export interface MessageContent {
  readonly text: string;
  readonly imageCount: number;
}

export interface UnlandedMessage extends MessageContent {
  readonly messageId?: OutboundMessageId | undefined;
}

function matchesOwnerBlockContent(
  item: Pick<TrackedOutboundMessage, "text" | "imageCount">,
  block: Pick<OwnerMessageBlock, "text" | "imageCount">,
): boolean {
  const itemText = normalizeCompareText(item.text);
  const blockText = normalizeCompareText(block.text);
  if (item.imageCount === 0) return block.imageCount === 0 && blockText === itemText;
  if (block.imageCount > 0 && block.imageCount !== item.imageCount) return false;
  const stripped = stripEdgeImagePlaceholders(block.text);
  if (block.imageCount === 0 && stripped.removedCount > 0 && stripped.removedCount !== item.imageCount) {
    return false;
  }
  const hasImageEvidence =
    block.imageCount === item.imageCount || stripped.removedCount === item.imageCount;
  if (itemText.length === 0) {
    if (hasImageEvidence && stripped.text.length === 0) return true;
    return stripTrailingPathLines(block.text, item.imageCount) === "";
  }
  if (blockText === itemText) return true;
  if (hasImageEvidence && stripped.text === itemText) return true;
  return stripTrailingPathLines(block.text, item.imageCount) === itemText;
}

function isTimestampEligible(timestamp: string | null, sentAtMs: number | undefined): boolean {
  if (sentAtMs === undefined || timestamp === null) return true;
  const blockMs = Date.parse(timestamp);
  return Number.isNaN(blockMs) || blockMs >= sentAtMs - CLOCK_SKEW_TOLERANCE_MS;
}

export function readsTheSame(message: MessageContent, other: MessageContent): boolean {
  return (
    normalizeCompareText(message.text) === normalizeCompareText(other.text) ||
    matchesOwnerBlockContent(message, other)
  );
}

/** Counted at the moment of sending. One message listed twice under its id counts once. */
export function countSameContentAhead(message: MessageContent, ahead: readonly UnlandedMessage[]): number {
  const seen = new Set<OutboundMessageId>();
  let count = 0;
  for (const other of ahead) {
    if (!readsTheSame(message, other)) continue;
    if (other.messageId !== undefined) {
      if (seen.has(other.messageId)) continue;
      seen.add(other.messageId);
    }
    count += 1;
  }
  return count;
}

export function isMessageInConversation(params: {
  readonly messageId: OutboundMessageId;
  readonly text: string;
  readonly imageCount: number;
  readonly sentAtMs: number | undefined;
  readonly allowContentFallback: boolean;
  readonly baselineOwnerBlockIds?: readonly string[] | undefined;
  readonly sameContentAhead: number;
  readonly blocks: readonly ConversationBlock[];
  readonly queuedMessages: readonly QueuedConversationMessage[];
}): boolean {
  const { messageId, sentAtMs, queuedMessages } = params;
  const ownerBlocks = params.blocks.filter((block) => block.kind === "owner_message");
  if ([...ownerBlocks, ...queuedMessages].some((entry) => entry.outboundMessageId === messageId)) return true;
  if (!params.allowContentFallback) return false;
  const excluded = new Set(params.baselineOwnerBlockIds);
  const candidates = [
    ...ownerBlocks.filter((block) => !excluded.has(block.id)),
    ...queuedMessages.map((queued) => ({ ...queued, imageCount: 0 })),
  ];
  // An entry carrying another message's id is that message, never this one.
  const sameEntries = candidates.filter(
    (entry) =>
      entry.outboundMessageId === undefined &&
      isTimestampEligible(entry.timestamp, sentAtMs) &&
      matchesOwnerBlockContent(params, entry),
  );
  return sameEntries.length > params.sameContentAhead;
}

export function listExistingOwnerBlockIds(
  blocks: readonly ConversationBlock[],
  messageId?: OutboundMessageId,
): readonly string[] {
  const ids: string[] = [];
  for (const block of blocks) {
    if (block.kind === "owner_message" && (messageId === undefined || block.outboundMessageId !== messageId)) {
      ids.push(block.id);
    }
  }
  return ids;
}

export function collectBaselineOwnerBlockIds(
  blocks: readonly ConversationBlock[],
  messageId: OutboundMessageId,
  sentAt: string,
  matchedBlockId: ConversationBlockId | null,
): readonly string[] {
  const sentAtMs = Date.parse(sentAt);
  const ids: string[] = [];
  for (const block of blocks) {
    if (block.kind !== "owner_message") continue;
    if (block.outboundMessageId === messageId || block.id === matchedBlockId) continue;
    if (block.timestamp !== null && !Number.isNaN(sentAtMs)) {
      const blockMs = Date.parse(block.timestamp);
      if (!Number.isNaN(blockMs) && blockMs >= sentAtMs - CLOCK_SKEW_TOLERANCE_MS) continue;
    }
    ids.push(block.id);
  }
  return ids;
}

export function mergePrependedBlocks(
  older: readonly ConversationBlock[],
  existing: readonly ConversationBlock[],
): readonly ConversationBlock[] {
  const existingIds = new Set(existing.map((b) => b.id));
  return [...older.filter((b) => !existingIds.has(b.id)), ...existing];
}

export function mergeAppendedBlocks(
  existing: readonly ConversationBlock[],
  appended: readonly ConversationBlock[],
): readonly ConversationBlock[] {
  const indexById = new Map<string, number>();
  for (let i = 0; i < existing.length; i += 1) {
    const item = existing[i];
    if (item !== undefined) indexById.set(item.id, i);
  }
  const next = [...existing];
  for (const block of appended) {
    const idx = indexById.get(block.id);
    if (idx !== undefined) next[idx] = block;
    else { indexById.set(block.id, next.length); next.push(block); }
  }
  return next;
}

function findFallbackMatchedBlockId(
  item: TrackedOutboundMessage,
  blocks: readonly ConversationBlock[],
  claimedBlockIds: ReadonlySet<string>,
  eligibleBlockIds: ReadonlySet<string>,
): ConversationBlockId | null {
  const excluded = new Set(item.baselineOwnerBlockIds);
  for (const block of blocks) {
    if (block.kind !== "owner_message" || block.outboundMessageId !== undefined) continue;
    if (!eligibleBlockIds.has(block.id) || excluded.has(block.id) || claimedBlockIds.has(block.id)) continue;
    if (matchesOwnerBlockContent(item, block)) return block.id;
  }
  return null;
}

function reconcileFallbackTracked(
  items: readonly TrackedOutboundMessage[],
  blocks: readonly ConversationBlock[],
  claimedBlockIds: Set<string>,
  deliveryByBlockId: Readonly<Record<string, MessageDeliveryState>>,
  fallbackEligibleBlockIds: ReadonlySet<string>,
  activeQueuedIds: ReadonlySet<string> | undefined,
): {
  readonly tracked: readonly TrackedOutboundMessage[];
  readonly deliveryByBlockId: Readonly<Record<string, MessageDeliveryState>>;
} {
  let nextDelivery = deliveryByBlockId;
  const remaining: TrackedOutboundMessage[] = [];
  for (const item of items) {
    if (item.deliveryTracking === "unverified") { remaining.push(item); continue; }
    const isStillQueued = item.matchedQueueId !== null && activeQueuedIds?.has(item.matchedQueueId) === true;
    const fallbackId = isStillQueued ? null : findFallbackMatchedBlockId(item, blocks, claimedBlockIds, fallbackEligibleBlockIds);
    if (fallbackId !== null) {
      nextDelivery = { ...nextDelivery, [fallbackId]: "read" };
      claimedBlockIds.add(fallbackId);
    } else {
      remaining.push(item);
    }
  }
  return { tracked: remaining, deliveryByBlockId: nextDelivery };
}

export function reconcileTrackedWithBlocks(
  tracked: readonly TrackedOutboundMessage[],
  blocks: readonly ConversationBlock[],
  deliveryByBlockId: Readonly<Record<string, MessageDeliveryState>>,
  fallbackEligibleBlockIds?: ReadonlySet<string>,
  activeQueuedIds?: ReadonlySet<string>,
): {
  readonly tracked: readonly TrackedOutboundMessage[];
  readonly deliveryByBlockId: Readonly<Record<string, MessageDeliveryState>>;
} {
  const blockIds = new Set<string>(blocks.map((b) => b.id));
  const matchedByOutbound = new Map<string, ConversationBlockId>();
  for (const block of blocks) {
    if (block.kind === "owner_message" && block.outboundMessageId !== undefined) {
      matchedByOutbound.set(block.outboundMessageId, block.id);
    }
  }
  let nextDelivery = deliveryByBlockId;
  const claimedBlockIds = new Set<string>(Object.keys(deliveryByBlockId));
  const afterExact: TrackedOutboundMessage[] = [];
  for (const item of tracked) {
    const matchedId = item.matchedBlockId ?? matchedByOutbound.get(item.messageId) ?? null;
    if (matchedId !== null && blockIds.has(matchedId)) {
      nextDelivery = { ...nextDelivery, [matchedId]: "read" };
      claimedBlockIds.add(matchedId);
    } else {
      afterExact.push(matchedId !== null ? { ...item, matchedBlockId: matchedId } : item);
    }
  }
  if (fallbackEligibleBlockIds === undefined || fallbackEligibleBlockIds.size === 0 || afterExact.length === 0) {
    return { tracked: afterExact, deliveryByBlockId: nextDelivery };
  }
  return reconcileFallbackTracked(afterExact, blocks, claimedBlockIds, nextDelivery, fallbackEligibleBlockIds, activeQueuedIds);
}

export function updateTrackedListForDelivery(
  items: readonly TrackedOutboundMessage[],
  event: ConversationDeliveryUpdatedEvent,
  blockAlreadyPresent: boolean,
): readonly TrackedOutboundMessage[] {
  return items.flatMap((item) => {
    if (item.messageId !== event.messageId) return [item];
    if (event.deliveryState === "read" && blockAlreadyPresent) return [];
    return [{ ...item, deliveryState: event.deliveryState, matchedBlockId: event.matchedBlockId }];
  });
}

export function mergeResyncedBlocks(
  existing: readonly ConversationBlock[],
  incoming: readonly ConversationBlock[],
): readonly ConversationBlock[] {
  const firstIncoming = incoming[0];
  if (firstIncoming === undefined) return existing;
  const anchorIdx = existing.findIndex((b) => b.id === firstIncoming.id);
  if (anchorIdx === -1) return incoming;
  const incomingIds = new Set(incoming.map((b) => b.id));
  const prefix = existing.slice(0, anchorIdx).filter((b) => !incomingIds.has(b.id));
  return [...prefix, ...incoming];
}

export function computePageApplyVersions(
  snapshot: ConversationStoreSnapshot,
  page: GetConversationOutput,
  refreshingCached: boolean,
): Pick<ConversationStoreSnapshot, "liveAppendVersion" | "liveContentVersion" | "prependVersion" | "telemetryVersion"> {
  const settlingCache = snapshot.refreshingCached && !refreshingCached;
  const prevIds = settlingCache ? new Set(snapshot.blocks.map((b) => b.id)) : null;
  const addedBlock = prevIds !== null && page.mode === "conversation" && page.blocks.some((b) => !prevIds.has(b.id));
  return {
    liveAppendVersion: snapshot.liveAppendVersion + (addedBlock ? 1 : 0),
    liveContentVersion: snapshot.liveContentVersion + (settlingCache ? 1 : 0),
    prependVersion: snapshot.prependVersion,
    telemetryVersion: snapshot.telemetryVersion,
  };
}

export function applyDeliveryUpdatedEvent(
  snapshot: ConversationStoreSnapshot,
  event: ConversationDeliveryUpdatedEvent,
  nextSeq: number | null,
): ConversationStoreSnapshot {
  const nextDelivery =
    event.matchedBlockId !== null
      ? { ...snapshot.deliveryByBlockId, [event.matchedBlockId]: event.deliveryState }
      : snapshot.deliveryByBlockId;
  const blockAlreadyPresent =
    event.matchedBlockId !== null && snapshot.blocks.some((b) => b.id === event.matchedBlockId);
  return {
    ...snapshot,
    conversationSeq: nextSeq,
    trackedMessages: updateTrackedListForDelivery(snapshot.trackedMessages, event, blockAlreadyPresent),
    deliveryByBlockId: nextDelivery,
    errorCode: null,
    errorDetail: null,
  };
}
