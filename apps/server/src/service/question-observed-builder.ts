import {
  hasUnscrubbedHomePath,
  isAgentMachineReachable,
  type AgentId,
  type AgentSummary,
  type ApprovalQuestionDetail,
  type AskUserQuestionDetail,
  type PendingQuestion,
  type QuestionId,
} from "@orca-board/contract";
import type { ExtractedObservedQuestion } from "../adapters/observed-question-extractor.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { scrubHomePaths } from "../adapters/path-scrubber.ts";
import type { BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import { questionAgentNameFields, questionAgentNameProps } from "./question-agent-name.ts";
import { makeObservedQuestionId } from "./question-helpers.ts";
import type { ScreenAskCardSource } from "./questions/ask-card-answer.ts";
import {
  extractObservedAgentRecord,
  logObservedExtractFailure,
  type ObservedRecordExtraction,
} from "./questions/observed-record-read.ts";
import type { HerdrTerminal, ScreenReadLane } from "../adapters/herdr-types.ts";
import {
  NO_OBSERVED_SCREEN,
  readObservedScreen,
  type ObservedScreenReadContext,
  type ObservedSlowScreenReads,
} from "./questions/observed-screen-read.ts";
import { makeRecordCardId, type RecordedCalls } from "./questions/question-occurrence.ts";
import {
  isClaudeScreenOnlyApprovalTool,
  makeScreenApprovalStopToken,
  readClaudeScreenApprovalCard,
  shouldUseClaudeScreenApproval,
  type ScreenApprovalCardSource,
} from "./questions/screen-approval-card.ts";
import type { ObservedReadOnlyReason } from "./question-caller-meta.ts";

export type { ObservedReadOnlyReason };

export interface SlowScreenReadsPort {
  readonly store: ObservedSlowScreenReads;
  readonly isCurrentStop: (agentId: AgentId, stopToken: string) => boolean;
  readonly onLateReady: (agentId: AgentId) => void;
  readonly onLateError?: (agentId: AgentId, err: unknown) => void;
}

/** A board pull, which leaves a slow terminal behind, or reads that wait in the queue they name. */
export type ObservedScreenReads =
  | { readonly slowScreenReads: SlowScreenReadsPort }
  | { readonly screenLane: ScreenReadLane };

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
  /** What the screens are read for. */
  readonly screenReads: ObservedScreenReads;
}

export interface CollectedObservedQuestions {
  readonly items: readonly PendingQuestion[];
  readonly readOnlyIds: ReadonlyMap<QuestionId, ObservedReadOnlyReason>;
  readonly answerableById: ReadonlyMap<QuestionId, PendingQuestion>;
  readonly extractionUnavailableIds?: ReadonlySet<QuestionId>;
  /** AskUserQuestion cards read from the terminal screen because the conversation does not hold them. */
  readonly screenCards?: ReadonlyMap<QuestionId, ScreenAskCardSource>;
  /** Hand-started Claude Bash / Edit / Write approval cards recognized from the terminal screen. */
  readonly screenApprovalCards?: ReadonlyMap<QuestionId, ScreenApprovalCardSource>;
  /** Reachable Claude screen-approval agents whose screen read returned `unreadable`, keyed by agentId to stop token. */
  readonly unreadableScreenApprovals?: ReadonlyMap<AgentId, string>;
  /** What each conversation says about its calls; an AI whose conversation could not be read is missing. */
  readonly records?: ReadonlyMap<AgentId, RecordedCalls>;
}

const URL_OR_TOKEN_PATTERN = /\b[a-z][a-z0-9+.-]{1,15}:\/\/|\b(?:token|code|secret|state|nonce)=[^\s&]+/iu;

function sanitizeLoginReason(raw: string | null, homeDir?: string): string | null {
  if (raw === null || URL_OR_TOKEN_PATTERN.test(raw)) return null;
  const cleaned = scrubHomePaths(raw, homeDir).replace(/\s+/gu, " ").trim();
  return cleaned.length === 0 || hasUnscrubbedHomePath(cleaned) ? null : cleaned.slice(0, 200);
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
  return { items: detail.items.map((item) => ({ ...item, allowFreeText: false })) };
}

function isObservedAgentReachableForKeys(agent: AgentSummary, boardService: BoardService): boolean {
  if (!isAgentMachineReachable(agent) || agent.terminalId.trim().length === 0) return false;
  const runtime = boardService.getAgentRuntime(agent.id);
  return runtime !== null && runtime.hcAddress !== null && runtime.machineInfo.machineConnected;
}

