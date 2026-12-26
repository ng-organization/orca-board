import {
  AgentIdSchema, ConversationSessionIdSchema, LOCAL_MACHINE_CODE, ProjectIdSchema, QuestionIdSchema, TerminalIdSchema,
  type ConversationBlock, type QuestionId, type Segment5BoardEvent,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { createDefaultSanitizerContext, sanitizeLogFields } from "../adapters/log-sanitizer.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { ClaudeAskTerminal } from "../board-observed-claude-ask-1058-terminal-test-fixture.ts";
import type { BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import { collectObservedQuestions } from "./question-observed-builder.ts";
import { ObservedQuestionTracker } from "./question-observed-keys.ts";
import { executeObservedQuestionAnswer } from "./question-observed-press.ts";
import { makeRecordCardId } from "./questions/question-occurrence.ts";

const QUESTION_TEXT = "这次修复要合到哪个分支？";
/** The id while no question was recognized; a recognized one has an id of its own. */
const UNREAD_ID = QuestionIdSchema.parse("q:obs_m1_t1");
const ASK_ID = makeRecordCardId(AgentIdSchema.parse("m1:t1"), JSON.stringify(["sess-1058", "toolu_1058"]));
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
  /** What the AI reports about the card; it has to name the question before a card is read from the screen. */
  activity: string;
  /** What the conversation holds while `mode` is "ok". */
  blocks: readonly ConversationBlock[];
  /** The description of the first option as the screen draws it; null draws the one of `OPTIONS`. */
  shownDescription: string | null;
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
  const drawn = () => terminal.render().replace(OPTIONS[0].description, () => state.shownDescription ?? OPTIONS[0].description);
  const buildSummary = () => ({
    id: agentId, terminalId: termId, machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: project.id,
    name: "manual-claude", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code" as const,
    status: "waiting" as const, waitingKind: "answer" as const, statusSince: state.statusSince, activity: state.activity, turnSeq: 1,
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
      output: { terminalId: termId, serverTime: "2026-12-20T11:45:00.000Z", cols: 120, rows: 40, content: drawn(), incomplete: false, incompleteReason: null },
    }),
    watchTerminalScreen: (id) => Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: id }),
  };
}

const SESSION_ID = ConversationSessionIdSchema.parse("sess-1058");

function askBlock(call: string, status: "running" | "succeeded", header = "目标分支", description: string = OPTIONS[0].description): ConversationBlock {
  const options = OPTIONS.map((option, at) => (at === 0 ? { ...option, description } : option));
  return {
    id: `block-${call}`, sessionId: SESSION_ID, kind: "tool_call", timestamp: "2026-12-20T11:40:03.000Z", toolCallId: call,
    toolName: "AskUserQuestion", status, summary: null,
    inputPreview: JSON.stringify({ questions: [{ question: QUESTION_TEXT, header, multiSelect: false, options }] }),
    inputTruncated: false, inputOutputId: null, fileDiff: null, outputPreview: null, outputTruncated: false, outputTotalBytes: null, outputId: null,
  };
}

