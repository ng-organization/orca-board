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

export type ActiveQueuedEntry =
  | {
      readonly id: ConversationBlockId;
      readonly isHuman: true;
      readonly item: QueuedConversationMessage;
      readonly rawOwnerText: string;
      readonly normalizedRawText: string;
      readonly lineStartOffset: number;
    }
  | {
      readonly id: ConversationBlockId;
      readonly isHuman: false;
      readonly normalizedRawText: string;
      readonly lineStartOffset: number;
    };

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

function isHumanQueuedEntry(
  entry: ActiveQueuedEntry,
): entry is Extract<ActiveQueuedEntry, { readonly isHuman: true }> {
  return entry.isHuman;
}

function getQueuedMessagesSnapshot(
  entries: readonly ActiveQueuedEntry[],
): readonly QueuedConversationMessage[] {
  return entries.filter(isHumanQueuedEntry).map((entry) => entry.item);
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

export function applyQueueRemovalOperation(params: {
  readonly entries: ActiveQueuedEntry[];
  readonly recentlyDequeuedHumanTexts: string[];
  readonly rawMatchText: string | undefined;
  readonly isHumanMatch: boolean | undefined;
  readonly allowHeadFallback: boolean;
}): boolean {
  const { entries, recentlyDequeuedHumanTexts, rawMatchText } = params;
  if (entries.length === 0) return false;
  if (rawMatchText !== undefined) {
    const target = normalizeQueueMatchText(rawMatchText);
    const expectHuman = params.isHumanMatch !== false;
    const idx = entries.findIndex(
      (entry) => entry.isHuman === expectHuman && entry.normalizedRawText === target,
    );
    if (idx < 0) return false;
    const [removed] = entries.splice(idx, 1);
    if (removed !== undefined && removed.isHuman) {
      recentlyDequeuedHumanTexts.push(removed.normalizedRawText);
      return true;
    }
    return false;
  }
  if (!params.allowHeadFallback) return false;
  const removed = entries.shift();
  if (removed !== undefined && removed.isHuman) {
    recentlyDequeuedHumanTexts.push(removed.normalizedRawText);
    return true;
  }
  return false;
}

export function reconcileOwnerMessageWithQueue(
  entries: ActiveQueuedEntry[],
  recentlyDequeuedHumanTexts: string[],
  rawOwnerText: string,
): boolean {
  const target = normalizeQueueMatchText(rawOwnerText);
  const consumedIdx = recentlyDequeuedHumanTexts.indexOf(target);
  if (consumedIdx >= 0) {
    recentlyDequeuedHumanTexts.splice(consumedIdx, 1);
    return false;
  }
  const activeIdx = entries.findIndex(
    (entry) => entry.isHuman && entry.normalizedRawText === target,
  );
  if (activeIdx < 0) return false;
  entries.splice(activeIdx, 1);
  return true;
}

export function clearActiveQueuedEntries(
  entries: ActiveQueuedEntry[],
  recentlyDequeuedHumanTexts: string[],
): boolean {
  const hadHumanEntries = entries.some(isHumanQueuedEntry);
  entries.length = 0;
  recentlyDequeuedHumanTexts.length = 0;
  return hadHumanEntries;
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
  if (params.entries.some((entry) => entry.id === params.eff.id)) {
    return false;
  }
  if (!params.eff.isHuman) {
    params.entries.push({
      id: params.eff.id,
      isHuman: false,
      normalizedRawText: normalizeQueueMatchText(params.eff.rawMatchText),
      lineStartOffset: params.lineStartOffset,
    });
    return false;
  }
  const excludedIds = new Set<OutboundMessageId>();
  for (const entry of params.entries) {
    if (entry.isHuman && entry.item.outboundMessageId !== undefined) {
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
    id: params.eff.id,
    isHuman: true,
    item,
    rawOwnerText: params.eff.rawOwnerText,
    normalizedRawText: normalizeQueueMatchText(params.eff.rawOwnerText),
    lineStartOffset: params.lineStartOffset,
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
  const humanEntries = params.entries.filter(isHumanQueuedEntry);
  if (params.deliveryMatcher === null || humanEntries.length === 0) {
    return humanEntries.map((entry) => entry.item);
  }
  const excluded = new Set<OutboundMessageId>();
  for (const entry of humanEntries) {
    if (entry.item.outboundMessageId !== undefined) {
      excluded.add(entry.item.outboundMessageId);
    }
  }
  return humanEntries.map((entry) => {
    if (entry.item.outboundMessageId !== undefined) {
      return entry.item;
    }
    const matchedId =
      params.deliveryMatcher?.peekMatchingMessageId({
        agentId: params.agentId,
        sessionId: params.sessionId,
        lineStartOffset: entry.lineStartOffset,
        rawOwnerText: entry.rawOwnerText,
        excludedMessageIds: excluded,
        nowMs: params.nowMs,
      }) ?? null;
    if (matchedId === null) return entry.item;
    excluded.add(matchedId);
    return { ...entry.item, outboundMessageId: matchedId };
  });
}
