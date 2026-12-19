import {
  ConversationBlockSchema,
  type AgentId,
  type ConversationBlock,
  type ConversationBlockId,
  type ConversationSessionId,
  type ToolCallBlock,
} from "@orca-board/contract";
import { makeBlockId } from "../adapters/block-sanitizer.ts";
import {
  CONSECUTIVE_UNREADABLE_FALLBACK_THRESHOLD,
  type ParsedLineEffect,
  type ProviderConversationReader,
  type UnrecognizedRecordSignal,
} from "../adapters/conversation-types.ts";
import type { JsonlLineSlice } from "../adapters/jsonl-cursor-reader.ts";
import type { ConversationOutputStore } from "./conversation-output-store.ts";
import {
  applyRawTelemetryUpdate,
  createRawConversationTelemetry,
  type RawConversationTelemetry,
} from "./conversation-telemetry.ts";
import {
  applyQueueRemovalOperation,
  clearActiveQueuedEntries,
  enqueueActiveQueuedEntry,
  flushSegmentIfNonEmpty,
  formatUnrecognizedDescriptor,
  reconcileOwnerMessageWithQueue,
  type ActiveQueuedEntry,
  type DeliveryMatchHit,
  type ParsedStreamSegment,
  type SegmentAccumulator,
} from "./conversation-queue-state.ts";
import type { DeliveryMatcher } from "./delivery-matcher.ts";

export interface BlockStreamState {
  readonly blocks: ConversationBlock[];
  readonly blockStartOffsets: number[];
  readonly toolIndexById: Map<string, number>;
  readonly pendingToolIndices: number[];
  readonly queuedEntries: ActiveQueuedEntry[];
  readonly recentlyDequeuedHumanTexts: string[];
  lastSlashCommandBlockId: ConversationBlockId | null;
  consecutiveUnreadable: number;
  maxConsecutiveUnreadable: number;
  unreadableTotal: number;
  validBlockCount: number;
  latestTitle: string | null;
  readonly telemetry: RawConversationTelemetry;
}

export function createBlockStreamState(): BlockStreamState {
  return {
    blocks: [], blockStartOffsets: [], toolIndexById: new Map(), pendingToolIndices: [],
    queuedEntries: [], recentlyDequeuedHumanTexts: [], lastSlashCommandBlockId: null,
    consecutiveUnreadable: 0, maxConsecutiveUnreadable: 0, unreadableTotal: 0,
    validBlockCount: 0, latestTitle: null, telemetry: createRawConversationTelemetry(),
  };
}

export function shouldFallbackToTerminal(state: BlockStreamState): boolean {
  if (state.maxConsecutiveUnreadable >= CONSECUTIVE_UNREADABLE_FALLBACK_THRESHOLD) return true;
  return state.unreadableTotal >= 3 && state.validBlockCount === 0;
}

function replaceBlockAndRecordUpdate(
  state: BlockStreamState, targetIdx: number, nextBlock: ConversationBlock,
  appended: ConversationBlock[], updated: ConversationBlock[],
): void {
  state.blocks[targetIdx] = nextBlock;
  const appIdx = appended.findIndex((b) => b.id === nextBlock.id);
  if (appIdx >= 0) appended[appIdx] = nextBlock;
  else updated.push(nextBlock);
}

function recordUnreadableLine(
  state: BlockStreamState, sessionId: ConversationSessionId, lineStartOffset: number,
  appended: ConversationBlock[], updated: ConversationBlock[],
): void {
  state.lastSlashCommandBlockId = null;
  state.consecutiveUnreadable += 1;
  state.unreadableTotal += 1;
  if (state.consecutiveUnreadable > state.maxConsecutiveUnreadable) state.maxConsecutiveUnreadable = state.consecutiveUnreadable;
  const lastIdx = state.blocks.length - 1;
  const lastBlock = lastIdx >= 0 ? state.blocks[lastIdx] : undefined;
  if (lastBlock !== undefined && lastBlock.kind === "unreadable") {
    replaceBlockAndRecordUpdate(state, lastIdx, ConversationBlockSchema.parse({ ...lastBlock, count: lastBlock.count + 1 }), appended, updated);
    return;
  }
  const fresh = ConversationBlockSchema.parse({ kind: "unreadable", id: makeBlockId("unr", lineStartOffset, 0), sessionId, timestamp: null, count: 1 });
  state.blocks.push(fresh);
  state.blockStartOffsets.push(lineStartOffset);
  appended.push(fresh);
}

function applyToolUpdateAtIndex(
  state: BlockStreamState, targetIdx: number,
  eff: Extract<ParsedLineEffect, { readonly kind: "update_tool" | "update_last_pending_tool" }>,
  appended: ConversationBlock[], updated: ConversationBlock[],
): void {
  const existing = state.blocks[targetIdx];
  if (existing === undefined || existing.kind !== "tool_call") return;
  const nextTool: ToolCallBlock = {
    ...existing, status: eff.status, outputPreview: eff.outputPreview,
    outputTruncated: eff.outputTruncated, outputTotalBytes: eff.outputTotalBytes, outputId: eff.outputId,
  };
  replaceBlockAndRecordUpdate(state, targetIdx, nextTool, appended, updated);
}

