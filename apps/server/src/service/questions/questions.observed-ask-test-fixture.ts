import {
  AgentIdSchema, ConversationSessionIdSchema, LOCAL_MACHINE_CODE, ProjectIdSchema, TerminalIdSchema,
  type AgentSummary, type ConversationBlock, type PendingQuestion, type Segment5BoardEvent, type SubmitQuestionAnswerPayload,
} from "@orca-board/contract";
import { extractToolSummary } from "../../adapters/block-sanitizer.ts";
import { HerdrTerminalSchema, type HerdrStatus, type HerdrTerminal } from "../../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../../adapters/logger.ts";
import { createSqliteStore } from "../../adapters/sqlite-store.ts";
import type { AgentLifecycleListener, BoardService } from "../board-service.ts";
import type { ConversationService } from "../conversation-service.ts";
import type { AnswerQuestionResult, QuestionService } from "../question-caller-meta.ts";
import { createQuestionService } from "../question-service.ts";
import { RecordedClaudeTerminal } from "./questions.claude-terminal-test-fixture.ts";

// The real question service in memory, in front of one hand-started Claude Code that waits for its owner.

const AGENT_ID = AgentIdSchema.parse("m1:t1");
const TERMINAL_ID = TerminalIdSchema.parse("m1:t1");
const SESSION_ID = ConversationSessionIdSchema.parse("sess-hand-started");
const SERVER_TIME = "2026-12-23T09:20:00.000Z";
const FIRST_ASKED_AT = "2026-12-23T09:16:12.000Z";
const DEFAULT_HOME_DIR = "/home/dev";
const BOARD_AUTH = { identity: { kind: "owner" as const }, origin: "board_device" as const, boundAgentId: null };

export type ObservedCheckStep = "record" | "status" | "screen" | "keys";

interface LiveTerminalStatusPatch {
  readonly state?: HerdrStatus["state"];
  readonly kind?: string | null;
  readonly statusText?: string | null;
  readonly statusMs?: number;
}

interface PromptStatusPatch {
  readonly statusText?: string | null;
  readonly statusMs?: number;
  readonly waitingKind?: "answer" | "approval";
}

export interface AskTruth {
  readonly question: string;
  readonly labels: readonly string[];
}

export interface ObservedAskSetup {
  readonly screens: readonly string[];
  /** What Claude's status line says about the card; herdr-core reports it and the board shows it as the activity. */
  readonly statusText: string;
  readonly statusMsg?: string | null;
  readonly statusState?: HerdrStatus["state"];
  readonly statusKind?: string | null;
  readonly statusMs?: number;
  readonly cwd?: string;
  readonly waitingKind?: "answer" | "approval";
  readonly recordedInput?: Readonly<Record<string, unknown>>;
  readonly recordedCommand?: { readonly command: string; readonly description: string };
  readonly conversation?: (board: BoardService) => ConversationService;
  readonly terminalNow?: () => HerdrTerminal | null;
  readonly homeDir?: string;
  readonly logger?: ServerLogger;
  readonly onStep?: (step: ObservedCheckStep) => void;
  readonly onReadScreen?: (content: string, readCount: number) => Promise<void> | void;
  readonly onReadLiveTerminal?: (current: HerdrTerminal) => HerdrTerminal;
  readonly onAfterKeys?: () => void;
  readonly onQuestionsChanged?: () => void;
}

export interface ObservedAsk {
  readonly terminal: RecordedClaudeTerminal;
  cutReadsShort(): void;
  failScreenReads(): void;
  setLiveStatus(patch: LiveTerminalStatusPatch): void;
  setPromptStatus(patch: PromptStatusPatch): void;
  leaveWaiting(status?: "working" | "idle" | "error"): void;
  registerHookApproval(): void;
  waitAgain(askedAt: string): void;
  waitAgainUnnoticed(askedAt: string): void;
  list(): Promise<PendingQuestion | null>;
  listAll(): Promise<readonly PendingQuestion[]>;
  answer(questionId: string, answer: SubmitQuestionAnswerPayload): Promise<AnswerQuestionResult>;
  close(): void;
}

export function askStatusText(truth: AskTruth): string {
  return `answer: ${truth.question.replace(/\s+/gu, " ")} (${truth.labels.join(" · ")})`;
}

function runningCall({ recordedInput, recordedCommand }: ObservedAskSetup): readonly ConversationBlock[] {
  if (recordedInput !== undefined) return [runningBlock("AskUserQuestion", null, recordedInput)];
  if (recordedCommand === undefined) return [];
  return [runningBlock("Bash", extractToolSummary({ ...recordedCommand }), { ...recordedCommand })];
}

