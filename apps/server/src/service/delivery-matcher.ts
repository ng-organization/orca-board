import {
  normalizeConversationCompareText,
  stripEdgeImagePlaceholders,
  type AgentId,
  type ConversationSessionId,
  type OutboundMessageId,
} from "@orca-board/contract";
import { stripAgyUserWrappers } from "../adapters/agy-reader.ts";
import { scrubHomePaths } from "../adapters/path-scrubber.ts";

export interface TrackOutboundMessageInput {
  readonly messageId: OutboundMessageId;
  readonly agentId: AgentId;
  readonly text: string;
  readonly stagedImagePaths: readonly string[];
  readonly preSendSessionId: ConversationSessionId | null;
  readonly preSendByteOffset: number | null;
  readonly createdAtMs: number;
}

export interface ExpiredOutboundMessageNotice {
  readonly agentId: AgentId;
  readonly messageId: OutboundMessageId;
  readonly ageMs: number;
  readonly observedUnrecognizedTypes: readonly string[];
}

interface PendingOutboundRecord {
  readonly messageId: OutboundMessageId;
  readonly normalizedText: string;
  readonly rawImagePaths: readonly string[];
  readonly scrubbedImagePaths: readonly string[];
  readonly preSendSessionId: ConversationSessionId | null;
  readonly sessionWatermarks: Map<ConversationSessionId, number>;
  readonly observedUnrecognizedTypes: Set<string>;
  readonly createdAtMs: number;
}

const PENDING_DELIVERY_TTL_MS = 10 * 60_000;
const MAX_OBSERVED_UNRECOGNIZED_TYPES = 32;

function stripImagePathOccurrences(text: string, paths: readonly string[]): string {
  let out = text;
  for (const path of paths) {
    if (path.length > 0) out = out.replaceAll(path, " ");
  }
  return out;
}

function countMatchedImagePaths(
  unwrapped: string,
  scrubbedUnwrapped: string,
  rawPaths: readonly string[],
  scrubbedPaths: readonly string[],
): number {
  let matched = 0;
  for (let i = 0; i < rawPaths.length; i += 1) {
    const rawPath = rawPaths[i] ?? "";
    const scrubbedPath = scrubbedPaths[i] ?? rawPath;
    if (rawPath.length > 0 && (unwrapped.includes(rawPath) || scrubbedUnwrapped.includes(scrubbedPath))) {
      matched += 1;
    }
  }
  return matched;
}

function matchesImagePendingRecord(
  record: PendingOutboundRecord,
  unwrapped: string,
  scrubbedUnwrapped: string,
  observedImageCount: number,
): boolean {
  const requiredImages = record.rawImagePaths.length;
  if (observedImageCount > 0 && observedImageCount !== requiredImages) return false;
  const matchedPaths = countMatchedImagePaths(
    unwrapped, scrubbedUnwrapped, record.rawImagePaths, record.scrubbedImagePaths,
  );
  const withoutPathsA = stripImagePathOccurrences(unwrapped, record.rawImagePaths);
  const withoutPathsB = stripImagePathOccurrences(scrubbedUnwrapped, record.scrubbedImagePaths);
  const strippedEdgeA = stripEdgeImagePlaceholders(withoutPathsA);
  const strippedEdgeB = stripEdgeImagePlaceholders(withoutPathsB);
  const placeholderCount = Math.max(strippedEdgeA.removedCount, strippedEdgeB.removedCount);
  const hasRequiredImages =
    matchedPaths === requiredImages ||
    observedImageCount === requiredImages ||
    placeholderCount === requiredImages;
  if (!hasRequiredImages) return false;
  if (record.normalizedText.length === 0) {
    return strippedEdgeA.text.length === 0 || strippedEdgeB.text.length === 0;
  }
  const candidateA = normalizeConversationCompareText(withoutPathsA);
  const candidateB = normalizeConversationCompareText(withoutPathsB);
  return (
    candidateA === record.normalizedText ||
    candidateB === record.normalizedText ||
    strippedEdgeA.text === record.normalizedText ||
    strippedEdgeB.text === record.normalizedText
  );
}