function canAnswerObservedExtraction(
  agent: AgentSummary,
  boardService: BoardService,
  extracted: ExtractedObservedQuestion | null,
): boolean {
  if (extracted === null || !isObservedAgentReachableForKeys(agent, boardService)) return false;
  if (extracted.kind === "ask_user") {
    if (agent.provider === "agy") return false;
    return extracted.askUser.items.length === 1 && (extracted.askUser.items[0]?.options.length ?? 0) > 0;
  }
  return hasVerifiableApprovalTarget(extracted.approval);
}

interface BuildObservedContext {
  readonly collect: CollectObservedQuestionsParams;
  readonly readOnlyIds: Map<QuestionId, ObservedReadOnlyReason>;
  readonly answerableById: Map<QuestionId, PendingQuestion>;
  readonly extractionUnavailableIds: Set<QuestionId>;
  readonly screenCards: Map<QuestionId, ScreenAskCardSource>;
  readonly screenApprovalCards: Map<QuestionId, ScreenApprovalCardSource>;
  readonly unreadableScreenApprovals: Map<AgentId, string>;
  readonly records: Map<AgentId, RecordedCalls>;
}

function noteRecord(ctx: BuildObservedContext, agentId: AgentId, record: RecordedCalls | null, canPressKeys: boolean): void {
  if (record !== null) ctx.records.set(agentId, record);
  else if (canPressKeys) ctx.extractionUnavailableIds.add(makeObservedQuestionId("obs", agentId));
}

function recordedQuestionId(agentId: AgentId, record: RecordedCalls | null, answerableOnBoard: boolean): QuestionId {
  const call = answerableOnBoard ? (record?.waitingCall ?? null) : null;
  return call !== null ? makeRecordCardId(agentId, call) : makeObservedQuestionId("obs", agentId);
}

function unrecognizedApproval(agent: AgentSummary, screenUnavailable: boolean): ApprovalQuestionDetail {
  return {
    toolName: agent.waitingKind === "answer" ? "question" : "permission",
    // The summary of an unread screen says why the card cannot be answered; what the AI said moves along.
    summary: screenUnavailable ? "screen-unavailable" : agent.activity,
    inputPreview: screenUnavailable ? agent.activity : null,
    command: null, suggestions: [],
  };
}

function buildPendingQuestionShell(
  agent: AgentSummary,
  projectName: string,
  questionNumber: number,
  id: QuestionId,
  answerableOnBoard: boolean,
  fallbackScreen: string | null,
) {
  return {
    id, questionNumber, source: "observed" as const, answerableOnBoard,
    agentId: agent.id, ...questionAgentNameProps(questionAgentNameFields(agent)), provider: agent.provider,
    machineCode: agent.machineCode, machineLabel: agent.machineLabel,
    projectId: agent.projectId, projectName, isWorkerRole: false, askedAt: agent.statusSince,
    ...(fallbackScreen !== null ? { observedFallbackScreen: fallbackScreen } : {}),
  };
}

function makeScreenReadContext(
  agent: AgentSummary,
  terminal: HerdrTerminal | null,
  screenReads: ObservedScreenReads,
): ObservedScreenReadContext {
  if ("screenLane" in screenReads) return { lane: screenReads.screenLane };
  const { slowScreenReads } = screenReads;
  const stopToken = makeScreenApprovalStopToken(agent, terminal);
  return {
    agentId: agent.id,
    stopToken,
    slowReads: slowScreenReads.store,
    leaveAtMs: slowScreenReads.store.leaveAtMs(),
    isCurrentStop: () => slowScreenReads.isCurrentStop(agent.id, stopToken),
    onLateReady: slowScreenReads.onLateReady,
    ...(slowScreenReads.onLateError !== undefined ? { onLateError: slowScreenReads.onLateError } : {}),
  };
}