async function* noEvents(): AsyncGenerator<Segment5BoardEvent, void, void> {
  await Promise.resolve();
  yield* [];
}

function runningBlock(toolName: string, summary: string | null, input: Readonly<Record<string, unknown>>): ConversationBlock {
  return {
    id: "b1", sessionId: SESSION_ID, kind: "tool_call", timestamp: FIRST_ASKED_AT, toolCallId: "toolu_ask",
    toolName, status: "running", summary, inputPreview: JSON.stringify(input), inputTruncated: false,
    inputOutputId: null, fileDiff: null, outputPreview: null, outputTruncated: false, outputTotalBytes: null, outputId: null,
  };
}

export function conversationHolding(blocks: readonly ConversationBlock[], onStep?: (step: ObservedCheckStep) => void): ConversationService {
  const missing = { ok: false as const, code: "AGENT_NOT_FOUND" as const, agentId: AGENT_ID };
  return {
    getConversation: () => {
      onStep?.("record");
      return Promise.resolve({
        ok: true,
        output: {
          agentId: AGENT_ID, serverTime: SERVER_TIME, mode: "conversation", sessionId: SESSION_ID, isCurrentSession: true,
          hasPreviousSessions: false, conversationSeq: 1, hasMoreOlder: false, olderCursor: null, blocks: [...blocks],
        },
      });
    },
    listSessions: () => Promise.resolve(missing),
    getOutput: () => Promise.resolve(missing),
    subscribeConversation: () => missing,
    capturePreSendWatermark: () => Promise.resolve({ sessionId: null, byteOffset: null, liveSessionVanished: false, remoteForegroundDead: false }),
    registerPendingOutboundMessage: () => undefined,
    untrackOutboundMessage: () => undefined,
    nudgeAfterSend: () => undefined,
    trackOutboundMessage: () => undefined,
    close: () => undefined,
  };
}

/** The same conversation service with only the reading of the conversation replaced. */
export function withConversationRead(inner: ConversationService, getConversation: ConversationService["getConversation"]): ConversationService {
  return {
    getConversation,
    listSessions: (identity, agentId) => inner.listSessions(identity, agentId),
    getOutput: (identity, input) => inner.getOutput(identity, input),
    ...(inner.getCurrentSessionId !== undefined
      ? { getCurrentSessionId: (agentId) => inner.getCurrentSessionId?.(agentId) ?? null }
      : {}),
    subscribeConversation: (agentId, afterSeq, signal) => inner.subscribeConversation(agentId, afterSeq, signal),
    capturePreSendWatermark: (agentId) => inner.capturePreSendWatermark(agentId),
    registerPendingOutboundMessage: (params) => { inner.registerPendingOutboundMessage(params); },
    untrackOutboundMessage: (agentId, messageId) => { inner.untrackOutboundMessage(agentId, messageId); },
    nudgeAfterSend: (agentId, preSendSessionId) => { inner.nudgeAfterSend(agentId, preSendSessionId); },
    trackOutboundMessage: (params) => { inner.trackOutboundMessage(params); },
    close: () => { inner.close(); },
  };
}

function wrapConversationStep(inner: ConversationService, onStep?: (step: ObservedCheckStep) => void): ConversationService {
  if (onStep === undefined) return inner;
  return withConversationRead(inner, (identity, input) => { onStep("record"); return inner.getConversation(identity, input); });
}

interface TerminalState {
  agentStatus: AgentSummary["status"];
  waitingKind: "answer" | "approval";
  statusSince: string;
  boardKind: string | null;
  boardStatusText: string | null;
  boardStatusMs: number;
  liveState: HerdrStatus["state"];
  liveKind: string | null;
  liveMsg: string | null;
  liveStatusMs: number;
  cutShort: boolean;
  screenReadFailed: boolean;
}

function resolveStatusKind(setup: ObservedAskSetup): string | null {
  if (setup.statusKind !== undefined) return setup.statusKind;
  return (setup.waitingKind ?? "answer") === "approval" ? "permission" : "question";
}