function makeTestConversationService(state: HarnessState): ConversationService {
  const agentId = AgentIdSchema.parse("m1:t1");
  return {
    getConversation: () => {
      if (state.mode === "ps_error") return Promise.reject(new Error("ps -eo pid=,ppid=,comm= timed out"));
      if (state.mode === "empty") {
        return Promise.resolve({ ok: true, output: { agentId, serverTime: "2026-12-20T11:45:00.000Z", conversationSeq: 0, hasPreviousSessions: false, mode: "empty", sessionId: null, isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false } });
      }
      return Promise.resolve({ ok: true, output: { agentId, serverTime: "2026-12-20T11:45:00.000Z", conversationSeq: 1, hasPreviousSessions: false, mode: "conversation", sessionId: SESSION_ID, isCurrentSession: true, blocks: [...state.blocks], olderCursor: null, hasMoreOlder: false } });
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
  const state: HarnessState = {
    statusSince: "2026-12-20T11:40:30.000Z", mode: "ok", activity: "Claude has a question", blocks: [askBlock("toolu_1058", "running")], shownDescription: null,
  };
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
  const read = () => collectObservedQuestions({
    boardService, conversationService, logger, agentsWithActiveHook: new Set(), startingQuestionNumber: 10001, nowIso: "2026-12-20T11:45:00.000Z", screenReads: { screenLane: "lookup" },
  });
  const collect = async () => tracker.applyCollected(await read());
  return { terminal, state, boardService, ops, warns, logger, tracker, read, collect };
}

it("#1058 rejects uncached ps_error answer without pressing keys and records sanitized operation logs for pre/post-key failures", async () => {
  const h = createHarness();
  h.state.mode = "ps_error";
  const noopSend = vi.fn(() => Promise.resolve({ status: "working", turn: 2 }));
  const dispatch = (sendTerminalKeys: typeof noopSend) => ({
    sendToTerminal: vi.fn(), runTerminal: vi.fn(), sendTerminalKeys,
  });
  const answerWith = (send: typeof noopSend, questionId = ASK_ID) => h.tracker.answer({
    questionId, payload: PICK_PAYLOAD, boardService: h.boardService,
    herdrDispatch: dispatch(send), logger: h.logger, now: () => new Date("2026-12-20T11:45:00.000Z"),
    countPendingInMemory: () => 0, ensureCollectedOnce: async () => { await h.collect(); }, rereadAgent: h.read, sleep: () => Promise.resolve(),
  });

  expect(await answerWith(noopSend, UNREAD_ID)).toMatchObject({ ok: false, code: "QUESTION_NOT_ANSWERABLE_ON_BOARD", reason: "observed_terminal_only" });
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
  expect(h.ops.at(-1)?.fields).toMatchObject({ questionId: ASK_ID, reason: "cursor_not_found", keysSent: false });

  h.terminal.drawCursor("one");
  const frozenSend = vi.fn(() => Promise.resolve({ status: "blocked", turn: 2 }));
  expect(await answerWith(frozenSend)).toMatchObject({ ok: false, code: "OBSERVED_SCREEN_MISMATCH", reason: "screen_unchanged_after_keys" });
  expect(h.ops.at(-1)?.fields).toMatchObject({ questionId: ASK_ID, reason: "screen_unchanged_after_keys", keysSent: true });
});

it("#1058 preserves recognized ask_user across transient ps_error/empty polls, answers cleanly, and expires on new statusSince", async () => {
  const h = createHarness();
  expect(await h.collect()).toMatchObject([{ id: ASK_ID, kind: "ask_user", answerableOnBoard: true }]);
  h.state.mode = "ps_error";
  expect(await h.collect()).toMatchObject([{ id: ASK_ID, kind: "ask_user", answerableOnBoard: true }]);
  h.state.mode = "empty";
  expect(await h.collect()).toMatchObject([{ id: ASK_ID, kind: "ask_user", answerableOnBoard: true }]);

  h.state.mode = "ps_error";
  const liveSend = vi.fn(({ keys }: { readonly terminal: string; readonly keys: readonly string[] }) => {
    for (const k of keys) h.terminal.press(k);
    return Promise.resolve({ status: "working", turn: 2 });
  });
  const okAns = await h.tracker.answer({
    questionId: ASK_ID, payload: PICK_PAYLOAD, boardService: h.boardService,
    herdrDispatch: { sendToTerminal: vi.fn(), runTerminal: vi.fn(), sendTerminalKeys: liveSend },
    logger: h.logger, now: () => new Date("2026-12-20T11:45:03.000Z"), countPendingInMemory: () => 0,
    ensureCollectedOnce: async () => { await h.collect(); }, rereadAgent: h.read, sleep: () => Promise.resolve(),
  });
  expect(okAns.ok).toBe(true);
  expect(h.terminal.outcome()).toEqual({ kind: "answered", labels: ["release-2026-12"] });
  expect(h.terminal.strayKeys()).toEqual([]);
  expect(await h.collect()).toEqual([]);

  h.state.statusSince = "2026-12-20T11:46:00.000Z";
  expect(await h.collect()).toMatchObject([{ id: "q:obs_m1_t1", answerableOnBoard: false }]);
});

it("读屏核对的工夫里这个 AI 又停了一次：屏幕上字一样，也一个键都不按", async () => {
  const h = createHarness();
  const card = (await h.collect())[0];
  if (card === undefined) throw new Error("前提不成立：没认出这道题");
  const sendTerminalKeys = vi.fn(() => Promise.resolve({ status: "working", turn: 2 }));
  const readScreen = h.boardService.readTerminalScreen.bind(h.boardService);
  const boardService: BoardService = {
    ...h.boardService,
    readTerminalScreen: (terminalId, lines, options) => {
      h.state.statusSince = "2026-12-20T11:44:00.000Z";
      return readScreen(terminalId, lines, options);
    },
  };
  expect(await executeObservedQuestionAnswer({
    question: card, payload: PICK_PAYLOAD, boardService, answeredAt: "2026-12-20T11:45:00.000Z",
    herdrDispatch: { sendToTerminal: vi.fn(), runTerminal: vi.fn(), sendTerminalKeys }, sleep: () => Promise.resolve(),
  })).toMatchObject({ ok: false, code: "OBSERVED_SCREEN_MISMATCH", reason: "prompt_not_on_screen" });
  expect(sendTerminalKeys).not.toHaveBeenCalled();
});

/** The conversation cannot give the card, so it is read from the screen; pressing goes to the drawn terminal. */
function readCardsFromScreen() {
  const h = createHarness();
  h.state.activity = `answer: ${QUESTION_TEXT} (${OPTIONS.map((option) => option.label).join(" · ")})`;
  const keys: string[] = [];
  const sendTerminalKeys = (sent: { readonly keys: readonly string[] }) => {
    for (const key of sent.keys) { keys.push(key); h.terminal.press(key); }
    return Promise.resolve({ status: "working", turn: 2 });
  };
  const list = async () => {
    const card = (await h.collect())[0];
    if (card === undefined) throw new Error("前提不成立：看板没有列出这道题");
    return card;
  };
  const listAnswerable = async () => {
    const card = await list();
    expect(card, "前提：屏幕上的卡能点").toMatchObject({ kind: "ask_user", answerableOnBoard: true });
    return card;
  };
  const pick = (questionId: QuestionId) => h.tracker.answer({
    questionId, payload: PICK_PAYLOAD, boardService: h.boardService,
    herdrDispatch: { sendToTerminal: vi.fn(), runTerminal: vi.fn(), sendTerminalKeys },
    logger: h.logger, now: () => new Date("2026-12-20T11:45:03.000Z"), countPendingInMemory: () => 0,
    ensureCollectedOnce: async () => { await h.collect(); }, rereadAgent: h.read, sleep: () => Promise.resolve(),
  });
  return { ...h, keys, list, listAnswerable, pick };
}

/** 标题是空的：记录里有这次调用的编号，内容却认不出，卡只能从屏幕认。 */
const unreadableAsk = (call: string, status: "running" | "succeeded") => askBlock(call, status, "");

it.each([
  { between: "中间没再拉过题", relist: false },
  { between: "中间又拉过一次题", relist: true },
])("记录里有编号、内容认不出，一模一样的又问了一次，停下的时间没变（$between）：点第一张卡一个键都不按", async ({ relist }) => {
  const h = readCardsFromScreen();
  h.state.blocks = [unreadableAsk("a", "running")];
  const first = await h.listAnswerable();
  h.state.blocks = [unreadableAsk("a", "succeeded"), unreadableAsk("b", "running")];
  const relistedId = relist ? (await h.listAnswerable()).id : null;
  expect(relistedId).not.toBe(first.id);
  expect(await h.pick(first.id)).toMatchObject({ ok: false, code: "QUESTION_CHANGED" });
  expect(h.keys).toEqual([]);
});

it("记录里有编号、内容认不出，还是同一次提问：照样按中点的那一项", async () => {
  const h = readCardsFromScreen();
  h.state.blocks = [unreadableAsk("a", "running")];
  const card = await h.listAnswerable();
  expect((await h.listAnswerable()).id).toBe(card.id);
  expect(await h.pick(card.id)).toMatchObject({ ok: true });
  expect(h.terminal.outcome()).toEqual({ kind: "answered", labels: ["release-2026-12"] });
});

it("第二次提问换过号，中间有一次屏幕没认出来：再列出来还是第二次的号，点第一张卡一个键都不按", async () => {
  const h = readCardsFromScreen();
  h.state.blocks = [];
  const first = await h.listAnswerable();
  h.state.blocks = [askBlock("a", "succeeded")];
  const second = await h.listAnswerable();
  expect(second.id).not.toBe(first.id);
  h.terminal.drawCursor("none");
  expect((await h.list()).answerableOnBoard).toBe(false);
  h.terminal.drawCursor("one");
  expect((await h.listAnswerable()).id).toBe(second.id);
  expect(await h.pick(first.id)).toMatchObject({ ok: false, code: "QUESTION_CHANGED" });
  expect(h.keys).toEqual([]);
  expect(await h.pick(second.id)).toMatchObject({ ok: true });
});

it.each([
  { record: "读不出", mode: "ps_error" as const, before: "清掉 *.log,*.tmp", after: "清掉 .log,.tmp" },
  { record: "读不出", mode: "ps_error" as const, before: "覆盖 __init__.py", after: "覆盖 init.py" },
  { record: "读得出", mode: "ok" as const, before: "清掉 *.log,*.tmp", after: "清掉 .log,.tmp" },
])("两次都从屏幕认，说明从「$before」变成「$after」，停下的时间没变（记录$record）：点第一张卡一个键都不按", async ({ mode, before, after }) => {
  const h = readCardsFromScreen();
  Object.assign(h.state, { mode, blocks: [], shownDescription: before });
  const first = await h.listAnswerable();
  expect(first.askUser?.items[0]?.options[0]?.description).toBe(before);
  Object.assign(h.state, { blocks: [askBlock("a", "succeeded", undefined, before)], shownDescription: after });
  const second = await h.listAnswerable();
  expect(second.askUser?.items[0]?.options[0]?.description).toBe(after);
  expect(await h.pick(first.id)).toMatchObject({ ok: false, code: "QUESTION_CHANGED" });
  expect(h.keys).toEqual([]);
});

it("说明里带反引号，先从屏幕认出来、记录后来才写进去，两边都是原文：号不变，照样按中点的那一项", async () => {
  const h = readCardsFromScreen();
  const description = "覆盖 `__init__.py`，清掉 `*.log,*.tmp`";
  Object.assign(h.state, { blocks: [], shownDescription: description });
  const card = await h.listAnswerable();
  h.state.blocks = [askBlock("a", "running", undefined, description)];
  expect((await h.listAnswerable()).id).toBe(card.id);
  expect(await h.pick(card.id)).toMatchObject({ ok: true });
  expect(h.terminal.outcome()).toEqual({ kind: "answered", labels: ["release-2026-12"] });
});
