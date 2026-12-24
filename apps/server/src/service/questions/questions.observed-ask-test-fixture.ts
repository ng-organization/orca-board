import {
  AgentIdSchema,
  ConversationSessionIdSchema,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  TerminalIdSchema,
  type AgentSummary,
  type ConversationBlock,
  type PendingQuestion,
  type Segment5BoardEvent,
  type SubmitQuestionAnswerPayload,
} from "@orca-board/contract";
import { extractToolSummary } from "../../adapters/block-sanitizer.ts";
import type { HerdrTerminal } from "../../adapters/herdr-types.ts";
import { createNoopLogger } from "../../adapters/logger.ts";
import { createSqliteStore } from "../../adapters/sqlite-store.ts";
import type { AgentLifecycleListener, BoardService } from "../board-service.ts";
import type { ConversationService } from "../conversation-service.ts";
import type { AnswerQuestionResult } from "../question-caller-meta.ts";
import { createQuestionService } from "../question-service.ts";
import { RecordedClaudeTerminal } from "./questions.claude-terminal-test-fixture.ts";

// The real question service in memory, in front of one hand-started Claude Code that waits for its owner. Its
// conversation file is found but holds no pending card (this Claude version writes the card only once it is answered),
// so the terminal screen is the only place the card shows. Screen reads follow the real herdr-core: a plain read is the
// complete screen; a read that also asks for history comes back marked incomplete, as measured on 2.1.356 terminals.

const AGENT_ID = AgentIdSchema.parse("m1:t1");
const TERMINAL_ID = TerminalIdSchema.parse("m1:t1");
const SESSION_ID = ConversationSessionIdSchema.parse("sess-hand-started");
const SERVER_TIME = "2026-12-23T09:20:00.000Z";
const FIRST_ASKED_AT = "2026-12-23T09:16:12.000Z";
const BOARD_AUTH = { identity: { kind: "owner" as const }, origin: "board_device" as const, boundAgentId: null };

export interface AskTruth {
  readonly question: string;
  readonly labels: readonly string[];
}

export interface ObservedAskSetup {
  readonly screens: readonly string[];
  /** What Claude's status line says about the card; herdr-core reports it and the board shows it as the activity. */
  readonly statusText: string;
  readonly waitingKind?: "answer" | "approval";
  /** Input of an AskUserQuestion call the conversation already holds as running (older Claude versions). */
  readonly recordedInput?: Readonly<Record<string, unknown>>;
  /** Input of a Bash call the conversation holds as running: the command the owner is asked to approve. */
  readonly recordedCommand?: { readonly command: string; readonly description: string };
  /** Replaces the conversation made from the two fields above, e.g. with the real reader over a record file. */
  readonly conversation?: (board: BoardService) => ConversationService;
  /** The terminal as herdr-core lists it, asked every time the board looks; none when left out. */
  readonly terminalNow?: () => HerdrTerminal | null;
  readonly homeDir?: string;
}

export interface ObservedAsk {
  readonly terminal: RecordedClaudeTerminal;
  /** Marks every screen read as cut short from now on. */
  cutReadsShort(): void;
  /** Claude took the answer and went on; later it stops again on whatever the terminal shows by then. */
  waitAgain(askedAt: string): void;
  /** Same as `waitAgain`, but the board has not been told yet: only a fresh look at the agent shows it. */
  waitAgainUnnoticed(askedAt: string): void;
  /** The one question the board lists for this Claude (`GET /questions`), or null when it lists none. */
  list(): Promise<PendingQuestion | null>;
  answer(questionId: string, answer: SubmitQuestionAnswerPayload): Promise<AnswerQuestionResult>;
  close(): void;
}

/** The status text Claude Code 2.1.356 reports while a card is open (always the first question of the call). */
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