function matchesPendingRecord(
  record: PendingOutboundRecord,
  sessionId: ConversationSessionId,
  lineStartOffset: number,
  rawOwnerText: string,
  observedImageCount: number,
  homeDir?: string,
): boolean {
  const minOffset = record.sessionWatermarks.get(sessionId);
  if (minOffset === undefined || lineStartOffset < minOffset) return false;
  const unwrapped = stripAgyUserWrappers(rawOwnerText);
  const scrubbedUnwrapped = scrubHomePaths(unwrapped, homeDir);

  if (record.rawImagePaths.length > 0) {
    return matchesImagePendingRecord(record, unwrapped, scrubbedUnwrapped, observedImageCount);
  }
  if (observedImageCount > 0) return false;
  return (
    normalizeConversationCompareText(unwrapped) === record.normalizedText ||
    normalizeConversationCompareText(scrubbedUnwrapped) === record.normalizedText
  );
}

export class DeliveryMatcher {
  private readonly pendingByAgent = new Map<AgentId, PendingOutboundRecord[]>();
  private readonly homeDir: string | undefined;
  private readonly onExpired: ((notice: ExpiredOutboundMessageNotice) => void) | undefined;

  constructor(homeDir?: string, onExpired?: (notice: ExpiredOutboundMessageNotice) => void) {
    this.homeDir = homeDir;
    this.onExpired = onExpired;
  }

  track(input: TrackOutboundMessageInput): void {
    const scrubbedPaths = input.stagedImagePaths.map((p) => scrubHomePaths(p, this.homeDir));
    const sessionWatermarks = new Map<ConversationSessionId, number>();
    if (input.preSendSessionId !== null && input.preSendByteOffset !== null) {
      sessionWatermarks.set(input.preSendSessionId, input.preSendByteOffset);
    }
    const record: PendingOutboundRecord = {
      messageId: input.messageId,
      normalizedText: normalizeConversationCompareText(scrubHomePaths(input.text, this.homeDir)),
      rawImagePaths: [...input.stagedImagePaths],
      scrubbedImagePaths: scrubbedPaths,
      preSendSessionId: input.preSendSessionId,
      sessionWatermarks,
      observedUnrecognizedTypes: new Set(),
      createdAtMs: input.createdAtMs,
    };
    const list = this.pendingByAgent.get(input.agentId);
    if (list === undefined) this.pendingByAgent.set(input.agentId, [record]);
    else list.push(record);
  }

  anchorSessionWatermark(agentId: AgentId, sessionId: ConversationSessionId, byteOffset: number): void {
    const list = this.pendingByAgent.get(agentId);
    if (list === undefined) return;
    for (const record of list) {
      if (!record.sessionWatermarks.has(sessionId)) {
        record.sessionWatermarks.set(sessionId, Math.max(0, byteOffset));
      }
    }
  }

  observeUnrecognizedRecord(params: {
    readonly agentId: AgentId;
    readonly sessionId: ConversationSessionId;
    readonly lineStartOffset: number;
    readonly descriptor: string;
    readonly nowMs: number;
  }): void {
    this.pruneExpired(params.agentId, params.nowMs);
    const list = this.pendingByAgent.get(params.agentId);
    if (list === undefined) return;
    for (const record of list) {
      const minOffset = record.sessionWatermarks.get(params.sessionId);
      if (
        (minOffset === undefined || params.lineStartOffset >= minOffset) &&
        record.observedUnrecognizedTypes.size < MAX_OBSERVED_UNRECOGNIZED_TYPES
      ) {
        record.observedUnrecognizedTypes.add(params.descriptor);
      }
    }
  }

