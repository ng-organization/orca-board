import {
  AgentIdSchema,
  ConversationSessionIdSchema,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  QuestionIdSchema,
  TerminalIdSchema,
  type ConversationBlock,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import {
  createDefaultSanitizerContext,
  sanitizeLogFields,
} from "../adapters/log-sanitizer.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { ClaudeAskTerminal } from "../board-observed-claude-ask-1058-terminal-test-fixture.ts";
import type { BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import { collectObservedQuestions } from "./question-observed-builder.ts";
import { ObservedQuestionTracker } from "./question-observed-keys.ts";

const QUESTION_TEXT = "这次修复要合到哪个分支？";
const QUESTION_ID = QuestionIdSchema.parse("q:obs_m1_t1");
const PICK_PAYLOAD = {
  kind: "ask_user" as const,
  answers: [{ question: QUESTION_TEXT, selectedLabels: ["release-2026-12"] }],
};
const OPTIONS = [
  { label: "main（主干）", description: "直接合入主干" },
  { label: "release-2026-12", description: "发到发布分支" },
  { label: "先不合，开草稿 PR", description: "开草稿 PR" },
] as const;

interface HarnessState {
  statusSince: string;
  mode: "ok" | "ps_error" | "empty";
}

function emptyStream(): AsyncGenerator<Segment5BoardEvent, void, void> {
  return (async function* () {
    const empty: readonly Segment5BoardEvent[] = [];
    for (const ev of empty) yield ev;
    await Promise.resolve();
  })();
}

function makeTestBoardService(terminal: ClaudeAskTerminal, state: HarnessState): BoardService {
  const agentId = AgentIdSchema.parse("m1:t1");
  const termId = TerminalIdSchema.parse("m1:t1");
  const project = {
    kind: "local" as const,
    id: ProjectIdSchema.parse("local:m1:0123456789abcdef"),
    machineCode: LOCAL_MACHINE_CODE,
    name: "demo",
  };
  const buildSummary = () => ({
    id: agentId, terminalId: termId, machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: project.id,
    name: "manual-claude", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code" as const,
    status: "waiting" as const, waitingKind: "answer" as const, statusSince: state.statusSince, activity: "Claude has a question", turnSeq: 1,
  });
  return {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    listAgents: () => ({ serverTime: "2026-12-20T11:45:00.000Z", latestSeq: 1, projects: [{ ...project, agents: [buildSummary()] }] }),
    markAgentRead: () => ({ ok: false, code: "AGENT_NOT_FOUND" }),
    subscribeEvents: () => emptyStream(),
    listMachineStates: () => [],
    pollMachinesOnce: () => Promise.resolve(),
    pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: () => ({ summary: buildSummary(), project, terminal: null, hcAddress: "t1", machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true } }),
    getTerminalRuntime: () => null,
    notifyConversationUpdated: () => undefined,
    notifyQuestionsChanged: vi.fn(),
    onAgentLifecycleChange: () => () => undefined,
    readTerminalScreen: () => Promise.resolve({
      ok: true,
      output: { terminalId: termId, serverTime: "2026-12-20T11:45:00.000Z", cols: 120, rows: 40, content: terminal.render(), incomplete: false, incompleteReason: null },
    }),
    watchTerminalScreen: (id) => Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: id }),
  };
}

