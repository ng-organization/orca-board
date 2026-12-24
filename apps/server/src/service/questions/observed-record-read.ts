import {
  CONVERSATION_MAX_PAGE_LIMIT,
  type AgentId,
  type ConversationBlock,
  type ConversationSessionId,
  type QuestionId,
} from "@orca-board/contract";
import {
  extractObservedQuestionFromBlocks,
  type ExtractedObservedQuestion,
} from "../../adapters/observed-question-extractor.ts";
import type { ServerLogger } from "../../adapters/logger.ts";
import { scrubHomePaths } from "../../adapters/path-scrubber.ts";
import { resolveAgentWorkingDir } from "../agent-working-dir.ts";
import type { BoardService } from "../board-service.ts";
import type { AnswerQuestionResult } from "../question-caller-meta.ts";
import type { ConversationService } from "../conversation-service.ts";
import { hasRecordedFileChangeHazard } from "./file-change-evidence.ts";
import {
  isSameScreenRecordOccurrence,
  readRecordedCalls,
  type HeldCard,
  type RecordedCalls,
} from "./question-occurrence.ts";
import type { ScreenApprovalCardSource } from "./screen-approval-card.ts";

const MAX_FULL_TOOL_INPUT_BYTES = 128 * 1024;
const MAX_FULL_TOOL_INPUT_PAGES = 4;

export interface ObservedAgentRecordReading {
  readonly ok: boolean;
  readonly recordAvailable: boolean;
  readonly record: RecordedCalls | null;
  readonly blocks: readonly ConversationBlock[];
  readonly hasMoreOlder: boolean;
  readonly fullInputs: ReadonlyMap<string, string>;
}

export interface ObservedRecordExtraction extends ObservedAgentRecordReading {
  readonly extracted: ExtractedObservedQuestion | null;
}

export function logObservedExtractFailure(
  logger: ServerLogger | undefined,
  agentId: AgentId,
  stage: "conversation" | "screen",
  cause: unknown,
  homeDir: string | undefined,
): void {
  const rawReason = cause instanceof Error ? cause.message : String(cause);
  logger?.warn("observed_question_extract_failed", {
    agentId,
    stage,
    reason: scrubHomePaths(rawReason, homeDir).slice(0, 200),
  });
}

async function readFullToolInput(
  conversationService: ConversationService,
  agentId: AgentId,
  sessionId: ConversationSessionId | null,
  outputId: string,
): Promise<string | null> {
  let cursor: string | undefined;
  let combined = "";
  for (let page = 0; page < MAX_FULL_TOOL_INPUT_PAGES; page += 1) {
    const res = await conversationService.getOutput(
      { kind: "owner" },
      {
        agentId,
        outputId,
        ...(sessionId !== null ? { sessionId } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        maxBytes: MAX_FULL_TOOL_INPUT_BYTES,
      },
    );
    if (!res.ok) return null;
    combined += res.output.content;
    if (!res.output.hasMore) return combined.length > 0 ? combined : null;
    if (res.output.nextCursor === null || combined.length >= MAX_FULL_TOOL_INPUT_BYTES) return null;
    cursor = res.output.nextCursor;
  }
  return null;
}

async function resolveTruncatedRunningInputs(
  conversationService: ConversationService,
  agentId: AgentId,
  sessionId: ConversationSessionId | null,
  blocks: readonly ConversationBlock[],
): Promise<ReadonlyMap<string, string>> {
  const resolved = new Map<string, string>();
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block === undefined || block.kind !== "tool_call" || block.status !== "running") continue;
    if (block.inputTruncated && block.inputOutputId !== null && !resolved.has(block.inputOutputId)) {
      const full = await readFullToolInput(conversationService, agentId, sessionId, block.inputOutputId);
      if (full !== null) resolved.set(block.inputOutputId, full);
    }
  }
  return resolved;
}