async function buildClaudeScreenApprovalQuestion(
  agent: AgentSummary,
  projectName: string,
  questionNumber: number,
  canPressKeys: boolean,
  extraction: ObservedRecordExtraction,
  readContext: ObservedScreenReadContext,
  ctx: BuildObservedContext,
): Promise<PendingQuestion> {
  const { boardService, homeDir, logger } = ctx.collect;
  noteRecord(ctx, agent.id, extraction.record, canPressKeys);
  const outcome = await readClaudeScreenApprovalCard({
    agent, boardService, homeDir, canPressKeys,
    recordAvailable: extraction.recordAvailable,
    blocks: extraction.blocks, hasMoreOlder: extraction.hasMoreOlder, fullInputs: extraction.fullInputs,
    readContext,
  });
  if (!outcome.answerable) {
    logger?.warn("observed_approval_box_unrecognized", { agentId: agent.id, reason: outcome.reason });
    if (canPressKeys && outcome.reason === "unreadable") {
      const terminal = boardService.getAgentRuntime(agent.id)?.terminal ?? null;
      ctx.unreadableScreenApprovals.set(agent.id, makeScreenApprovalStopToken(agent, terminal));
    }
    const id = makeObservedQuestionId("obs", agent.id);
    ctx.readOnlyIds.set(id, "observed_terminal_only");
    const base = buildPendingQuestionShell(agent, projectName, questionNumber, id, false, outcome.fallbackScreen);
    return { ...base, kind: "approval", approval: outcome.detail };
  }
  ctx.screenApprovalCards.set(outcome.id, outcome.source);
  const base = buildPendingQuestionShell(agent, projectName, questionNumber, outcome.id, true, null);
  const built: PendingQuestion = { ...base, kind: "approval", approval: outcome.detail };
  ctx.answerableById.set(outcome.id, built);
  return built;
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
  const extraction = await extractObservedAgentRecord({ conversationService, agentId: agent.id, logger, homeDir });
  const rawRecorded = extraction.ok ? extraction.extracted : null;
  const canPressKeys = isObservedAgentReachableForKeys(agent, boardService);
  const terminal = boardService.getAgentRuntime(agent.id)?.terminal ?? null;
  const readContext = makeScreenReadContext(agent, terminal, ctx.collect.screenReads);
  if (shouldUseClaudeScreenApproval(agent, terminal, rawRecorded)) {
    return buildClaudeScreenApprovalQuestion(agent, projectName, questionNumber, canPressKeys, extraction, readContext, ctx);
  }
  const recorded =
    agent.provider === "claude_code" &&
    rawRecorded?.kind === "approval" &&
    isClaudeScreenOnlyApprovalTool(rawRecorded.approval.toolName)
      ? null
      : rawRecorded;
  const screen = recorded === null
    ? await readObservedScreen({ agent, boardService, homeDir, canPressKeys, readContext })
    : NO_OBSERVED_SCREEN;
  for (const cause of screen.failures) logObservedExtractFailure(logger, agent.id, "screen", cause, homeDir);
  const { card, fallback: fallbackScreen } = screen;
  const extracted: ExtractedObservedQuestion | null = card === null ? recorded : { kind: "ask_user", askUser: card.detail };
  const record = extraction.ok ? extraction.record : null;
  noteRecord(ctx, agent.id, record, canPressKeys);
  const answerableOnBoard = canAnswerObservedExtraction(agent, boardService, extracted);
  const id = card?.id ?? recordedQuestionId(agent.id, record, answerableOnBoard);
  if (card !== null) ctx.screenCards.set(id, card.source);
  if (!answerableOnBoard) ctx.readOnlyIds.set(id, "observed_terminal_only");
  const base = buildPendingQuestionShell(agent, projectName, questionNumber, id, answerableOnBoard, fallbackScreen);
  const built: PendingQuestion = extracted?.kind === "ask_user"
    ? { ...base, kind: "ask_user", askUser: normalizeObservedAskDetail(extracted.askUser) }
    : { ...base, kind: "approval", approval: extracted?.approval ?? unrecognizedApproval(agent, screen.unavailable) };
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
  const screenApprovalCards = new Map<QuestionId, ScreenApprovalCardSource>();
  const unreadableScreenApprovals = new Map<AgentId, string>();
  const records = new Map<AgentId, RecordedCalls>();
  const ctx: BuildObservedContext = {
    collect: params, readOnlyIds, answerableById, extractionUnavailableIds,
    screenCards, screenApprovalCards, unreadableScreenApprovals, records,
  };
  let nextSeq = params.startingQuestionNumber;

  const targets: { readonly agent: AgentSummary; readonly projectName: string; readonly questionNumber: number }[] = [];
  for (const project of params.boardService.listAgents({ kind: "owner" }).projects) {
    for (const agent of project.agents) {
      if (agent.status !== "waiting" || params.agentsWithActiveHook.has(agent.id)) continue;
      if (params.onlyAgentId !== undefined && agent.id !== params.onlyAgentId) continue;
      targets.push({ agent, projectName: project.name, questionNumber: nextSeq });
      nextSeq += 1;
    }
  }
  items.push(
    ...(await Promise.all(
      targets.map((target) => buildObservedAgentQuestion(target.agent, target.projectName, target.questionNumber, ctx)),
    )),
  );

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

  return {
    items, readOnlyIds, answerableById, extractionUnavailableIds,
    screenCards, screenApprovalCards, unreadableScreenApprovals, records,
  };
}
