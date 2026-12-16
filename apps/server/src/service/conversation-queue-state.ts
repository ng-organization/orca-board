import {
  QueuedConversationMessageSchema,
  type AgentId,
  type ConversationBlock,
  type ConversationBlockId,
  type ConversationSessionId,
  type OutboundMessageId,
  type QueuedConversationMessage,
} from "@orca-board/contract";
import type {
  LocatedSession,
  ParsedLineEffect,
  UnrecognizedRecordSignal,
} from "../adapters/conversation-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { DeliveryMatcher } from "./delivery-matcher.ts";

export interface DeliveryMatchHit {
  readonly messageId: OutboundMessageId;
  readonly matchedBlockId: ConversationBlockId;
}

export interface ActiveQueuedEntry {
  readonly item: QueuedConversationMessage;
  readonly normalizedRawText: string;
}

export interface ParsedStreamSegment {
  readonly queueSnapshot: readonly QueuedConversationMessage[] | null;
  readonly appended: readonly ConversationBlock[];
  readonly updated: readonly ConversationBlock[];
  readonly matchedDeliveries: readonly DeliveryMatchHit[];
}

export interface SegmentAccumulator {
  appended: ConversationBlock[];
  updated: ConversationBlock[];
  matchedDeliveries: DeliveryMatchHit[];
  queueChanged: boolean;
}

function normalizeQueueMatchText(rawText: string): string {
  return rawText.replace(/\r\n/gu, "\n").trim();
}

function getQueuedMessagesSnapshot(
  entries: readonly ActiveQueuedEntry[],
): readonly QueuedConversationMessage[] {
  return entries.map((entry) => entry.item);
}

export function flushSegmentIfNonEmpty(
  acc: SegmentAccumulator,
  entries: readonly ActiveQueuedEntry[],
  segments: ParsedStreamSegment[],
): void {
  if (
    !acc.queueChanged &&
    acc.appended.length === 0 &&
    acc.updated.length === 0 &&
    acc.matchedDeliveries.length === 0
  ) {
    return;
  }
  segments.push({
    queueSnapshot: acc.queueChanged ? getQueuedMessagesSnapshot(entries) : null,
    appended: acc.appended,
    updated: acc.updated,
    matchedDeliveries: acc.matchedDeliveries,
  });
  acc.appended = [];
  acc.updated = [];
  acc.matchedDeliveries = [];
  acc.queueChanged = false;
}

export function formatUnrecognizedDescriptor(
  signal: UnrecognizedRecordSignal,
): string {
  return signal.subType !== undefined
    ? `${signal.recordType}:${signal.subType}`
    : signal.recordType;
}

export function logUnrecognizedRecordOnce(params: {
  readonly seenKeys: Set<string>;
  readonly logger: ServerLogger;
  readonly agentId: AgentId;
  readonly session: LocatedSession;
  readonly signal: UnrecognizedRecordSignal;
}): void {
  const key = `${params.session.sessionId}:${formatUnrecognizedDescriptor(params.signal)}`;
  if (params.seenKeys.has(key)) return;
  params.seenKeys.add(key);
  params.logger.warn("conversation_unrecognized_record", {
    agentId: params.agentId,
    sessionId: params.session.sessionId,
    provider: params.session.provider,
    category: params.signal.category,
    recordType: params.signal.recordType,
    ...(params.signal.subType !== undefined ? { subType: params.signal.subType } : {}),
  });
}

export function removeMatchingQueuedEntry(
  entries: ActiveQueuedEntry[],
  rawOwnerText: string | undefined,
  allowHeadFallback: boolean,
): boolean {
  if (entries.length === 0) return false;
  if (rawOwnerText !== undefined) {
    const target = normalizeQueueMatchText(rawOwnerText);
    const idx = entries.findIndex((entry) => entry.normalizedRawText === target);
    if (idx >= 0) {
      entries.splice(idx, 1);
      return true;
    }
    return false;
  }
  if (!allowHeadFallback) return false;
  entries.shift();
  return true;
}

export function enqueueActiveQueuedEntry(params: {
  readonly entries: ActiveQueuedEntry[];
  readonly eff: Extract<ParsedLineEffect, { readonly kind: "queue_enqueue" }>;
  readonly agentId: AgentId;
  readonly sessionId: ConversationSessionId;
  readonly lineStartOffset: number;
  readonly deliveryMatcher: DeliveryMatcher | null;
  readonly nowMs: number;
}): boolean {
  const excludedIds = new Set<OutboundMessageId>();
  for (const entry of params.entries) {
    if (entry.item.outboundMessageId !== undefined) {
      excludedIds.add(entry.item.outboundMessageId);
    }
  }
  const matchedId =
    params.deliveryMatcher?.peekMatchingMessageId({
      agentId: params.agentId,
      sessionId: params.sessionId,
      lineStartOffset: params.lineStartOffset,
      rawOwnerText: params.eff.rawOwnerText,
      excludedMessageIds: excludedIds,
      nowMs: params.nowMs,
    }) ?? null;
  const item = QueuedConversationMessageSchema.parse({
    id: params.eff.id,
    text: params.eff.text,
    timestamp: params.eff.timestamp,
    ...(matchedId !== null ? { outboundMessageId: matchedId } : {}),
  });
  params.entries.push({
    item,
    normalizedRawText: normalizeQueueMatchText(params.eff.rawOwnerText),
  });
  return true;
}

export function enrichQueuedMessagesWithOutboundIds(params: {
  readonly entries: readonly ActiveQueuedEntry[];
  readonly deliveryMatcher: DeliveryMatcher | null;
  readonly agentId: AgentId;
  readonly sessionId: ConversationSessionId;
  readonly nowMs: number;
}): readonly QueuedConversationMessage[] {
  const snapshot = getQueuedMessagesSnapshot(params.entries);
  if (params.deliveryMatcher === null || snapshot.length === 0) return snapshot;
  const excluded = new Set<OutboundMessageId>();
  return params.entries.map((entry) => {
    const matchedId = params.deliveryMatcher?.peekMatchingMessageId({
      agentId: params.agentId,
      sessionId: params.sessionId,
      lineStartOffset: Number.MAX_SAFE_INTEGER,
      rawOwnerText: entry.normalizedRawText,
      excludedMessageIds: excluded,
      nowMs: params.nowMs,
    }) ?? null;
    if (matchedId === null) return entry.item;
    excluded.add(matchedId);
    return { ...entry.item, outboundMessageId: matchedId };
  });
}