function applyAttachLoadedSkill(
  state: BlockStreamState, skillName: string, appended: ConversationBlock[], updated: ConversationBlock[],
): void {
  state.consecutiveUnreadable = 0;
  const lastIdx = state.blocks.length - 1;
  const lastBlock = lastIdx >= 0 ? state.blocks[lastIdx] : undefined;
  if (lastBlock !== undefined && lastBlock.kind === "owner_message" && state.lastSlashCommandBlockId === lastBlock.id) {
    replaceBlockAndRecordUpdate(state, lastIdx, ConversationBlockSchema.parse({ ...lastBlock, loadedSkill: skillName }), appended, updated);
  }
  state.lastSlashCommandBlockId = null;
}

interface EffectOutcome { readonly queueChanged: boolean; readonly appendedOwner: boolean; }
const NO_QUEUE_OUTCOME: EffectOutcome = { queueChanged: false, appendedOwner: false };

function isAssistantTurnBlock(block: ConversationBlock): boolean {
  return block.kind === "assistant_reply" || block.kind === "thinking" || block.kind === "tool_call";
}

function applyAppendEffect(params: {
  readonly eff: Extract<ParsedLineEffect, { readonly kind: "append" }>;
  readonly state: BlockStreamState; readonly agentId: AgentId; readonly sessionId: ConversationSessionId;
  readonly lineStartOffset: number; readonly deliveryMatcher: DeliveryMatcher | null; readonly nowMs: number;
  readonly appended: ConversationBlock[]; readonly matchedDeliveries: DeliveryMatchHit[];
}): EffectOutcome {
  const { eff, state } = params;
  state.consecutiveUnreadable = 0;
  state.validBlockCount += 1;
  let block = eff.block;
  let queueChanged = false;
  if (block.kind === "owner_message" && eff.rawOwnerText !== undefined) {
    queueChanged = reconcileOwnerMessageWithQueue(
      state.queuedEntries, state.recentlyDequeuedHumanTexts, eff.rawOwnerText,
    );
    if (params.deliveryMatcher !== null) {
      const matchedId = params.deliveryMatcher.matchOwnerText({
        agentId: params.agentId, sessionId: params.sessionId, lineStartOffset: params.lineStartOffset,
        rawOwnerText: eff.rawOwnerText, observedImageCount: block.imageCount, nowMs: params.nowMs,
      });
      if (matchedId !== null) {
        block = { ...block, deliveryState: "read", outboundMessageId: matchedId };
        params.matchedDeliveries.push({ messageId: matchedId, matchedBlockId: block.id });
      }
    }
  } else if (isAssistantTurnBlock(block)) {
    state.recentlyDequeuedHumanTexts.length = 0;
  }
  const idx = state.blocks.length;
  state.blocks.push(block);
  state.blockStartOffsets.push(params.lineStartOffset);
  state.lastSlashCommandBlockId = block.kind === "owner_message" && eff.isSlashCommand === true ? block.id : null;
  if (block.kind === "tool_call") {
    state.toolIndexById.set(block.toolCallId, idx);
    state.pendingToolIndices.push(idx);
  }
  params.appended.push(block);
  return { queueChanged, appendedOwner: block.kind === "owner_message" };
}

