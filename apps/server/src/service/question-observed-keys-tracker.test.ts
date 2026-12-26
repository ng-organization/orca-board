import {
  AgentIdSchema,
  ConversationSessionIdSchema,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  QuestionIdSchema,
  TerminalIdSchema,
  type ConversationBlock,
  type PendingQuestion,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { HerdrTerminalSchema, type HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import type { BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import { collectObservedQuestions, type CollectedObservedQuestions } from "./question-observed-builder.ts";
import { ObservedQuestionTracker } from "./question-observed-keys.ts";
import { claudeScreen } from "./questions/questions.claude-terminal-test-fixture.ts";

const HOME_DIR = "/home/dev";
const CWD = `${HOME_DIR}/demo-repo`;
const STOPPED_AT = "2026-12-18T00:00:00.000Z";
const STATUS_MSG = "approve Bash: touch demo.txt && ls";
const VALID_APPROVAL_SCREEN = claudeScreen("approval");

const OBS_APPROVAL: PendingQuestion = {
  id: QuestionIdSchema.parse("q:obs_m1_t1"),
  questionNumber: 1,
  source: "observed",
  answerableOnBoard: true,
  kind: "approval",
  agentId: AgentIdSchema.parse("m1:t1"),
  agentName: "manual",
  provider: "claude_code",
  machineCode: LOCAL_MACHINE_CODE,
  machineLabel: null,
  projectId: ProjectIdSchema.parse("local:m1:0123456789abcdef"),
  projectName: "demo",
  isWorkerRole: false,
  askedAt: STOPPED_AT,
  approval: { toolName: "Bash", summary: "Create demo.txt and list directory contents", command: "touch demo.txt && ls", inputPreview: null, suggestions: [] },
};

function emptyStream(): AsyncGenerator<Segment5BoardEvent, void, void> {
  return (async function* () {
    const empty: readonly Segment5BoardEvent[] = [];
    for (const ev of empty) yield ev;
    await Promise.resolve();
  })();
}

const readingOf = (question: PendingQuestion): CollectedObservedQuestions => ({
  items: [question], readOnlyIds: new Map(), answerableById: new Map([[question.id, question]]),
});

function buildLiveTerminal(statusSince: string): HerdrTerminal {
  return HerdrTerminalSchema.parse({
    address: "t1", name: "manual", argv: ["claude"], cwd: CWD, state: "live", created_ms: 0, pid: 4242,
    reported: true, turn: 1, status_ms: Date.parse(statusSince),
    status: { state: "blocked", app: "claude-code", kind: "permission", msg: STATUS_MSG },
    foreground: { pid: 4243, name: "claude", argv: ["claude"], cwd: CWD },
  });
}

function makeBashConversation(): ConversationService {
  const agentId = AgentIdSchema.parse("m1:t1");
  const sessionId = ConversationSessionIdSchema.parse("sess-tracker");
  const block: ConversationBlock = {
    id: "b1", sessionId, kind: "tool_call", timestamp: STOPPED_AT, toolCallId: "toolu_bash_1",
    toolName: "Bash", status: "running", summary: "Create demo.txt and list directory contents",
    inputPreview: JSON.stringify({ command: "touch demo.txt && ls", description: "Create demo.txt and list directory contents" }),
    inputTruncated: false, inputOutputId: null, fileDiff: null, outputPreview: null,
    outputTruncated: false, outputTotalBytes: null, outputId: null,
  };
  const missing = { ok: false as const, code: "AGENT_NOT_FOUND" as const, agentId };
  return {
    getConversation: () => Promise.resolve({
      ok: true,
      output: {
        agentId, serverTime: STOPPED_AT, mode: "conversation", sessionId, isCurrentSession: true,
        hasPreviousSessions: false, conversationSeq: 1, hasMoreOlder: false, olderCursor: null, blocks: [block],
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

async function makeTrackerFixture(options: {
  readonly question?: PendingQuestion;
  readonly onRead: BoardService["readTerminalScreen"];
  readonly sendKeys: (params: { readonly terminal: string; readonly keys: readonly string[] }) => Promise<{ readonly status: string; readonly turn: number }>;
}) {
  const agentId = options.question?.agentId ?? AgentIdSchema.parse("m1:t1");
  const termId = TerminalIdSchema.parse(agentId);
  const project = { kind: "local" as const, id: ProjectIdSchema.parse("local:m1:0123456789abcdef"), machineCode: LOCAL_MACHINE_CODE, name: "demo" };
  const summary = {
    id: agentId, terminalId: termId, machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: project.id,
    name: "manual", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code" as const,
    status: "waiting" as const, waitingKind: "approval" as const, statusSince: STOPPED_AT, activity: STATUS_MSG, turnSeq: 1,
  };
  let clickPhase = false;
  const terminal = buildLiveTerminal(STOPPED_AT);
  const boardService: BoardService = {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    listAgents: () => ({ serverTime: STOPPED_AT, latestSeq: 1, projects: [{ ...project, agents: [summary] }] }),
    markAgentRead: () => ({ ok: false, code: "AGENT_NOT_FOUND" }),
    subscribeEvents: () => emptyStream(),
    listMachineStates: () => [],
    pollMachinesOnce: () => Promise.resolve(),
    pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: () => ({
      summary, project, terminal, hcAddress: "t1",
      machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true },
    }),
    getTerminalRuntime: () => null,
    notifyConversationUpdated: () => undefined,
    notifyQuestionsChanged: vi.fn(),
    onAgentLifecycleChange: () => () => undefined,
    readTerminalScreen: (terminalId, lines, readOptions) =>
      clickPhase
        ? options.onRead(terminalId, lines, readOptions)
        : Promise.resolve({
            ok: true,
            output: { terminalId: termId, serverTime: STOPPED_AT, cols: 120, rows: 40, content: VALID_APPROVAL_SCREEN, incomplete: false, incompleteReason: null },
          }),
    watchTerminalScreen: (id) => Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: id }),
  };
  const conversationService = makeBashConversation();
  const collectNow = () => collectObservedQuestions({
    boardService, conversationService, homeDir: HOME_DIR,
    agentsWithActiveHook: new Set(), startingQuestionNumber: 1, nowIso: STOPPED_AT, screenReads: { screenLane: "lookup" },
  });
  const tracker = new ObservedQuestionTracker();
  const initialReading = options.question !== undefined ? readingOf(options.question) : await collectNow();
  const applied = tracker.applyCollected(initialReading);
  const questionId = applied[0]?.id ?? OBS_APPROVAL.id;
  clickPhase = true;
  const herdrDispatch = {
    sendToTerminal: vi.fn(),
    runTerminal: vi.fn(),
    getTerminal: () => Promise.resolve(terminal),
    sendTerminalKeys: options.sendKeys,
  };
  return { tracker, boardService, herdrDispatch, questionId, reread: () => Promise.resolve(initialReading) };
}

it("reports honest post-key failure codes, catches sendKeys throws, rejects incomplete screens, and uses escalating retry backoff", async () => {
  const termId = TerminalIdSchema.parse("m1:t1");
  const okScreen = (content: string, incomplete = false) => Promise.resolve({
    ok: true as const,
    output: { terminalId: termId, serverTime: STOPPED_AT, cols: 120, rows: 40, content, incomplete, incompleteReason: incomplete ? ("truncated" as const) : null },
  });
  const baseAnswer = { kind: "approval" as const, decision: "allow" as const };
  const baseParams = {
    payload: baseAnswer, logger: createNoopLogger(), homeDir: HOME_DIR,
    now: () => new Date(STOPPED_AT), countPendingInMemory: () => 0, ensureCollectedOnce: () => Promise.resolve(),
  };

  const incSend = vi.fn(() => Promise.resolve({ status: "working", turn: 2 }));
  const inc = await makeTrackerFixture({ onRead: () => okScreen(VALID_APPROVAL_SCREEN, true), sendKeys: incSend });
  expect(await inc.tracker.answer({ ...baseParams, questionId: inc.questionId, rereadAgent: inc.reread, boardService: inc.boardService, herdrDispatch: inc.herdrDispatch })).toMatchObject({ ok: false, code: "OBSERVED_SCREEN_MISMATCH", reason: "screen_read_failed" });
  expect(incSend).not.toHaveBeenCalled();

  const throwSend = vi.fn(() => Promise.reject(new Error("socket dropped")));
  const snd = await makeTrackerFixture({ onRead: () => okScreen(VALID_APPROVAL_SCREEN), sendKeys: throwSend });
  expect(await snd.tracker.answer({ ...baseParams, questionId: snd.questionId, rereadAgent: snd.reread, boardService: snd.boardService, herdrDispatch: snd.herdrDispatch })).toMatchObject({ ok: false, code: "OBSERVED_SCREEN_MISMATCH", reason: "post_key_send_failed" });

  let reads = 0;
  const rd = await makeTrackerFixture({
    onRead: () => { reads += 1; return reads === 1 ? okScreen(VALID_APPROVAL_SCREEN) : Promise.resolve({ ok: false as const, code: "TERMINAL_NOT_FOUND" as const, terminalId: termId }); },
    sendKeys: vi.fn(() => Promise.resolve({ status: "working", turn: 2 })),
  });
  expect(await rd.tracker.answer({ ...baseParams, questionId: rd.questionId, rereadAgent: rd.reread, boardService: rd.boardService, herdrDispatch: rd.herdrDispatch })).toMatchObject({ ok: false, code: "OBSERVED_SCREEN_MISMATCH", reason: "post_key_screen_read_failed" });

  const delays: number[] = [];
  const uc = await makeTrackerFixture({ onRead: () => okScreen(VALID_APPROVAL_SCREEN), sendKeys: vi.fn(() => Promise.resolve({ status: "blocked", turn: 1 })) });
  expect(await uc.tracker.answer({ ...baseParams, questionId: uc.questionId, rereadAgent: uc.reread, boardService: uc.boardService, herdrDispatch: uc.herdrDispatch, sleep: (ms) => { delays.push(ms); return Promise.resolve(); } })).toMatchObject({ ok: false, code: "OBSERVED_SCREEN_MISMATCH", reason: "screen_unchanged_after_keys" });
  expect(delays).toEqual([50, 100, 150, 200]);
});

it("deduplicates concurrent double-clicks inside the serial queue and blocks multi-item observed ask_user defensively", async () => {
  const termId = TerminalIdSchema.parse("m1:t1");
  let resolveSend!: () => void;
  let reads = 0;
  const sendKeys = vi.fn(() => new Promise<{ readonly status: string; readonly turn: number }>((resolve) => {
    resolveSend = () => { resolve({ status: "working", turn: 2 }); };
  }));
  const fx = await makeTrackerFixture({
    onRead: () => {
      reads += 1;
      const content = reads === 1 ? VALID_APPROVAL_SCREEN : "✻ Running… (esc to interrupt)";
      return Promise.resolve({ ok: true as const, output: { terminalId: termId, serverTime: STOPPED_AT, cols: 120, rows: 40, content, incomplete: false, incompleteReason: null } });
    },
    sendKeys,
  });
  const params = {
    questionId: fx.questionId, payload: { kind: "approval" as const, decision: "allow" as const },
    boardService: fx.boardService, herdrDispatch: fx.herdrDispatch, homeDir: HOME_DIR,
    logger: createNoopLogger(), now: () => new Date(STOPPED_AT),
    countPendingInMemory: () => 0, ensureCollectedOnce: () => Promise.resolve(), rereadAgent: fx.reread,
  };
  const first = fx.tracker.answer(params);
  const second = fx.tracker.answer(params);
  await vi.waitFor(() => { expect(sendKeys).toHaveBeenCalledTimes(1); });
  resolveSend();
  const [res1, res2] = await Promise.all([first, second]);
  expect(res1.ok).toBe(true);
  expect(res2).toMatchObject({ ok: false, code: "QUESTION_ALREADY_RESOLVED", status: "answered" });
  expect(sendKeys).toHaveBeenCalledTimes(1);

  const multiAsk: PendingQuestion = {
    ...OBS_APPROVAL,
    kind: "ask_user",
    approval: undefined,
    askUser: {
      items: [
        { question: "Q1?", multiSelect: false, allowFreeText: false, options: [{ label: "A" }] },
        { question: "Q2?", multiSelect: false, allowFreeText: false, options: [{ label: "B" }] },
      ],
    },
  };
  const multiSend = vi.fn(() => Promise.resolve({ status: "working", turn: 2 }));
  const mfx = await makeTrackerFixture({
    question: multiAsk,
    onRead: () => Promise.resolve({ ok: true as const, output: { terminalId: termId, serverTime: STOPPED_AT, cols: 120, rows: 40, content: VALID_APPROVAL_SCREEN, incomplete: false, incompleteReason: null } }),
    sendKeys: multiSend,
  });
  expect(await mfx.tracker.answer({
    ...params, questionId: mfx.questionId, boardService: mfx.boardService, herdrDispatch: mfx.herdrDispatch,
    rereadAgent: () => Promise.resolve(readingOf(multiAsk)),
    payload: { kind: "ask_user", answers: [{ question: "Q1?", selectedLabels: ["A"] }, { question: "Q2?", selectedLabels: ["B"] }] },
  })).toMatchObject({ ok: false, code: "QUESTION_NOT_ANSWERABLE_ON_BOARD", reason: "observed_terminal_only" });
  expect(multiSend).not.toHaveBeenCalled();
});

it("先开始读、后读完的那一次，不盖掉后台手里新的那张", () => {
  const tracker = new ObservedQuestionTracker();
  const newer: PendingQuestion = { ...OBS_APPROVAL, id: QuestionIdSchema.parse("q:obs_m1_t1_0123456789abcdef") };
  const early = tracker.startReading();
  const late = tracker.startReading();
  tracker.applyCollected(readingOf(newer), late);
  expect(tracker.applyCollected(readingOf(OBS_APPROVAL), early).map(({ id }) => id), "读到什么照样回给要它的看板").toEqual([OBS_APPROVAL.id]);
  expect(tracker.hasQuestion(newer.id)).toBe(true);
  expect(tracker.hasQuestion(OBS_APPROVAL.id)).toBe(false);
});

it.each([
  { stopped: "没变，照样按", statusSince: STOPPED_AT, pressed: 1 },
  { stopped: "变了，一个键都不按", statusSince: "2026-12-18T00:03:00.000Z", pressed: 0 },
])("按键前重读记录一直卡住：等到时限就改比停下的时间，$stopped", async ({ statusSince, pressed }) => {
  const terminalId = TerminalIdSchema.parse("m1:t1");
  const sendKeys = vi.fn(() => Promise.resolve({ status: "working", turn: 2 }));
  const fx = await makeTrackerFixture({
    sendKeys,
    onRead: () => Promise.resolve({
      ok: true,
      output: {
        terminalId, serverTime: STOPPED_AT, cols: 120, rows: 40, incomplete: false, incompleteReason: null,
        content: sendKeys.mock.calls.length === 0 ? VALID_APPROVAL_SCREEN : "✻ Running… (esc to interrupt)",
      },
    }),
  });
  const liveTerminal = buildLiveTerminal(statusSince);
  const boardService: BoardService = {
    ...fx.boardService,
    getAgentRuntime: (agentId) => {
      const runtime = fx.boardService.getAgentRuntime(agentId);
      return runtime === null ? null : { ...runtime, terminal: liveTerminal, summary: { ...runtime.summary, statusSince } };
    },
  };
  const rereadRecord = vi.fn(() => new Promise<never>(() => undefined));
  vi.useFakeTimers();
  try {
    const reply = fx.tracker.answer({
      questionId: fx.questionId, payload: { kind: "approval", decision: "allow" }, boardService, logger: createNoopLogger(),
      homeDir: HOME_DIR,
      herdrDispatch: { ...fx.herdrDispatch, getTerminal: () => Promise.resolve(liveTerminal) },
      now: () => new Date(STOPPED_AT), countPendingInMemory: () => 0, ensureCollectedOnce: () => Promise.resolve(),
      rereadAgent: () => new Promise(() => undefined),
      rereadRecord,
    });
    await vi.runAllTimersAsync();
    expect(await reply).toMatchObject(pressed === 1 ? { ok: true } : { ok: false, code: "QUESTION_CHANGED" });
  } finally {
    vi.useRealTimers();
  }
  expect(rereadRecord).toHaveBeenCalledTimes(1);
  expect(sendKeys).toHaveBeenCalledTimes(pressed);
});
