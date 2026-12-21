import {
  CONVERSATION_DEFAULT_PAGE_LIMIT,
  type AgentId,
  type ConversationBlock,
  type ConversationEvent,
  type ConversationFallbackReason,
  type ConversationSessionId,
  type ConversationTelemetry,
  type GetConversationInput,
  type GetConversationOutput,
  type GetConversationOutputOutput,
  type Identity,
  type ListConversationSessionsOutput,
  type MachineCode,
  type OutputRefId,
  type QueuedConversationMessage,
} from "@orca-board/contract";
import type {
  LocatedSession,
  ProviderConversationReader,
  UnrecognizedRecordSignal,
} from "../adapters/conversation-types.ts";
import { readBackwardJsonlChunk, type JsonlLineSlice } from "../adapters/jsonl-cursor-reader.ts";
import type { FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import { RemoteMachineExecError } from "../adapters/remote-file-slice-reader.ts";
import type { StoredConversationSession } from "../adapters/sqlite-store.ts";
import type { AgentRuntimeTarget } from "./board-service.ts";
import type { ConversationOutputStore } from "./conversation-output-store.ts";
import {
  applyJsonlLinesToState,
  createBlockStreamState,
  shouldFallbackToTerminal,
} from "./conversation-parser.ts";
import { enrichQueuedMessagesWithOutboundIds } from "./conversation-queue-state.ts";
import {
  buildConversationTelemetry,
  createRawConversationTelemetry,
  scanBackwardForMissingClaudeTelemetry,
  type RawConversationTelemetry,
} from "./conversation-telemetry.ts";
import type { CursorSigner } from "./cursor-signer.ts";
import type { DeliveryMatcher } from "./delivery-matcher.ts";

const INITIAL_BACKWARD_CHUNK_BYTES = 256 * 1024;
const MAX_BACKWARD_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_BACKWARD_SCAN_ROUNDS = 12;

export type ConversationErrorResult =
  | { readonly ok: false; readonly code: "FORBIDDEN"; readonly identity: Identity["kind"]; readonly procedure: string }
  | { readonly ok: false; readonly code: "AGENT_NOT_FOUND"; readonly agentId: AgentId }
  | { readonly ok: false; readonly code: "CONVERSATION_SESSION_NOT_FOUND"; readonly agentId: AgentId; readonly sessionId: ConversationSessionId }
  | { readonly ok: false; readonly code: "CONVERSATION_OUTPUT_NOT_FOUND"; readonly agentId: AgentId; readonly outputId: OutputRefId }
  | { readonly ok: false; readonly code: "CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE"; readonly agentId: AgentId }
  | { readonly ok: false; readonly code: "INVALID_CURSOR"; readonly field: string }
  | { readonly ok: false; readonly code: "MACHINE_UNREACHABLE"; readonly machineCode: MachineCode }
  | { readonly ok: false; readonly code: "MACHINE_BUSY_TIMEOUT"; readonly machineCode: MachineCode };

export type GetConversationResult =
  | { readonly ok: true; readonly output: GetConversationOutput }
  | ConversationErrorResult;

export type ListSessionsResult =
  | { readonly ok: true; readonly output: ListConversationSessionsOutput }
  | ConversationErrorResult;

export type GetOutputResult =
  | { readonly ok: true; readonly output: GetConversationOutputOutput }
  | ConversationErrorResult;

export type SubscribeConversationResult =
  | { readonly ok: true; readonly stream: AsyncGenerator<ConversationEvent, void, void>; readonly ready?: Promise<void> }
  | ConversationErrorResult;

export function toStoredSessionsSummary(sessions: readonly StoredConversationSession[]): ListConversationSessionsOutput["sessions"] {
  return sessions.map((s) => ({ sessionId: s.sessionId, order: s.order, startedAt: s.startedAt, lastActivityAt: s.lastActivityAt, title: s.title, isCurrent: s.isCurrent }));
}

export function buildEmptyConversationOutput(params: {
  readonly agentId: AgentId; readonly serverTime: string; readonly conversationSeq: number; readonly hasPreviousSessions: boolean;
  readonly telemetry?: ConversationTelemetry;
}): GetConversationOutput {
  return {
    mode: "empty", agentId: params.agentId, serverTime: params.serverTime, conversationSeq: params.conversationSeq,
    hasPreviousSessions: params.hasPreviousSessions, sessionId: null, isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false,
    ...(params.telemetry !== undefined ? { telemetry: params.telemetry } : {}),
  };
}

export function buildFallbackConversationOutput(params: {
  readonly agentId: AgentId; readonly terminalId: AgentRuntimeTarget["summary"]["terminalId"]; readonly serverTime: string;
  readonly conversationSeq: number; readonly hasPreviousSessions: boolean; readonly sessionId: ConversationSessionId | null;
  readonly isCurrentSession: boolean; readonly fallbackReason: ConversationFallbackReason;
  readonly telemetry?: ConversationTelemetry;
}): GetConversationOutput {
  return {
    mode: "terminal_fallback", agentId: params.agentId, serverTime: params.serverTime, conversationSeq: params.conversationSeq,
    hasPreviousSessions: params.hasPreviousSessions, sessionId: params.sessionId, isCurrentSession: params.isCurrentSession,
    fallbackReason: params.fallbackReason, terminalId: params.terminalId,
    ...(params.telemetry !== undefined ? { telemetry: params.telemetry } : {}),
  };
}

interface BackwardPageOutcome {
  readonly exists: boolean;
  readonly fallbackUnreadable: boolean;
  readonly blocks: readonly ConversationBlock[];
  readonly queuedMessages: readonly QueuedConversationMessage[];
  readonly olderByteOffset: number | null;
  readonly latestTitle: string | null;
  readonly earliestOffset: number;
  readonly telemetry: RawConversationTelemetry;
  readonly unrecognizedSignals: readonly UnrecognizedRecordSignal[];
}

const MISSING_PAGE_OUTCOME: BackwardPageOutcome = {
  exists: false, fallbackUnreadable: false, blocks: [], queuedMessages: [],
  olderByteOffset: null, latestTitle: null, earliestOffset: 0,
  telemetry: createRawConversationTelemetry(), unrecognizedSignals: [],
};

function evaluateBackwardRound(params: {
  readonly lines: readonly JsonlLineSlice[];
  readonly earliestOffset: number;
  readonly limit: number;
  readonly providerReader: ProviderConversationReader;
  readonly agentId: AgentId;
  readonly sessionId: ConversationSessionId;
  readonly filePath: string;
  readonly fullFilePath: string | null;
  readonly outputStore: ConversationOutputStore;
  readonly deliveryMatcher: DeliveryMatcher | null;
  readonly homeDir?: string;
  readonly nowMs: number;
}): BackwardPageOutcome | null {
  const state = createBlockStreamState();
  const unrecognizedSignals: UnrecognizedRecordSignal[] = [];
  applyJsonlLinesToState({
    lines: params.lines, state, reader: params.providerReader, agentId: params.agentId,
    sessionId: params.sessionId, filePath: params.filePath, fullFilePath: params.fullFilePath,
    outputStore: params.outputStore, deliveryMatcher: null,
    ...(params.homeDir !== undefined ? { homeDir: params.homeDir } : {}), nowMs: params.nowMs,
    onUnrecognizedRecord: (signal) => { unrecognizedSignals.push(signal); },
  });
  if (shouldFallbackToTerminal(state)) {
    return {
      exists: true, fallbackUnreadable: true, blocks: [], queuedMessages: [], olderByteOffset: null,
      latestTitle: state.latestTitle, earliestOffset: params.earliestOffset, telemetry: state.telemetry, unrecognizedSignals,
    };
  }
  if (state.blocks.length < params.limit && params.earliestOffset > 0) return null;
  const startIdx = Math.max(0, state.blocks.length - params.limit);
  const firstBlockOffset = state.blockStartOffsets[startIdx] ?? params.earliestOffset;
  const hasMore = startIdx > 0 || params.earliestOffset > 0;
  return {
    exists: true, fallbackUnreadable: false, blocks: state.blocks.slice(startIdx),
    queuedMessages: enrichQueuedMessagesWithOutboundIds({
      entries: state.queuedEntries, deliveryMatcher: params.deliveryMatcher,
      agentId: params.agentId, sessionId: params.sessionId, nowMs: params.nowMs,
    }),
    olderByteOffset: hasMore ? firstBlockOffset : null, latestTitle: state.latestTitle,
    earliestOffset: params.earliestOffset, telemetry: state.telemetry, unrecognizedSignals,
  };
}

async function scanBackwardPage(params: {
  readonly fileReader: FileSliceReaderPort;
  readonly providerReader: ProviderConversationReader;
  readonly agentId: AgentId;
  readonly session: LocatedSession;
  readonly endByteOffset: number | null;
  readonly limit: number;
  readonly outputStore: ConversationOutputStore;
  readonly deliveryMatcher: DeliveryMatcher | null;
  readonly homeDir?: string;
  readonly nowMs: number;
}): Promise<BackwardPageOutcome> {
  const chunks: JsonlLineSlice[][] = [];
  let cursorEnd = params.endByteOffset;
  let chunkBytes = INITIAL_BACKWARD_CHUNK_BYTES;
  let earliestOffset = 0;

  for (let round = 0; round < MAX_BACKWARD_SCAN_ROUNDS; round += 1) {
    const chunk = await readBackwardJsonlChunk(params.fileReader, params.session.filePath, cursorEnd, chunkBytes);
    if (!chunk.exists) return MISSING_PAGE_OUTCOME;
    earliestOffset = chunk.chunkStartOffset;
    if (chunk.lines.length > 0) chunks.unshift([...chunk.lines]);
    const evaluated = evaluateBackwardRound({
      lines: chunks.flat(), earliestOffset, limit: params.limit, providerReader: params.providerReader,
      agentId: params.agentId, sessionId: params.session.sessionId, filePath: params.session.filePath,
      fullFilePath: params.session.fullFilePath, outputStore: params.outputStore, deliveryMatcher: params.deliveryMatcher,
      ...(params.homeDir !== undefined ? { homeDir: params.homeDir } : {}), nowMs: params.nowMs,
    });
    if (evaluated !== null) return evaluated;
    cursorEnd = earliestOffset;
    chunkBytes = Math.min(MAX_BACKWARD_CHUNK_BYTES, chunkBytes * 2);
  }
  return {
    exists: true, fallbackUnreadable: false, blocks: [], queuedMessages: [],
    olderByteOffset: earliestOffset > 0 ? earliestOffset : null, latestTitle: null,
    earliestOffset, telemetry: createRawConversationTelemetry(), unrecognizedSignals: [],
  };
}

function formatBackwardPageResult(params: {
  readonly page: BackwardPageOutcome;
  readonly input: GetConversationInput;
  readonly runtime: AgentRuntimeTarget;
  readonly session: LocatedSession;
  readonly isCurrent: boolean;
  readonly cursorSigner: CursorSigner;
  readonly conversationSeq: number;
  readonly hasPreviousSessions: boolean;
  readonly nowIso: string;
  readonly rawTelemetry: RawConversationTelemetry;
  readonly onTitle: (title: string) => void;
  readonly onUnrecognizedRecord?: (signal: UnrecognizedRecordSignal) => void;
}): GetConversationResult {
  const { page } = params;
  const telemetry = buildConversationTelemetry(params.runtime.terminal, params.session.provider, params.rawTelemetry);
  if (!page.exists) {
    const output = params.isCurrent
      ? buildEmptyConversationOutput({ agentId: params.input.agentId, serverTime: params.nowIso, conversationSeq: params.conversationSeq, hasPreviousSessions: params.hasPreviousSessions, telemetry })
      : buildFallbackConversationOutput({ agentId: params.input.agentId, terminalId: params.runtime.summary.terminalId, serverTime: params.nowIso, conversationSeq: params.conversationSeq, hasPreviousSessions: params.hasPreviousSessions, sessionId: params.session.sessionId, isCurrentSession: false, fallbackReason: "file_unavailable", telemetry });
    return { ok: true, output };
  }
  for (const signal of page.unrecognizedSignals) params.onUnrecognizedRecord?.(signal);
  if (page.latestTitle !== null) params.onTitle(page.latestTitle);
  if (page.fallbackUnreadable) {
    return {
      ok: true,
      output: buildFallbackConversationOutput({
        agentId: params.input.agentId, terminalId: params.runtime.summary.terminalId, serverTime: params.nowIso,
        conversationSeq: params.conversationSeq, hasPreviousSessions: params.hasPreviousSessions,
        sessionId: params.session.sessionId, isCurrentSession: params.isCurrent, fallbackReason: "unreadable_format",
        telemetry,
      }),
    };
  }
  const olderCursor = page.olderByteOffset !== null
    ? params.cursorSigner.sign({ scope: "conversation", agentId: params.input.agentId, sessionId: params.session.sessionId }, page.olderByteOffset)
    : null;
  const includeQueue = params.isCurrent && params.input.beforeCursor === undefined;
  return {
    ok: true,
    output: {
      mode: "conversation", agentId: params.input.agentId, serverTime: params.nowIso,
      conversationSeq: params.conversationSeq, hasPreviousSessions: params.hasPreviousSessions,
      sessionId: params.session.sessionId, isCurrentSession: params.isCurrent, blocks: [...page.blocks],
      ...(includeQueue ? { queuedMessages: [...page.queuedMessages] } : {}),
      olderCursor, hasMoreOlder: olderCursor !== null, telemetry,
    },
  };
}

export async function loadSessionConversationPage(params: {
  readonly input: GetConversationInput;
  readonly runtime: AgentRuntimeTarget;
  readonly session: LocatedSession;
  readonly isCurrent: boolean;
  readonly fileReader: FileSliceReaderPort;
  readonly providerReader: ProviderConversationReader;
  readonly outputStore: ConversationOutputStore;
  readonly deliveryMatcher?: DeliveryMatcher | null;
  readonly cursorSigner: CursorSigner;
  readonly conversationSeq: number;
  readonly hasPreviousSessions: boolean;
  readonly nowIso: string;
  readonly nowMs: number;
  readonly homeDir?: string;
  readonly onTitle: (title: string) => void;
  readonly onUnrecognizedRecord?: (signal: UnrecognizedRecordSignal) => void;
}): Promise<GetConversationResult> {
  let endByteOffset: number | null = null;
  if (params.input.beforeCursor !== undefined) {
    const verified = params.cursorSigner.verify(params.input.beforeCursor, { scope: "conversation", agentId: params.input.agentId, sessionId: params.session.sessionId });
    if (!verified.ok) return { ok: false, code: "INVALID_CURSOR", field: "beforeCursor" };
    endByteOffset = verified.offsetBytes;
  }
  const includeQueue = params.isCurrent && params.input.beforeCursor === undefined;
  try {
    const page = await scanBackwardPage({
      fileReader: params.fileReader, providerReader: params.providerReader, agentId: params.input.agentId,
      session: params.session, endByteOffset, limit: params.input.limit ?? CONVERSATION_DEFAULT_PAGE_LIMIT,
      outputStore: params.outputStore, deliveryMatcher: includeQueue ? (params.deliveryMatcher ?? null) : null,
      ...(params.homeDir !== undefined ? { homeDir: params.homeDir } : {}), nowMs: params.nowMs,
    });
    const needTelemetryBackfill =
      includeQueue && page.exists && params.session.provider === "claude_code" &&
      page.earliestOffset > 0 && (page.telemetry.modelId === null || page.telemetry.usedTokens === null);
    const rawTelemetry = needTelemetryBackfill
      ? await scanBackwardForMissingClaudeTelemetry({
          fileReader: params.fileReader, providerReader: params.providerReader,
          session: params.session, startBeforeOffset: page.earliestOffset, current: page.telemetry,
        })
      : page.telemetry;
    return formatBackwardPageResult({ ...params, page, rawTelemetry });
  } catch (err: unknown) {
    if (err instanceof RemoteMachineExecError) return toRemoteExecErrorResult(err);
    throw err;
  }
}

export function toRemoteExecErrorResult(err: RemoteMachineExecError): ConversationErrorResult {
  return { ok: false, code: err.timedOut ? "MACHINE_BUSY_TIMEOUT" : "MACHINE_UNREACHABLE", machineCode: err.machineCode };
}