function buildHerdrTerminal(setup: ObservedAskSetup, status: HerdrStatus, statusMs: number): HerdrTerminal {
  const cwd = setup.cwd ?? `${setup.homeDir ?? DEFAULT_HOME_DIR}/demo-repo`;
  const custom = setup.terminalNow?.() ?? null;
  if (custom !== null) return { ...custom, status: custom.status ?? status, status_ms: custom.status_ms ?? statusMs };
  return HerdrTerminalSchema.parse({
    address: "t1", name: "hand-started", argv: ["claude"], cwd, state: "live", created_ms: 0, pid: 4242,
    reported: true, turn: 1, status, status_ms: statusMs, foreground: { pid: 4243, name: "claude", argv: ["claude"], cwd },
  });
}

function statusFrom(state: HerdrStatus["state"], kind: string | null, msg: string | null): HerdrStatus {
  return { state, app: "claude-code", kind, ...(msg !== null ? { msg } : {}) };
}

function boardOver(
  setup: ObservedAskSetup,
  terminal: RecordedClaudeTerminal,
  state: TerminalState,
  listeners: Set<AgentLifecycleListener>,
): BoardService {
  const project = { kind: "local" as const, id: ProjectIdSchema.parse("local:m1:0123456789abcdef"), machineCode: LOCAL_MACHINE_CODE, name: "demo-repo" };
  const summary = (): AgentSummary => {
    const base = {
      id: AGENT_ID,
      terminalId: TERMINAL_ID,
      machineCode: LOCAL_MACHINE_CODE,
      machineLabel: null,
      projectId: project.id,
      name: "hand-started",
      parentTerminalId: null,
      roleLabel: null,
      groupLabel: null,
      provider: "claude_code" as const,
      statusSince: state.statusSince,
      activity: state.boardStatusText,
      turnSeq: 1,
    };
    return state.agentStatus === "waiting"
      ? { ...base, status: "waiting", waitingKind: state.waitingKind }
      : { ...base, status: state.agentStatus, waitingKind: null };
  };
  const machineInfo = { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true };
  let screenReadCount = 0;
  return {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    listAgents: () => ({ serverTime: SERVER_TIME, latestSeq: 1, projects: [{ ...project, agents: [summary()] }] }),
    markAgentRead: () => ({ ok: false, code: "AGENT_NOT_FOUND" }),
    subscribeEvents: noEvents,
    listMachineStates: () => [],
    pollMachinesOnce: () => Promise.resolve(),
    pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: () => ({
      summary: summary(), project, hcAddress: "t1", machineInfo,
      terminal: buildHerdrTerminal(setup, statusFrom(setup.statusState ?? "blocked", state.boardKind, state.boardStatusText), state.boardStatusMs),
    }),
    getTerminalRuntime: () => null,
    notifyConversationUpdated: () => undefined,
    notifyQuestionsChanged: () => {
      setup.onQuestionsChanged?.();
    },
    onAgentLifecycleChange: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    readTerminalScreen: async (terminalId, lines) => {
      setup.onStep?.("screen");
      if (state.screenReadFailed) return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: LOCAL_MACHINE_CODE };
      screenReadCount += 1;
      const content = terminal.screen();
      const incomplete = state.cutShort || (lines ?? 0) > 0;
      if (setup.onReadScreen !== undefined) {
        await setup.onReadScreen(content, screenReadCount);
      }
      return {
        ok: true,
        output: {
          terminalId,
          serverTime: SERVER_TIME,
          cols: 120,
          rows: 40,
          content,
          incomplete,
          incompleteReason: incomplete ? "truncated" : null,
        },
      };
    },
    watchTerminalScreen: (terminalId) => Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId }),
  };
}

function makeInitialState(setup: ObservedAskSetup): TerminalState {
  const initialMs = setup.statusMs ?? Date.parse(FIRST_ASKED_AT);
  const initialMsg = setup.statusMsg !== undefined ? setup.statusMsg : setup.statusText;
  const kind = resolveStatusKind(setup);
  return {
    agentStatus: "waiting",
    waitingKind: setup.waitingKind ?? "answer", statusSince: new Date(initialMs).toISOString(),
    boardKind: kind, boardStatusText: initialMsg, boardStatusMs: initialMs,
    liveState: setup.statusState ?? "blocked", liveKind: kind, liveMsg: initialMsg, liveStatusMs: initialMs,
    cutShort: false, screenReadFailed: false,
  };
}

function applyLivePatch(state: TerminalState, patch: LiveTerminalStatusPatch): void {
  if (patch.state !== undefined) state.liveState = patch.state;
  if (patch.kind !== undefined) state.liveKind = patch.kind;
  if (patch.statusText !== undefined) state.liveMsg = patch.statusText;
  if (patch.statusMs !== undefined) state.liveStatusMs = patch.statusMs;
}

