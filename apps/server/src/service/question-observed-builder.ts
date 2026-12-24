import {
  hasUnscrubbedHomePath,
  isAgentMachineReachable,
  type AgentId,
  type AgentSummary,
  type ApprovalQuestionDetail,
  type AskUserQuestionDetail,
  type ConversationBlock,
  type ConversationSessionId,
  type PendingQuestion,
  type QuestionId,
} from "@orca-board/contract";
import {
  extractObservedQuestionFromBlocks,
  type ExtractedObservedQuestion,
} from "../adapters/observed-question-extractor.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { scrubHomePaths } from "../adapters/path-scrubber.ts";
import type { BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import { questionAgentNameFields, questionAgentNameProps } from "./question-agent-name.ts";
import { makeObservedQuestionId } from "./question-helpers.ts";
import type { ScreenAskCardSource } from "./questions/ask-card-answer.ts";
import { NO_OBSERVED_SCREEN, readObservedScreen } from "./questions/observed-screen-read.ts";
import { makeRecordCardId, readRecordedCalls, type RecordedCalls } from "./questions/question-occurrence.ts";

export type ObservedReadOnlyReason =
  | "observed_terminal_only"
  | "login_on_machine";

export interface CollectObservedQuestionsParams {
  readonly boardService: BoardService;
  readonly conversationService?: ConversationService;
  readonly homeDir?: string;
  readonly logger?: ServerLogger;
  readonly agentsWithActiveHook: ReadonlySet<AgentId>;
  /** Reads this AI alone; the result then says nothing about the others, nor about machines that need a login. */
  readonly onlyAgentId?: AgentId;
  readonly startingQuestionNumber: number;
  readonly nowIso: string;
}

export interface CollectedObservedQuestions {
  readonly items: readonly PendingQuestion[];
  readonly readOnlyIds: ReadonlyMap<QuestionId, ObservedReadOnlyReason>;
  readonly answerableById: ReadonlyMap<QuestionId, PendingQuestion>;
  readonly extractionUnavailableIds?: ReadonlySet<QuestionId>;
  /** Cards read from the terminal screen because the conversation does not hold them. */
  readonly screenCards?: ReadonlyMap<QuestionId, ScreenAskCardSource>;
  /** What each conversation says about its calls; an AI whose conversation could not be read is missing. */
  readonly records?: ReadonlyMap<AgentId, RecordedCalls>;
}

const URL_OR_TOKEN_PATTERN = /\b[a-z][a-z0-9+.-]{1,15}:\/\/|\b(?:token|code|secret|state|nonce)=[^\s&]+/iu;
const MAX_FULL_TOOL_INPUT_BYTES = 128 * 1024;
const MAX_FULL_TOOL_INPUT_PAGES = 4;

type ExtractionAttemptResult =
  | { readonly ok: true; readonly record: RecordedCalls | null; readonly extracted: ExtractedObservedQuestion | null }
  | { readonly ok: false; readonly cause: unknown };

function logExtractFailure(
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

function sanitizeLoginReason(raw: string | null, homeDir?: string): string | null {
  if (raw === null) return null;
  if (URL_OR_TOKEN_PATTERN.test(raw)) return null;
  const cleaned = scrubHomePaths(raw, homeDir).replace(/\s+/gu, " ").trim();
  if (cleaned.length === 0 || hasUnscrubbedHomePath(cleaned)) return null;
  return cleaned.slice(0, 200);
}

export async function readFullToolInput(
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
    if (!res.output.hasMore || res.output.nextCursor === null || combined.length >= MAX_FULL_TOOL_INPUT_BYTES) {
      break;
    }
    cursor = res.output.nextCursor;
  }
  return combined.length > 0 ? combined : null;
}

async function resolveTruncatedRunningInput(
  conversationService: ConversationService,
  agentId: AgentId,
  sessionId: ConversationSessionId | null,
  blocks: readonly ConversationBlock[],
): Promise<ReadonlyMap<string, string>> {
  const resolved = new Map<string, string>();
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block === undefined || block.kind !== "tool_call" || block.status !== "running") continue;
    if (block.inputTruncated && block.inputOutputId !== null) {
      const full = await readFullToolInput(conversationService, agentId, sessionId, block.inputOutputId);
      if (full !== null) resolved.set(block.inputOutputId, full);
    }
    break;
  }
  return resolved;
}