  getEarliestPendingOffset(
    agentId: AgentId,
    sessionId: ConversationSessionId,
    nowMs: number,
    explicitOnly = false,
  ): number | null {
    this.pruneExpired(agentId, nowMs);
    const list = this.pendingByAgent.get(agentId);
    if (list === undefined || list.length === 0) return null;
    let earliest: number | null = null;
    for (const record of list) {
      if (explicitOnly && record.preSendSessionId !== sessionId) continue;
      const off = record.sessionWatermarks.get(sessionId);
      if (off !== undefined && (earliest === null || off < earliest)) earliest = off;
    }
    return earliest;
  }

  untrack(agentId: AgentId, messageId: OutboundMessageId): void {
    const list = this.pendingByAgent.get(agentId);
    if (list === undefined) return;
    const kept = list.filter((rec) => rec.messageId !== messageId);
    if (kept.length === 0) this.pendingByAgent.delete(agentId);
    else if (kept.length !== list.length) this.pendingByAgent.set(agentId, kept);
  }

  hasPending(agentId: AgentId, nowMs: number): boolean {
    this.pruneExpired(agentId, nowMs);
    return (this.pendingByAgent.get(agentId)?.length ?? 0) > 0;
  }

  peekMatchingMessageId(params: {
    readonly agentId: AgentId;
    readonly sessionId: ConversationSessionId;
    readonly lineStartOffset: number;
    readonly rawOwnerText: string;
    readonly excludedMessageIds?: ReadonlySet<OutboundMessageId>;
    readonly nowMs: number;
  }): OutboundMessageId | null {
    this.pruneExpired(params.agentId, params.nowMs);
    const list = this.pendingByAgent.get(params.agentId);
    if (list === undefined) return null;
    for (const candidate of list) {
      if (params.excludedMessageIds?.has(candidate.messageId) === true) continue;
      if (matchesPendingRecord(candidate, params.sessionId, params.lineStartOffset, params.rawOwnerText, 0, this.homeDir)) {
        return candidate.messageId;
      }
    }
    return null;
  }

  matchOwnerText(params: {
    readonly agentId: AgentId;
    readonly sessionId: ConversationSessionId;
    readonly lineStartOffset: number;
    readonly rawOwnerText: string;
    readonly observedImageCount?: number;
    readonly nowMs: number;
  }): OutboundMessageId | null {
    this.pruneExpired(params.agentId, params.nowMs);
    const list = this.pendingByAgent.get(params.agentId);
    if (list === undefined || list.length === 0) return null;
    const imageCount = params.observedImageCount ?? 0;
    for (let i = 0; i < list.length; i += 1) {
      const candidate = list[i];
      if (
        candidate !== undefined &&
        matchesPendingRecord(candidate, params.sessionId, params.lineStartOffset, params.rawOwnerText, imageCount, this.homeDir)
      ) {
        list.splice(i, 1);
        if (list.length === 0) this.pendingByAgent.delete(params.agentId);
        return candidate.messageId;
      }
    }
    return null;
  }

  deleteForAgent(agentId: AgentId): void {
    this.pendingByAgent.delete(agentId);
  }

  private pruneExpired(agentId: AgentId, nowMs: number): void {
    const list = this.pendingByAgent.get(agentId);
    if (list === undefined) return;
    const kept: PendingOutboundRecord[] = [];
    const expired: PendingOutboundRecord[] = [];
    for (const rec of list) {
      if (nowMs - rec.createdAtMs <= PENDING_DELIVERY_TTL_MS) kept.push(rec);
      else expired.push(rec);
    }
    if (kept.length === 0) this.pendingByAgent.delete(agentId);
    else if (kept.length !== list.length) this.pendingByAgent.set(agentId, kept);
    for (const rec of expired) {
      this.onExpired?.({
        agentId,
        messageId: rec.messageId,
        ageMs: nowMs - rec.createdAtMs,
        observedUnrecognizedTypes: [...rec.observedUnrecognizedTypes],
      });
    }
  }
}
