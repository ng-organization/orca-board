import {
  MAX_OBSERVED_SCREEN_CHARS,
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
  type TerminalId,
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
import { findOfferableCard, makeScreenCardId, type ScreenAskCardSource } from "./questions/ask-card-answer.ts";

export type ObservedReadOnlyReason =
  | "observed_terminal_only"
  | "login_on_machine";

export interface CollectObservedQuestionsParams {
  readonly boardService: BoardService;
  readonly conversationService?: ConversationService;
  readonly homeDir?: string;
  readonly logger?: ServerLogger;
  readonly agentsWithActiveHook: ReadonlySet<AgentId>;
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
}

const URL_OR_TOKEN_PATTERN = /\b[a-z][a-z0-9+.-]{1,15}:\/\/|\b(?:token|code|secret|state|nonce)=[^\s&]+/iu;
const MAX_FULL_TOOL_INPUT_BYTES = 128 * 1024;
const MAX_FULL_TOOL_INPUT_PAGES = 4;

type ExtractionAttemptResult =
  | { readonly ok: true; readonly sessionAvailable: boolean; readonly extracted: ExtractedObservedQuestion | null }
  | { readonly ok: false; readonly cause: unknown };

type FallbackScreenReadResult =
  | { readonly ok: true; readonly content: string | null }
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
  if (conversationService === undefined) return { ok: true, sessionAvailable: false, extracted: null };
  try {
    const conv = await conversationService.getConversation({ kind: "owner" }, { agentId, limit: 20 });
    if (!conv.ok || conv.output.mode !== "conversation") return { ok: true, sessionAvailable: false, extracted: null };
    const fullInputs = await resolveTruncatedRunningInput(
      conversationService, agentId, conv.output.sessionId, conv.output.blocks,
    );
    const extracted = extractObservedQuestionFromBlocks(
      conv.output.blocks,
      (outputId) => fullInputs.get(outputId) ?? null,
    );
    return { ok: true, sessionAvailable: true, extracted };
  } catch (err: unknown) {
    logExtractFailure(logger, agentId, "conversation", err, homeDir);
    return { ok: false, cause: err };
  }
}

async function tryReadFallbackScreen(
  boardService: BoardService,
  agentId: AgentId,
  terminalId: TerminalId,
  logger: ServerLogger | undefined,
  homeDir: string | undefined,
): Promise<FallbackScreenReadResult> {
  try {
    const screen = await boardService.readTerminalScreen(terminalId, 60);
    if (!screen.ok || screen.output.content.trim().length === 0) return { ok: true, content: null };
    return {
      ok: true,
      content: scrubHomePaths(screen.output.content, homeDir).slice(0, MAX_OBSERVED_SCREEN_CHARS),
    };
  } catch (err: unknown) {
    logExtractFailure(logger, agentId, "screen", err, homeDir);
    return { ok: false, cause: err };
  }
}

interface BuildObservedContext {
  readonly collect: CollectObservedQuestionsParams;
  readonly readOnlyIds: Map<QuestionId, ObservedReadOnlyReason>;
  readonly answerableById: Map<QuestionId, PendingQuestion>;
  readonly extractionUnavailableIds: Set<QuestionId>;
  readonly screenCards: Map<QuestionId, ScreenAskCardSource>;
}

/** A plain read: asking for history as well makes herdr-core report the read as cut short. */
async function tryReadCardFromScreen(
  agent: AgentSummary,
  { boardService, homeDir, logger }: CollectObservedQuestionsParams,
): Promise<AskUserQuestionDetail | null> {
  if (agent.provider !== "claude_code" || agent.waitingKind !== "answer") return null;
  if (!isObservedAgentReachableForKeys(agent, boardService)) return null;
  try {
    const screen = await boardService.readTerminalScreen(agent.terminalId);
    if (!screen.ok || screen.output.incomplete) return null;
    const card = findOfferableCard(screen.output.content, agent.activity, homeDir);
    return card === null ? null : { items: [card.item] };
  } catch (err: unknown) {
    logExtractFailure(logger, agent.id, "screen", err, homeDir);
    return null;
  }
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
  const recordId = makeObservedQuestionId("obs", agent.id);
  const extraction = await tryExtractFromConversation(
    conversationService, agent.id, logger, homeDir,
  );
  const recorded = extraction.ok ? extraction.extracted : null;
  const screenCard = recorded === null ? await tryReadCardFromScreen(agent, ctx.collect) : null;
  const extracted: ExtractedObservedQuestion | null = screenCard === null ? recorded : { kind: "ask_user", askUser: screenCard };
  const cardItem = screenCard?.items[0];
  const id = cardItem === undefined ? recordId : makeScreenCardId(agent, cardItem);
  if (cardItem !== undefined) ctx.screenCards.set(id, { statusText: agent.activity });
  const sessionUnavailable = !extraction.ok || !extraction.sessionAvailable;
  let fallbackScreen: string | null = null;
  if (recorded === null && sessionUnavailable && isObservedAgentReachableForKeys(agent, boardService)) {
    ctx.extractionUnavailableIds.add(recordId);
  }
  if (extracted === null) {
    const screen = await tryReadFallbackScreen(boardService, agent.id, agent.terminalId, logger, homeDir);
    fallbackScreen = screen.ok ? screen.content : null;
  }
  const answerableOnBoard = canAnswerObservedExtraction(agent, boardService, extracted);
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
    : {
        ...base,
        kind: "approval",
        approval: extracted?.approval ?? {
          toolName: agent.waitingKind === "answer" ? "question" : "permission",
          summary: agent.activity, command: null, inputPreview: null, suggestions: [],
        },
      };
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
  const ctx: BuildObservedContext = { collect: params, readOnlyIds, answerableById, extractionUnavailableIds, screenCards };
  let nextSeq = params.startingQuestionNumber;

  for (const project of params.boardService.listAgents({ kind: "owner" }).projects) {
    for (const agent of project.agents) {
      if (agent.status !== "waiting" || params.agentsWithActiveHook.has(agent.id)) continue;
      items.push(await buildObservedAgentQuestion(agent, project.name, nextSeq, ctx));
      nextSeq += 1;
    }
  }

  for (const machine of params.boardService.listMachineStates()) {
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

  return { items, readOnlyIds, answerableById, extractionUnavailableIds, screenCards };
}