function makeTestConversationService(state: HarnessState): ConversationService {
  const agentId = AgentIdSchema.parse("m1:t1");
  const sessionId = ConversationSessionIdSchema.parse("sess-1058");
  const askBlock: ConversationBlock = {
    id: "b1", sessionId, kind: "tool_call", timestamp: "2026-12-20T11:40:03.000Z", toolCallId: "toolu_1058",
    toolName: "AskUserQuestion", status: "running", summary: null,
    inputPreview: JSON.stringify({ questions: [{ question: QUESTION_TEXT, header: "目标分支", multiSelect: false, options: OPTIONS }] }),
    inputTruncated: false, inputOutputId: null, fileDiff: null, outputPreview: null, outputTruncated: false, outputTotalBytes: null, outputId: null,
  };
  return {
    getConversation: () => {
      if (state.mode === "ps_error") return Promise.reject(new Error("ps -eo pid=,ppid=,comm= timed out"));
      if (state.mode === "empty") {
        return Promise.resolve({ ok: true, output: { agentId, serverTime: "2026-12-20T11:45:00.000Z", conversationSeq: 0, hasPreviousSessions: false, mode: "empty", sessionId: null, isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false } });
      }
      return Promise.resolve({ ok: true, output: { agentId, serverTime: "2026-12-20T11:45:00.000Z", conversationSeq: 1, hasPreviousSessions: false, mode: "conversation", sessionId, isCurrentSession: true, blocks: [askBlock], olderCursor: null, hasMoreOlder: false } });
    },
    listSessions: () => Promise.resolve({ ok: true, output: { agentId, serverTime: "2026-12-20T11:45:00.000Z", currentSessionId: null, sessions: [] } }),
    getOutput: () => Promise.resolve({ ok: false, code: "CONVERSATION_OUTPUT_NOT_FOUND", agentId, outputId: "out-0" }),
    subscribeConversation: () => ({ ok: false, code: "AGENT_NOT_FOUND", agentId }),
    capturePreSendWatermark: () => Promise.resolve({ sessionId: null, byteOffset: null, liveSessionVanished: false, remoteForegroundDead: false }),
    registerPendingOutboundMessage: () => undefined,
    untrackOutboundMessage: () => undefined,
    nudgeAfterSend: () => undefined,
    trackOutboundMessage: () => undefined,
    close: () => undefined,
  };
}

function createHarness() {
  const terminal = new ClaudeAskTerminal({
    transcript: ["❯ 修一下 nightly", "", "⏺ 已修好，请确认目标分支。"],
    header: "目标分支", question: QUESTION_TEXT, options: OPTIONS, multiSelect: false, cursor: 4,
  });
  const state: HarnessState = { statusSince: "2026-12-20T11:40:30.000Z", mode: "ok" };
  const boardService = makeTestBoardService(terminal, state);
  const conversationService = makeTestConversationService(state);
  const ops: Array<{ readonly action: string; readonly fields: Readonly<Record<string, unknown>> }> = [];
  const warns: Array<{ readonly event: string; readonly fields: Readonly<Record<string, unknown>> }> = [];
  const logger: ServerLogger = {
    ...createNoopLogger(),
    operation: (action, fields) => {
      ops.push({ action, fields: sanitizeLogFields(fields ?? {}, createDefaultSanitizerContext()) });
    },
    warn: (event, fields) => {
      warns.push({ event, fields: sanitizeLogFields(fields ?? {}, createDefaultSanitizerContext()) });
    },
  };
  const tracker = new ObservedQuestionTracker();
  const collect = async () => tracker.applyCollected(await collectObservedQuestions({
    boardService, conversationService, logger, agentsWithActiveHook: new Set(), startingQuestionNumber: 10001, nowIso: "2026-12-20T11:45:00.000Z",
  }));
  return { terminal, state, boardService, ops, warns, logger, tracker, collect };
}