function conversationHolding(blocks: readonly ConversationBlock[]): ConversationService {
  const missing = { ok: false as const, code: "AGENT_NOT_FOUND" as const, agentId: AGENT_ID };
  return {
    getConversation: () => Promise.resolve({
      ok: true,
      output: {
        agentId: AGENT_ID, serverTime: SERVER_TIME, mode: "conversation", sessionId: SESSION_ID, isCurrentSession: true,
        hasPreviousSessions: false, conversationSeq: 1, hasMoreOlder: false, olderCursor: null, blocks: [...blocks],
      },
    }),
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

interface TerminalState {
  statusSince: string;
  cutShort: boolean;
}

function boardOver(
  setup: ObservedAskSetup,
  terminal: RecordedClaudeTerminal,
  state: TerminalState,
  listeners: Set<AgentLifecycleListener>,
): BoardService {
  const project = { kind: "local" as const, id: ProjectIdSchema.parse("local:m1:0123456789abcdef"), machineCode: LOCAL_MACHINE_CODE, name: "demo-repo" };
  const summary = (): AgentSummary => ({
    id: AGENT_ID, terminalId: TERMINAL_ID, machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: project.id,
    name: "hand-started", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
    status: "waiting", waitingKind: setup.waitingKind ?? "answer", statusSince: state.statusSince, activity: setup.statusText, turnSeq: 1,
  });
  const machineInfo = { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true };
  return {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    listAgents: () => ({ serverTime: SERVER_TIME, latestSeq: 1, projects: [{ ...project, agents: [summary()] }] }),
    markAgentRead: () => ({ ok: false, code: "AGENT_NOT_FOUND" }),
    subscribeEvents: noEvents,
    listMachineStates: () => [],
    pollMachinesOnce: () => Promise.resolve(),
    pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: () => ({ summary: summary(), project, terminal: setup.terminalNow?.() ?? null, hcAddress: "t1", machineInfo }),
    getTerminalRuntime: () => null,
    notifyConversationUpdated: () => undefined,
    onAgentLifecycleChange: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    readTerminalScreen: (terminalId, lines) => {
      const incomplete = state.cutShort || (lines ?? 0) > 0;
      return Promise.resolve({
        ok: true,
        output: {
          terminalId, serverTime: SERVER_TIME, cols: 120, rows: 40, content: terminal.screen(),
          incomplete, incompleteReason: incomplete ? "truncated" : null,
        },
      });
    },
    watchTerminalScreen: (terminalId) => Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId }),
  };
}

export function observeHandStartedClaude(setup: ObservedAskSetup): ObservedAsk {
  const terminal = new RecordedClaudeTerminal(setup.screens);
  const state: TerminalState = { statusSince: FIRST_ASKED_AT, cutShort: false };
  const listeners = new Set<AgentLifecycleListener>();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const boardService = boardOver(setup, terminal, state, listeners);
  const conversationService = setup.conversation?.(boardService) ?? conversationHolding(runningCall(setup));
  const service = createQuestionService({
    boardService,
    conversationService,
    ...(setup.homeDir !== undefined ? { homeDir: setup.homeDir } : {}),
    herdrDispatch: {
      sendToTerminal: () => Promise.reject(new Error("the board must not paste text into this terminal")),
      runTerminal: () => Promise.reject(new Error("the board must not start a terminal here")),
      sendTerminalKeys: ({ keys }) => {
        for (const key of keys) terminal.press(key);
        return Promise.resolve({ status: "working", turn: 2 });
      },
    },
    store, logger: createNoopLogger(), now: () => new Date(SERVER_TIME),
  });
  const notify = (status: AgentSummary["status"]): void => {
    for (const listener of listeners) listener({ kind: "updated", agentId: AGENT_ID, status, statusSince: state.statusSince, turnSeq: 1 });
  };
  return {
    terminal,
    cutReadsShort: () => { state.cutShort = true; },
    waitAgain: (askedAt) => { notify("working"); state.statusSince = askedAt; notify("waiting"); },
    waitAgainUnnoticed: (askedAt) => { state.statusSince = askedAt; },
    list: async () => (await service.listQuestions()).questions.find((question) => question.agentId === AGENT_ID) ?? null,
    answer: (questionId, answer) => service.answerQuestion(BOARD_AUTH, { questionId, answer }),
    close: () => { service.close(); conversationService.close(); store.close(); },
  };
}
