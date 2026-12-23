import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  QuestionIdSchema,
  TerminalIdSchema,
  type PendingQuestion,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import type { BoardService } from "./board-service.ts";
import type { CollectedObservedQuestions } from "./question-observed-builder.ts";
import { ObservedQuestionTracker } from "./question-observed-keys.ts";

const RULE = "─".repeat(60);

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
  askedAt: "2026-12-18T00:00:00.000Z",
  approval: { toolName: "Bash", summary: "Build workspace", command: "pnpm run build", inputPreview: null, suggestions: [] },
};

const VALID_APPROVAL_SCREEN = [
  RULE,
  " Bash command",
  "",
  "   pnpm run build",
  "   Build workspace",
  "",
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. No, and tell Claude what to do differently (esc)",
].join("\n");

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

function makeTrackerFixture(options: {
  readonly question: PendingQuestion;
  readonly onRead: BoardService["readTerminalScreen"];
  readonly sendKeys: (params: { readonly terminal: string; readonly keys: readonly string[] }) => Promise<{ readonly status: string; readonly turn: number }>;
}) {
  const agentId = options.question.agentId ?? AgentIdSchema.parse("m1:t1");
  const termId = TerminalIdSchema.parse(agentId);
  const project = { kind: "local" as const, id: ProjectIdSchema.parse("local:m1:0123456789abcdef"), machineCode: LOCAL_MACHINE_CODE, name: "demo" };
  const summary = {
    id: agentId, terminalId: termId, machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: project.id,
    name: "manual", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code" as const,
    status: "waiting" as const, waitingKind: "approval" as const, statusSince: "2026-12-18T00:00:00.000Z", activity: null, turnSeq: 1,
  };
  const boardService: BoardService = {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    listAgents: () => ({ serverTime: "2026-12-18T00:00:00.000Z", latestSeq: 1, projects: [{ ...project, agents: [summary] }] }),
    markAgentRead: () => ({ ok: false, code: "AGENT_NOT_FOUND" }),
    subscribeEvents: () => emptyStream(),
    listMachineStates: () => [],
    pollMachinesOnce: () => Promise.resolve(),
    pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: () => ({ summary, project, terminal: null, hcAddress: "t1", machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true } }),
    getTerminalRuntime: () => null,
    notifyConversationUpdated: () => undefined,
    notifyQuestionsChanged: vi.fn(),
    onAgentLifecycleChange: () => () => undefined,
    readTerminalScreen: options.onRead,
    watchTerminalScreen: (id) => Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: id }),
  };
  const tracker = new ObservedQuestionTracker();
  tracker.applyCollected(readingOf(options.question));
  return { tracker, boardService, sendKeys: options.sendKeys };
}

it("reports honest post-key failure codes, catches sendKeys throws, rejects incomplete screens, and uses escalating retry backoff", async () => {
  const termId = TerminalIdSchema.parse("m1:t1");
  const okScreen = (content: string, incomplete = false) => Promise.resolve({
    ok: true as const,
    output: { terminalId: termId, serverTime: "2026-12-18T00:00:00.000Z", cols: 120, rows: 40, content, incomplete, incompleteReason: incomplete ? ("truncated" as const) : null },
  });
  const baseAnswer = { kind: "approval" as const, decision: "allow" as const };
  const common = {
    questionId: OBS_APPROVAL.id, payload: baseAnswer, logger: createNoopLogger(),
    now: () => new Date("2026-12-18T00:00:00.000Z"), countPendingInMemory: () => 0, ensureCollectedOnce: () => Promise.resolve(), rereadAgent: () => Promise.resolve(readingOf(OBS_APPROVAL)),
  };

  const incSend = vi.fn(() => Promise.resolve({ status: "working", turn: 2 }));
  const inc = makeTrackerFixture({ question: OBS_APPROVAL, onRead: () => okScreen(VALID_APPROVAL_SCREEN, true), sendKeys: incSend });
  expect(await inc.tracker.answer({ ...common, boardService: inc.boardService, herdrDispatch: { sendToTerminal: vi.fn(), runTerminal: vi.fn(), sendTerminalKeys: inc.sendKeys } })).toMatchObject({ ok: false, code: "OBSERVED_SCREEN_MISMATCH", reason: "screen_read_failed" });
  expect(incSend).not.toHaveBeenCalled();

  const throwSend = vi.fn(() => Promise.reject(new Error("socket dropped")));
  const snd = makeTrackerFixture({ question: OBS_APPROVAL, onRead: () => okScreen(VALID_APPROVAL_SCREEN), sendKeys: throwSend });
  expect(await snd.tracker.answer({ ...common, boardService: snd.boardService, herdrDispatch: { sendToTerminal: vi.fn(), runTerminal: vi.fn(), sendTerminalKeys: snd.sendKeys } })).toMatchObject({ ok: false, code: "OBSERVED_SCREEN_MISMATCH", reason: "post_key_send_failed" });

  let reads = 0;
  const rd = makeTrackerFixture({
    question: OBS_APPROVAL,
    onRead: () => { reads += 1; return reads === 1 ? okScreen(VALID_APPROVAL_SCREEN) : Promise.resolve({ ok: false as const, code: "TERMINAL_NOT_FOUND" as const, terminalId: termId }); },
    sendKeys: vi.fn(() => Promise.resolve({ status: "working", turn: 2 })),
  });
  expect(await rd.tracker.answer({ ...common, boardService: rd.boardService, herdrDispatch: { sendToTerminal: vi.fn(), runTerminal: vi.fn(), sendTerminalKeys: rd.sendKeys } })).toMatchObject({ ok: false, code: "OBSERVED_SCREEN_MISMATCH", reason: "post_key_screen_read_failed" });

  const delays: number[] = [];
  const uc = makeTrackerFixture({ question: OBS_APPROVAL, onRead: () => okScreen(VALID_APPROVAL_SCREEN), sendKeys: vi.fn(() => Promise.resolve({ status: "blocked", turn: 1 })) });
  expect(await uc.tracker.answer({ ...common, boardService: uc.boardService, herdrDispatch: { sendToTerminal: vi.fn(), runTerminal: vi.fn(), sendTerminalKeys: uc.sendKeys }, sleep: (ms) => { delays.push(ms); return Promise.resolve(); } })).toMatchObject({ ok: false, code: "OBSERVED_SCREEN_MISMATCH", reason: "screen_unchanged_after_keys" });
  expect(delays).toEqual([50, 100, 150, 200]);
});