function buildObservedLoginQuestion(
  agent: AgentSummary,
  projectName: string,
  questionNumber: number,
  homeDir: string | undefined,
  readOnlyIds: Map<QuestionId, ObservedReadOnlyReason>,
): PendingQuestion {
  const id = makeObservedQuestionId("login", agent.id);
  readOnlyIds.set(id, "login_on_machine");
  return {
    id, questionNumber, source: "observed", answerableOnBoard: false, kind: "login",
    agentId: agent.id, ...questionAgentNameProps(questionAgentNameFields(agent)), provider: agent.provider,
    machineCode: agent.machineCode, machineLabel: agent.machineLabel,
    projectId: agent.projectId, projectName, isWorkerRole: false,
    askedAt: agent.statusSince,
    login: { scope: "agent", reason: sanitizeLoginReason(agent.activity, homeDir) },
  };
}

function hasVerifiableApprovalTarget(approval: ApprovalQuestionDetail): boolean {
  return (
    (approval.command !== null && approval.command.trim().length > 0) ||
    (approval.summary !== null && approval.summary.trim().length > 0) ||
    (approval.inputPreview !== null && approval.inputPreview.trim().length > 0)
  );
}

function normalizeObservedAskDetail(detail: AskUserQuestionDetail): AskUserQuestionDetail {
  return {
    items: detail.items.map((item) => ({ ...item, allowFreeText: false })),
  };
}

function isObservedAgentReachableForKeys(
  agent: AgentSummary,
  boardService: BoardService,
): boolean {
  if (!isAgentMachineReachable(agent) || agent.terminalId.trim().length === 0) {
    return false;
  }
  const runtime = boardService.getAgentRuntime(agent.id);
  return runtime !== null && runtime.hcAddress !== null && runtime.machineInfo.machineConnected;
}

function canAnswerObservedExtraction(
  agent: AgentSummary,
  boardService: BoardService,
  extracted: ExtractedObservedQuestion | null,
): boolean {
  if (extracted === null || !isObservedAgentReachableForKeys(agent, boardService)) {
    return false;
  }
  if (extracted.kind === "ask_user") {
    return extracted.askUser.items.length === 1 && (extracted.askUser.items[0]?.options.length ?? 0) > 0;
  }
  return hasVerifiableApprovalTarget(extracted.approval);
}

async function tryExtractFromConversation(
  conversationService: ConversationService | undefined,
  agentId: AgentId,
  logger: ServerLogger | undefined,
  homeDir: string | undefined,
): Promise<ExtractionAttemptResult> {
  if (conversationService === undefined) return { ok: true, record: null, extracted: null };
  try {
    const conv = await conversationService.getConversation({ kind: "owner" }, { agentId, limit: 20 });
    if (!conv.ok || conv.output.mode !== "conversation") return { ok: true, record: null, extracted: null };
    const fullInputs = await resolveTruncatedRunningInput(
      conversationService, agentId, conv.output.sessionId, conv.output.blocks,
    );
    const extracted = extractObservedQuestionFromBlocks(
      conv.output.blocks,
      (outputId) => fullInputs.get(outputId) ?? null,
    );
    return { ok: true, record: readRecordedCalls(conv.output.sessionId, conv.output.blocks), extracted };
  } catch (err: unknown) {
    logExtractFailure(logger, agentId, "conversation", err, homeDir);
    return { ok: false, cause: err };
  }
}

interface BuildObservedContext {
  readonly collect: CollectObservedQuestionsParams;
  readonly readOnlyIds: Map<QuestionId, ObservedReadOnlyReason>;
  readonly answerableById: Map<QuestionId, PendingQuestion>;
  readonly extractionUnavailableIds: Set<QuestionId>;
  readonly screenCards: Map<QuestionId, ScreenAskCardSource>;
  readonly records: Map<AgentId, RecordedCalls>;
}

/** Keeps what the conversation said about its calls, or that it could not be read for an AI the board can press keys for. */
function noteRecord(ctx: BuildObservedContext, agentId: AgentId, record: RecordedCalls | null, canPressKeys: boolean): void {
  if (record !== null) ctx.records.set(agentId, record);
  else if (canPressKeys) ctx.extractionUnavailableIds.add(makeObservedQuestionId("obs", agentId));
}

/** A question the board can answer is named after its recorded call; any other one after its AI. */
function recordedQuestionId(agentId: AgentId, record: RecordedCalls | null, answerableOnBoard: boolean): QuestionId {
  const call = answerableOnBoard ? (record?.waitingCall ?? null) : null;
  return call !== null ? makeRecordCardId(agentId, call) : makeObservedQuestionId("obs", agentId);
}