function applyPromptStatus(state: TerminalState, patch: PromptStatusPatch, fixedKind: string | null | undefined): void {
  if (patch.waitingKind !== undefined) {
    state.waitingKind = patch.waitingKind;
    if (fixedKind === undefined) {
      const nextKind = patch.waitingKind === "approval" ? "permission" : "question";
      state.boardKind = nextKind;
      state.liveKind = nextKind;
    }
  }
  if (patch.statusText !== undefined) {
    state.boardStatusText = patch.statusText;
    state.liveMsg = patch.statusText;
  }
  if (patch.statusMs !== undefined) {
    state.statusSince = new Date(patch.statusMs).toISOString();
    state.boardStatusMs = patch.statusMs;
    state.liveStatusMs = patch.statusMs;
  }
}

function registerStandaloneHookApproval(service: QuestionService): void {
  service.registerQuestion(
    { kind: "standalone_agent", agentId: AGENT_ID, machineCode: LOCAL_MACHINE_CODE },
    {
      source: "hook",
      kind: "approval",
      approval: {
        toolName: "Bash",
        summary: "hook",
        command: "ls",
        inputPreview: null,
        suggestions: [],
      },
    },
  );
}

export function observeHandStartedClaude(setup: ObservedAskSetup): ObservedAsk {
  const terminal = new RecordedClaudeTerminal(setup.screens);
  const state = makeInitialState(setup);
  const listeners = new Set<AgentLifecycleListener>();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const boardService = boardOver(setup, terminal, state, listeners);
  const rawConv = setup.conversation?.(boardService);
  const conversationService = rawConv !== undefined ? wrapConversationStep(rawConv, setup.onStep) : conversationHolding(runningCall(setup), setup.onStep);
  const service = createQuestionService({
    boardService, conversationService, homeDir: setup.homeDir ?? DEFAULT_HOME_DIR, store,
    logger: setup.logger ?? createNoopLogger(), now: () => new Date(SERVER_TIME),
    herdrDispatch: {
      sendToTerminal: () => Promise.reject(new Error("the board must not paste text into this terminal")),
      runTerminal: () => Promise.reject(new Error("the board must not start a terminal here")),
      getTerminal: () => {
        setup.onStep?.("status");
        try {
          const live = buildHerdrTerminal(setup, statusFrom(state.liveState, state.liveKind, state.liveMsg), state.liveStatusMs);
          return Promise.resolve(setup.onReadLiveTerminal !== undefined ? setup.onReadLiveTerminal(live) : live);
        } catch (err: unknown) {
          return Promise.reject(err instanceof Error ? err : new Error(String(err)));
        }
      },
      sendTerminalKeys: ({ keys }) => {
        setup.onStep?.("keys");
        for (const key of keys) terminal.press(key);
        setup.onAfterKeys?.();
        return Promise.resolve({ status: "working", turn: 2 });
      },
    },
  });
  const notify = (status: AgentSummary["status"]): void => {
    for (const listener of listeners) listener({ kind: "updated", agentId: AGENT_ID, status, statusSince: state.statusSince, turnSeq: 1 });
  };
  const setStopTime = (askedAt: string): void => {
    const ms = Date.parse(askedAt);
    state.statusSince = askedAt;
    state.boardStatusMs = ms;
    state.liveStatusMs = ms;
  };
  return {
    terminal,
    cutReadsShort: () => { state.cutShort = true; },
    failScreenReads: () => { state.screenReadFailed = true; },
    setLiveStatus: (patch) => { applyLivePatch(state, patch); },
    setPromptStatus: (patch) => { applyPromptStatus(state, patch, setup.statusKind); },
    leaveWaiting: (status = "working") => {
      state.agentStatus = status;
      notify(status);
    },
    registerHookApproval: () => {
      registerStandaloneHookApproval(service);
    },
    waitAgain: (askedAt) => {
      state.agentStatus = "working";
      notify("working");
      setStopTime(askedAt);
      state.agentStatus = "waiting";
      notify("waiting");
    },
    waitAgainUnnoticed: setStopTime,
    list: async () => (await service.listQuestions()).questions.find((question) => question.agentId === AGENT_ID) ?? null,
    listAll: async () => (await service.listQuestions()).questions,
    answer: (questionId, answer) => service.answerQuestion(BOARD_AUTH, { questionId, answer }),
    close: () => { service.close(); conversationService.close(); store.close(); },
  };
}