it("deduplicates concurrent double-clicks inside the serial queue and blocks multi-item observed ask_user defensively", async () => {
  const termId = TerminalIdSchema.parse("m1:t1");
  let resolveSend!: () => void;
  let reads = 0;
  const sendKeys = vi.fn(() => new Promise<{ readonly status: string; readonly turn: number }>((resolve) => {
    resolveSend = () => { resolve({ status: "working", turn: 2 }); };
  }));
  const fx = makeTrackerFixture({
    question: OBS_APPROVAL,
    onRead: () => {
      reads += 1;
      const content = reads === 1 ? VALID_APPROVAL_SCREEN : "✻ Running… (esc to interrupt)";
      return Promise.resolve({ ok: true as const, output: { terminalId: termId, serverTime: "2026-12-18T00:00:00.000Z", cols: 120, rows: 40, content, incomplete: false, incompleteReason: null } });
    },
    sendKeys,
  });
  const params = {
    questionId: OBS_APPROVAL.id, payload: { kind: "approval" as const, decision: "allow" as const },
    boardService: fx.boardService, herdrDispatch: { sendToTerminal: vi.fn(), runTerminal: vi.fn(), sendTerminalKeys: fx.sendKeys },
    logger: createNoopLogger(), now: () => new Date("2026-12-18T00:00:00.000Z"),
    countPendingInMemory: () => 0, ensureCollectedOnce: () => Promise.resolve(), rereadAgent: () => Promise.resolve(readingOf(OBS_APPROVAL)),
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
  const mfx = makeTrackerFixture({
    question: multiAsk,
    onRead: () => Promise.resolve({ ok: true as const, output: { terminalId: termId, serverTime: "2026-12-18T00:00:00.000Z", cols: 120, rows: 40, content: VALID_APPROVAL_SCREEN, incomplete: false, incompleteReason: null } }),
    sendKeys: multiSend,
  });
  expect(await mfx.tracker.answer({
    ...params, boardService: mfx.boardService, herdrDispatch: { sendToTerminal: vi.fn(), runTerminal: vi.fn(), sendTerminalKeys: mfx.sendKeys },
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
  { stopped: "没变，照样按", statusSince: OBS_APPROVAL.askedAt, pressed: 1 },
  { stopped: "变了，一个键都不按", statusSince: "2026-12-18T00:03:00.000Z", pressed: 0 },
])("按键前重读记录一直卡住：等到时限就改比停下的时间，$stopped", async ({ statusSince, pressed }) => {
  const terminalId = TerminalIdSchema.parse("m1:t1");
  const sendKeys = vi.fn(() => Promise.resolve({ status: "working", turn: 2 }));
  const fx = makeTrackerFixture({
    question: OBS_APPROVAL, sendKeys,
    onRead: () => Promise.resolve({
      ok: true,
      output: {
        terminalId, serverTime: "2026-12-18T00:00:00.000Z", cols: 120, rows: 40, incomplete: false, incompleteReason: null,
        content: sendKeys.mock.calls.length === 0 ? VALID_APPROVAL_SCREEN : "✻ Running… (esc to interrupt)",
      },
    }),
  });
  const boardService: BoardService = {
    ...fx.boardService,
    getAgentRuntime: (agentId) => {
      const runtime = fx.boardService.getAgentRuntime(agentId);
      return runtime === null ? null : { ...runtime, summary: { ...runtime.summary, statusSince } };
    },
  };
  vi.useFakeTimers();
  try {
    const reply = fx.tracker.answer({
      questionId: OBS_APPROVAL.id, payload: { kind: "approval", decision: "allow" }, boardService, logger: createNoopLogger(),
      herdrDispatch: { sendToTerminal: vi.fn(), runTerminal: vi.fn(), sendTerminalKeys: sendKeys },
      now: () => new Date("2026-12-18T00:00:00.000Z"), countPendingInMemory: () => 0, ensureCollectedOnce: () => Promise.resolve(),
      rereadAgent: () => new Promise(() => undefined),
    });
    await vi.runAllTimersAsync();
    expect(await reply).toMatchObject(pressed === 1 ? { ok: true } : { ok: false, code: "QUESTION_CHANGED" });
  } finally {
    vi.useRealTimers();
  }
  expect(sendKeys).toHaveBeenCalledTimes(pressed);
});