/** All the board can say when neither the conversation nor the screen gave the question. */
function unrecognizedApproval(agent: AgentSummary): ApprovalQuestionDetail {
  return {
    toolName: agent.waitingKind === "answer" ? "question" : "permission",
    summary: agent.activity, command: null, inputPreview: null, suggestions: [],
  };
}

async function buildObservedAgentQuestion(
  agent: AgentSummary,
  projectName: string,
  questionNumber: number,
  ctx: BuildObservedContext,
): Promise<PendingQuestion> {
  const { boardService, conversationService, homeDir, logger } = ctx.collect;
  if (agent.waitingKind === "login") {
    return buildObservedLoginQuestion(agent, projectName, questionNumber, homeDir, ctx.readOnlyIds);
  }
  const extraction = await tryExtractFromConversation(
    conversationService, agent.id, logger, homeDir,
  );
  const recorded = extraction.ok ? extraction.extracted : null;
  const canPressKeys = isObservedAgentReachableForKeys(agent, boardService);
  const screen = recorded === null ? await readObservedScreen({ agent, boardService, homeDir, canPressKeys }) : NO_OBSERVED_SCREEN;
  for (const cause of screen.failures) logExtractFailure(logger, agent.id, "screen", cause, homeDir);
  const { card, fallback: fallbackScreen } = screen;
  const extracted: ExtractedObservedQuestion | null = card === null ? recorded : { kind: "ask_user", askUser: card.detail };
  const record = extraction.ok ? extraction.record : null;
  noteRecord(ctx, agent.id, record, canPressKeys);
  const answerableOnBoard = canAnswerObservedExtraction(agent, boardService, extracted);
  const id = card?.id ?? recordedQuestionId(agent.id, record, answerableOnBoard);
  if (card !== null) ctx.screenCards.set(id, card.source);
  if (!answerableOnBoard) ctx.readOnlyIds.set(id, "observed_terminal_only");
  const base = {
    id, questionNumber, source: "observed" as const, answerableOnBoard,
    agentId: agent.id, ...questionAgentNameProps(questionAgentNameFields(agent)), provider: agent.provider,
    machineCode: agent.machineCode, machineLabel: agent.machineLabel,
    projectId: agent.projectId, projectName, isWorkerRole: false, askedAt: agent.statusSince,
    ...(fallbackScreen !== null ? { observedFallbackScreen: fallbackScreen } : {}),
  };
  const built: PendingQuestion = extracted?.kind === "ask_user"
    ? { ...base, kind: "ask_user", askUser: normalizeObservedAskDetail(extracted.askUser) }
    : { ...base, kind: "approval", approval: extracted?.approval ?? unrecognizedApproval(agent) };
  if (answerableOnBoard) ctx.answerableById.set(id, built);
  return built;
}

export async function collectObservedQuestions(
  params: CollectObservedQuestionsParams,
): Promise<CollectedObservedQuestions> {
  const items: PendingQuestion[] = [];
  const readOnlyIds = new Map<QuestionId, ObservedReadOnlyReason>();
  const answerableById = new Map<QuestionId, PendingQuestion>();
  const extractionUnavailableIds = new Set<QuestionId>();
  const screenCards = new Map<QuestionId, ScreenAskCardSource>();
  const records = new Map<AgentId, RecordedCalls>();
  const ctx: BuildObservedContext = { collect: params, readOnlyIds, answerableById, extractionUnavailableIds, screenCards, records };
  let nextSeq = params.startingQuestionNumber;

  for (const project of params.boardService.listAgents({ kind: "owner" }).projects) {
    for (const agent of project.agents) {
      if (agent.status !== "waiting" || params.agentsWithActiveHook.has(agent.id)) continue;
      if (params.onlyAgentId !== undefined && agent.id !== params.onlyAgentId) continue;
      items.push(await buildObservedAgentQuestion(agent, project.name, nextSeq, ctx));
      nextSeq += 1;
    }
  }

  for (const machine of params.onlyAgentId === undefined ? params.boardService.listMachineStates() : []) {
    if (machine.state !== "needs_login") continue;
    const id = makeObservedQuestionId("login", `machine_${machine.machineCode}`);
    readOnlyIds.set(id, "login_on_machine");
    items.push({
      id, questionNumber: nextSeq, source: "observed", answerableOnBoard: false, kind: "login",
      agentId: null, agentName: null, provider: null, machineCode: machine.machineCode,
      machineLabel: machine.hcMachineName, projectId: null, projectName: null,
      isWorkerRole: false, askedAt: params.nowIso, login: { scope: "machine", reason: null },
    });
    nextSeq += 1;
  }

  return { items, readOnlyIds, answerableById, extractionUnavailableIds, screenCards, records };
}