function applySingleEffect(params: {
  readonly eff: ParsedLineEffect; readonly state: BlockStreamState; readonly agentId: AgentId;
  readonly sessionId: ConversationSessionId; readonly lineStartOffset: number;
  readonly deliveryMatcher: DeliveryMatcher | null; readonly nowMs: number;
  readonly appended: ConversationBlock[]; readonly updated: ConversationBlock[]; readonly matchedDeliveries: DeliveryMatchHit[];
}): EffectOutcome {
  const { eff, state } = params;
  switch (eff.kind) {
    case "ignore": return NO_QUEUE_OUTCOME;
    case "title": state.latestTitle = eff.title; return NO_QUEUE_OUTCOME;
    case "telemetry": applyRawTelemetryUpdate(state.telemetry, eff.update); return NO_QUEUE_OUTCOME;
    case "unreadable": recordUnreadableLine(state, params.sessionId, params.lineStartOffset, params.appended, params.updated); return NO_QUEUE_OUTCOME;
    case "append": return applyAppendEffect({ ...params, eff });
    case "attach_loaded_skill": applyAttachLoadedSkill(state, eff.skillName, params.appended, params.updated); return NO_QUEUE_OUTCOME;
    case "queue_enqueue":
      state.consecutiveUnreadable = 0;
      return { queueChanged: enqueueActiveQueuedEntry({ ...params, entries: state.queuedEntries, eff }), appendedOwner: false };
    case "queue_remove":
    case "queue_dequeue":
      state.consecutiveUnreadable = 0;
      return {
        queueChanged: applyQueueRemovalOperation({
          entries: state.queuedEntries,
          recentlyDequeuedHumanTexts: state.recentlyDequeuedHumanTexts,
          rawMatchText: eff.rawMatchText,
          isHumanMatch: eff.isHumanMatch,
          allowHeadFallback: true,
        }),
        appendedOwner: false,
      };
    case "queue_clear":
      state.consecutiveUnreadable = 0;
      return {
        queueChanged: clearActiveQueuedEntries(state.queuedEntries, state.recentlyDequeuedHumanTexts),
        appendedOwner: false,
      };
    case "update_tool": {
      state.lastSlashCommandBlockId = null; state.consecutiveUnreadable = 0;
      const targetIdx = state.toolIndexById.get(eff.toolCallId);
      if (targetIdx !== undefined) applyToolUpdateAtIndex(state, targetIdx, eff, params.appended, params.updated);
      return NO_QUEUE_OUTCOME;
    }
    case "update_last_pending_tool": {
      state.lastSlashCommandBlockId = null; state.consecutiveUnreadable = 0;
      const targetIdx = state.pendingToolIndices.shift();
      if (targetIdx !== undefined) applyToolUpdateAtIndex(state, targetIdx, eff, params.appended, params.updated);
      return NO_QUEUE_OUTCOME;
    }
  }
}

export interface ApplyJsonlLinesParams {
  readonly lines: readonly JsonlLineSlice[]; readonly state: BlockStreamState;
  readonly reader: ProviderConversationReader; readonly agentId: AgentId; readonly sessionId: ConversationSessionId;
  readonly filePath: string; readonly fullFilePath: string | null; readonly outputStore: ConversationOutputStore;
  readonly deliveryMatcher: DeliveryMatcher | null; readonly homeDir?: string; readonly nowMs: number;
  readonly onUnrecognizedRecord?: (signal: UnrecognizedRecordSignal, lineStartOffset: number) => void;
}

export interface ApplyJsonlLinesResult {
  readonly appended: readonly ConversationBlock[]; readonly updated: readonly ConversationBlock[];
  readonly matchedDeliveries: readonly DeliveryMatchHit[]; readonly segments: readonly ParsedStreamSegment[];
}

function applyParsedLineToAccumulator(
  line: JsonlLineSlice, params: ApplyJsonlLinesParams, acc: SegmentAccumulator, segments: ParsedStreamSegment[],
): void {
  if (line.oversized) {
    recordUnreadableLine(params.state, params.sessionId, line.startOffset, acc.appended, acc.updated);
    return;
  }
  const effects = params.reader.parseLine(line.text, {
    sessionId: params.sessionId, byteOffset: line.startOffset, filePath: params.filePath, fullFilePath: params.fullFilePath,
    ...(params.homeDir !== undefined ? { homeDir: params.homeDir } : {}),
    registerOutput: (ref) => params.outputStore.register(params.agentId, ref),
    onUnrecognizedRecord: (signal) => {
      params.deliveryMatcher?.observeUnrecognizedRecord({
        agentId: params.agentId, sessionId: params.sessionId, lineStartOffset: line.startOffset,
        descriptor: formatUnrecognizedDescriptor(signal), nowMs: params.nowMs,
      });
      params.onUnrecognizedRecord?.(signal, line.startOffset);
    },
  });
  let lineAppendedOwner = false;
  for (const eff of effects) {
    const outcome = applySingleEffect({
      eff, state: params.state, agentId: params.agentId, sessionId: params.sessionId,
      lineStartOffset: line.startOffset, deliveryMatcher: params.deliveryMatcher, nowMs: params.nowMs,
      appended: acc.appended, updated: acc.updated, matchedDeliveries: acc.matchedDeliveries,
    });
    if (outcome.queueChanged) acc.queueChanged = true;
    if (outcome.appendedOwner) lineAppendedOwner = true;
  }
  if (acc.queueChanged && lineAppendedOwner) flushSegmentIfNonEmpty(acc, params.state.queuedEntries, segments);
}

export function applyJsonlLinesToState(params: ApplyJsonlLinesParams): ApplyJsonlLinesResult {
  const segments: ParsedStreamSegment[] = [];
  const acc: SegmentAccumulator = { appended: [], updated: [], matchedDeliveries: [], queueChanged: false };
  for (const line of params.lines) applyParsedLineToAccumulator(line, params, acc, segments);
  flushSegmentIfNonEmpty(acc, params.state.queuedEntries, segments);
  return {
    appended: segments.flatMap((seg) => seg.appended),
    updated: segments.flatMap((seg) => seg.updated),
    matchedDeliveries: segments.flatMap((seg) => seg.matchedDeliveries),
    segments,
  };
}