it("#1058 rejects uncached ps_error answer without pressing keys and records sanitized operation logs for pre/post-key failures", async () => {
  const h = createHarness();
  h.state.mode = "ps_error";
  const noopSend = vi.fn(() => Promise.resolve({ status: "working", turn: 2 }));
  const dispatch = (sendTerminalKeys: typeof noopSend) => ({
    sendToTerminal: vi.fn(), runTerminal: vi.fn(), sendTerminalKeys,
  });
  const answerWith = (send: typeof noopSend) => h.tracker.answer({
    questionId: QUESTION_ID, payload: PICK_PAYLOAD, boardService: h.boardService,
    herdrDispatch: dispatch(send), logger: h.logger, now: () => new Date("2026-12-20T11:45:00.000Z"),
    countPendingInMemory: () => 0, ensureCollectedOnce: async () => { await h.collect(); }, sleep: () => Promise.resolve(),
  });

  expect(await answerWith(noopSend)).toMatchObject({ ok: false, code: "QUESTION_NOT_ANSWERABLE_ON_BOARD", reason: "observed_terminal_only" });
  expect(noopSend).not.toHaveBeenCalled();
  expect(h.ops.at(-1)).toEqual({
    action: "observed_question_answer_failed",
    fields: { questionId: "q:obs_m1_t1", agentId: "m1:t1", errorCode: "QUESTION_NOT_ANSWERABLE_ON_BOARD", reason: "observed_terminal_only", keysSent: false },
  });
  expect(h.warns.at(-1)).toMatchObject({
    event: "observed_question_extract_failed",
    fields: { agentId: "m1:t1", stage: "conversation", reason: "ps -eo pid=,ppid=,comm= timed out" },
  });

  h.state.mode = "ok";
  await h.collect();
  h.terminal.drawCursor("none");
  expect(await answerWith(noopSend)).toMatchObject({ ok: false, code: "OBSERVED_SCREEN_MISMATCH", reason: "cursor_not_found" });
  expect(h.ops.at(-1)?.fields).toMatchObject({ questionId: "q:obs_m1_t1", reason: "cursor_not_found", keysSent: false });

  h.terminal.drawCursor("one");
  const frozenSend = vi.fn(() => Promise.resolve({ status: "blocked", turn: 2 }));
  expect(await answerWith(frozenSend)).toMatchObject({ ok: false, code: "OBSERVED_SCREEN_MISMATCH", reason: "screen_unchanged_after_keys" });
  expect(h.ops.at(-1)?.fields).toMatchObject({ questionId: "q:obs_m1_t1", reason: "screen_unchanged_after_keys", keysSent: true });
});

it("#1058 preserves recognized ask_user across transient ps_error/empty polls, answers cleanly, and expires on new statusSince", async () => {
  const h = createHarness();
  expect(await h.collect()).toMatchObject([{ id: "q:obs_m1_t1", kind: "ask_user", answerableOnBoard: true }]);
  h.state.mode = "ps_error";
  expect(await h.collect()).toMatchObject([{ id: "q:obs_m1_t1", kind: "ask_user", answerableOnBoard: true }]);
  h.state.mode = "empty";
  expect(await h.collect()).toMatchObject([{ id: "q:obs_m1_t1", kind: "ask_user", answerableOnBoard: true }]);

  h.state.mode = "ps_error";
  const liveSend = vi.fn(({ keys }: { readonly terminal: string; readonly keys: readonly string[] }) => {
    for (const k of keys) h.terminal.press(k);
    return Promise.resolve({ status: "working", turn: 2 });
  });
  const okAns = await h.tracker.answer({
    questionId: QUESTION_ID, payload: PICK_PAYLOAD, boardService: h.boardService,
    herdrDispatch: { sendToTerminal: vi.fn(), runTerminal: vi.fn(), sendTerminalKeys: liveSend },
    logger: h.logger, now: () => new Date("2026-12-20T11:45:03.000Z"), countPendingInMemory: () => 0,
    ensureCollectedOnce: async () => { await h.collect(); }, sleep: () => Promise.resolve(),
  });
  expect(okAns.ok).toBe(true);
  expect(h.terminal.outcome()).toEqual({ kind: "answered", labels: ["release-2026-12"] });
  expect(h.terminal.strayKeys()).toEqual([]);
  expect(await h.collect()).toEqual([]);

  h.state.statusSince = "2026-12-20T11:46:00.000Z";
  expect(await h.collect()).toMatchObject([{ id: "q:obs_m1_t1", answerableOnBoard: false }]);
});