export async function readObservedAgentRecord(params: {
  readonly conversationService: ConversationService | undefined;
  readonly agentId: AgentId;
  readonly logger: ServerLogger | undefined;
  readonly homeDir: string | undefined;
}): Promise<ObservedAgentRecordReading> {
  const { conversationService, agentId, logger, homeDir } = params;
  const emptyInputs = new Map<string, string>();
  if (conversationService === undefined) {
    return { ok: true, recordAvailable: false, record: null, blocks: [], hasMoreOlder: false, fullInputs: emptyInputs };
  }
  try {
    const conv = await conversationService.getConversation(
      { kind: "owner" },
      { agentId, limit: CONVERSATION_MAX_PAGE_LIMIT },
    );
    if (!conv.ok) {
      return { ok: false, recordAvailable: false, record: null, blocks: [], hasMoreOlder: false, fullInputs: emptyInputs };
    }
    if (conv.output.mode !== "conversation") {
      const newlyEmpty = conv.output.mode === "empty" && conv.output.unknownReason === undefined;
      return { ok: true, recordAvailable: newlyEmpty, record: null, blocks: [], hasMoreOlder: false, fullInputs: emptyInputs };
    }
    const fullInputs = await resolveTruncatedRunningInputs(
      conversationService, agentId, conv.output.sessionId, conv.output.blocks,
    );
    const record = readRecordedCalls(conv.output.sessionId, conv.output.blocks);
    return {
      ok: true,
      recordAvailable: true,
      record,
      blocks: conv.output.blocks,
      hasMoreOlder: conv.output.hasMoreOlder,
      fullInputs,
    };
  } catch (err: unknown) {
    logObservedExtractFailure(logger, agentId, "conversation", err, homeDir);
    return { ok: false, recordAvailable: false, record: null, blocks: [], hasMoreOlder: false, fullInputs: emptyInputs };
  }
}

export async function extractObservedAgentRecord(params: {
  readonly conversationService: ConversationService | undefined;
  readonly agentId: AgentId;
  readonly logger: ServerLogger | undefined;
  readonly homeDir: string | undefined;
}): Promise<ObservedRecordExtraction> {
  const reading = await readObservedAgentRecord(params);
  if (!reading.ok || reading.record === null) return { ...reading, extracted: null };
  const extracted = extractObservedQuestionFromBlocks(
    reading.blocks,
    (outputId) => reading.fullInputs.get(outputId) ?? null,
  );
  return { ...reading, extracted };
}

export function verifyRecordBeforeScreenApproval(params: {
  readonly card: HeldCard;
  readonly approvalCard: ScreenApprovalCardSource;
  readonly questionId: QuestionId;
  readonly agentId: AgentId;
  readonly boardService: BoardService;
  readonly recOutcome: ObservedAgentRecordReading | null;
  readonly homeDir: string | undefined;
  readonly refuseReplaced: () => AnswerQuestionResult;
}): AnswerQuestionResult | null {
  const runtime = params.boardService.getAgentRuntime(params.agentId);
  const sameStop =
    runtime?.summary.status === "waiting" &&
    runtime.summary.statusSince === params.card.question.askedAt;
  if (!sameStop) return params.refuseReplaced();
  const { recOutcome } = params;
  if (params.approvalCard.targetPath !== null) {
    if (recOutcome === null || !recOutcome.ok || !recOutcome.recordAvailable) {
      return {
        ok: false,
        code: "QUESTION_NOT_ANSWERABLE_ON_BOARD",
        questionId: params.questionId,
        reason: "observed_terminal_only",
      };
    }
    if (
      hasRecordedFileChangeHazard({
        blocks: recOutcome.blocks,
        hasMoreOlder: recOutcome.hasMoreOlder,
        fullInputs: recOutcome.fullInputs,
        targetPath: params.approvalCard.targetPath,
        cwd: resolveAgentWorkingDir(runtime.terminal) ?? "",
        homeDir: params.homeDir,
      })
    ) {
      return {
        ok: false,
        code: "OBSERVED_SCREEN_MISMATCH",
        questionId: params.questionId,
        reason: "command_mismatch",
      };
    }
  }
  if (recOutcome === null) return null;
  if (
    recOutcome.record !== null &&
    params.card.origin.kind === "screen" &&
    !isSameScreenRecordOccurrence(params.card.question, params.card.origin, recOutcome.record)
  ) {
    return params.refuseReplaced();
  }
  return null;
}
