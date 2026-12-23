import {
  AgentIdSchema, ConversationSessionIdSchema, LOCAL_MACHINE_CODE, ProjectIdSchema, QuestionIdSchema, TerminalIdSchema,
  type AgentId, type AgentSummary, type ConversationBlock, type Segment5BoardEvent,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createNoopLogger } from "../../adapters/logger.ts";
import { createSqliteStore } from "../../adapters/sqlite-store.ts";
import type { BoardService } from "../board-service.ts";
import type { ConversationService } from "../conversation-service.ts";
import { createQuestionService } from "../question-service.ts";
import { makeRecordCardId, readRecordedCalls } from "./question-occurrence.ts";

// 只认停下的那一个 AI：真的问题服务，几个手起的 Claude 各停在一个批准框上。
// 每次读谁的对话记录都记下来，读出什么、什么时候读完由测试定。

const SERVER_TIME = "2026-12-23T09:20:00.000Z";
const SESSION_ID = ConversationSessionIdSchema.parse("sess-approval");
const PROJECT = { kind: "local" as const, id: ProjectIdSchema.parse("local:m1:0123456789abcdef"), machineCode: LOCAL_MACHINE_CODE, name: "demo" };
const OWNER_ON_BOARD = { identity: { kind: "owner" as const }, origin: "board_device" as const, boundAgentId: null };

const agentNo = (n: number): AgentId => AgentIdSchema.parse(`m1:t${String(n)}`);
/** 认不出题时的号，一个 AI 一个；认出来的题一道一个号，见 `cardNo`。 */
const questionNo = (n: number) => QuestionIdSchema.parse(`q:obs_m1_t${String(n)}`);

const closers: Array<() => void> = [];
afterEach(() => { for (const close of closers.splice(0)) close(); });

function approvalScreen(command: string): string {
  return ["─".repeat(60), " Bash command", "", `   ${command}`, "   Build workspace", "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No, and tell Claude what to do differently (esc)"].join("\n");
}

function runningCommand(command: string): ConversationBlock {
  return {
    id: "b1", sessionId: SESSION_ID, kind: "tool_call", timestamp: SERVER_TIME, toolCallId: `toolu_${command}`, toolName: "Bash", status: "running",
    summary: "Build workspace", inputPreview: JSON.stringify({ command, description: "Build workspace" }), inputTruncated: false, inputOutputId: null,
    fileDiff: null, outputPreview: null, outputTruncated: false, outputTotalBytes: null, outputId: null,
  };
}

/** 第 n 个 AI 停在 `command` 上那道题的号。 */
const cardNo = (n: number, command = "pnpm run build") =>
  makeRecordCardId(agentNo(n), readRecordedCalls(SESSION_ID, [runningCommand(command)]).waitingCall ?? "");

/** 读一次记录：`null` 是里面还没有等着的命令。 */
type ReadRecord = (agentId: AgentId) => Promise<string | null>;

function conversationsRead(read: () => ReadRecord, reads: AgentId[]): ConversationService {
  const missing = (agentId: AgentId) => ({ ok: false as const, code: "AGENT_NOT_FOUND" as const, agentId });
  return {
    getConversation: async (...[, { agentId }]) => {
      reads.push(agentId);
      const command = await read()(agentId);
      return {
        ok: true,
        output: {
          agentId, serverTime: SERVER_TIME, mode: "conversation", sessionId: SESSION_ID, isCurrentSession: true, hasPreviousSessions: false,
          conversationSeq: 1, hasMoreOlder: false, olderCursor: null, blocks: command === null ? [] : [runningCommand(command)],
        },
      };
    },
    listSessions: (...[, agentId]) => Promise.resolve(missing(agentId)),
    getOutput: (...[, { agentId }]) => Promise.resolve(missing(agentId)),
    subscribeConversation: (agentId) => missing(agentId),
    capturePreSendWatermark: () => Promise.resolve({ sessionId: null, byteOffset: null, liveSessionVanished: false, remoteForegroundDead: false }),
    registerPendingOutboundMessage: () => undefined,
    untrackOutboundMessage: () => undefined,
    nudgeAfterSend: () => undefined,
    trackOutboundMessage: () => undefined,
    close: () => undefined,
  };
}

async function* noEvents(): AsyncGenerator<Segment5BoardEvent, void, void> {
  await Promise.resolve();
  yield* [];
}

function boardWith(agents: () => readonly AgentSummary[], screen: () => string): BoardService {
  return {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    listAgents: () => ({ serverTime: SERVER_TIME, latestSeq: 1, projects: [{ ...PROJECT, agents: [...agents()] }] }),
    markAgentRead: () => ({ ok: false, code: "AGENT_NOT_FOUND" }),
    subscribeEvents: noEvents,
    listMachineStates: () => [],
    pollMachinesOnce: () => Promise.resolve(),
    pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: (agentId) => {
      const summary = agents().find((agent) => agent.id === agentId);
      if (summary === undefined) return null;
      const machineInfo = { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true };
      return { summary, project: PROJECT, terminal: null, hcAddress: agentId.slice(3), machineInfo };
    },
    getTerminalRuntime: () => null,
    notifyConversationUpdated: () => undefined,
    onAgentLifecycleChange: () => () => undefined,
    readTerminalScreen: (terminalId) => Promise.resolve({
      ok: true, output: { terminalId, serverTime: SERVER_TIME, cols: 120, rows: 40, content: screen(), incomplete: false, incompleteReason: null },
    }),
    watchTerminalScreen: (terminalId) => Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId }),
  };
}

function openQuestions(count: number, firstRead: ReadRecord) {
  const reads: AgentId[] = [];
  const keysSentTo: string[] = [];
  let read = firstRead;
  let stoppedAt = "2026-12-23T09:16:12.000Z";
  let screen = approvalScreen("pnpm run build");
  const agents = (): readonly AgentSummary[] => [...Array(count).keys()].map((index) => ({
    id: agentNo(index + 1), terminalId: TerminalIdSchema.parse(agentNo(index + 1)), machineCode: LOCAL_MACHINE_CODE, machineLabel: null,
    projectId: PROJECT.id, name: `工人 ${String(index + 1)}`, parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
    status: "waiting", waitingKind: "approval", statusSince: stoppedAt, activity: null, turnSeq: 1,
  }));
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const service = createQuestionService({
    boardService: boardWith(agents, () => screen), conversationService: conversationsRead(() => read, reads), store, logger: createNoopLogger(),
    now: () => new Date(SERVER_TIME),
    herdrDispatch: {
      sendToTerminal: () => Promise.reject(new Error("the board must not paste text into this terminal")),
      runTerminal: () => Promise.reject(new Error("the board must not start a terminal here")),
      sendTerminalKeys: ({ terminal }) => {
        keysSentTo.push(terminal);
        screen = "⏺ Running…";
        return Promise.resolve({ status: "working", turn: 2 });
      },
    },
  });
  closers.push(() => { service.close(); store.close(); });
  return {
    service, reads, keysSentTo,
    /** 只换下一次怎么读记录。 */
    readWith: (next: ReadRecord) => { read = next; },
    /** 换了一次等待，停在另一条命令上。 */
    stopAt: (command: string, at: string) => { stoppedAt = at; screen = approvalScreen(command); read = () => Promise.resolve(command); },
    allow: (n: number) => service.answerQuestion(OWNER_ON_BOARD, { questionId: cardNo(n), answer: { kind: "approval", decision: "allow" } }),
  };
}

const BUILD: ReadRecord = () => Promise.resolve("pnpm run build");

it("另一个 AI 的记录一直卡住，这个 AI 照样认得出", async () => {
  const { service, reads } = openQuestions(2, (agentId) => (agentId === agentNo(1) ? new Promise(() => undefined) : BUILD(agentId)));
  const both = [1, 2].map((n) => service.readPendingQuestionIdForAgent(agentNo(n)));

  expect(await both[1]).toBe(cardNo(2));
  expect(reads).toEqual([agentNo(1), agentNo(2)]);
});

it("8 个 AI 同时停下：一人读一次，只读 8 次", async () => {
  const { service, reads } = openQuestions(8, BUILD);
  const all = [1, 2, 3, 4, 5, 6, 7, 8];

  expect(await Promise.all(all.map((n) => service.readPendingQuestionIdForAgent(agentNo(n))))).toEqual(all.map((n) => cardNo(n)));
  expect(reads).toEqual(all.map(agentNo));
});

it("口径跟看板一致：看板列成答不了的，不给问题号", async () => {
  const { service } = openQuestions(1, () => Promise.resolve(null));

  expect(await service.readPendingQuestionIdForAgent(agentNo(1))).toBeNull();
  expect((await service.listQuestions()).questions).toMatchObject([{ id: questionNo(1), answerableOnBoard: false }]);
});

it("别的 AI 已经认出来的不受影响，点了只重读被答的那个 AI；答过的不再给问题号", async () => {
  const { service, reads, keysSentTo, allow } = openQuestions(2, BUILD);
  await service.listQuestions();
  await service.readPendingQuestionIdForAgent(agentNo(1));
  const readsBefore = reads.length;

  expect(await allow(2)).toMatchObject({ ok: true });
  expect(keysSentTo).toEqual(["t2"]);
  expect(reads.slice(readsBefore)).toEqual([agentNo(2)]);
  expect(await service.readPendingQuestionIdForAgent(agentNo(2))).toBeNull();
});

it("单独读不动名单：看板没列过的不算认出过，列过的也不换成新的", async () => {
  const { service, stopAt } = openQuestions(1, BUILD);
  expect(await service.readPendingQuestionIdForAgent(agentNo(1))).toBe(cardNo(1));
  expect(service.findPendingQuestionIdForAgent?.(agentNo(1))).toBeNull();

  await service.listQuestions();
  stopAt("pnpm run deploy", "2026-12-23T09:19:00.000Z");
  const fresh = await service.readPendingQuestionIdForAgent(agentNo(1));
  expect(fresh).toBe(cardNo(1, "pnpm run deploy"));
  expect(fresh).not.toBe(cardNo(1));
  expect(service.findPendingQuestionIdForAgent?.(agentNo(1))).toBe(cardNo(1));
});

it("看板还留着一条命令的批准卡，AI 已停在另一条上：后台单独读过以后点「允许」，一个键都不按", async () => {
  const { service, stopAt, allow, keysSentTo } = openQuestions(1, BUILD);
  expect((await service.listQuestions()).questions.map((question) => question.approval?.command)).toEqual(["pnpm run build"]);
  stopAt("pnpm run deploy", "2026-12-23T09:19:00.000Z");
  await service.readPendingQuestionIdForAgent(agentNo(1));

  expect(await allow(1)).toMatchObject({ ok: false, code: "QUESTION_CHANGED" });
  expect(keysSentTo).toEqual([]);
});

it.each([
  { result: "最后没读出来", finish: (gate: PromiseWithResolvers<string | null>) => { gate.reject(new Error("ps timed out")); } },
  { result: "读到的是第一次的内容", finish: (gate: PromiseWithResolvers<string | null>) => { gate.resolve("pnpm run build"); } },
])("点了「允许」、重读记录还没读完，AI 又停在同一条命令上（$result）：一个键都不按", async ({ finish }) => {
  const { service, reads, stopAt, readWith, allow, keysSentTo } = openQuestions(1, BUILD);
  await service.listQuestions();
  const gate = Promise.withResolvers<string | null>();
  const readsBefore = reads.length;
  readWith(() => gate.promise);
  const reply = allow(1);
  await vi.waitFor(() => { expect(reads.length).toBeGreaterThan(readsBefore); });
  stopAt("pnpm run build", "2026-12-23T09:19:00.000Z");
  finish(gate);

  expect(await reply).toMatchObject({ ok: false, code: "QUESTION_CHANGED" });
  expect(keysSentTo).toEqual([]);
});

it("还是同一次调用，只是点之前停下的时间变过：照样按", async () => {
  const { service, stopAt, allow, keysSentTo } = openQuestions(1, BUILD);
  await service.listQuestions();
  stopAt("pnpm run build", "2026-12-23T09:19:00.000Z");

  expect(await allow(1)).toMatchObject({ ok: true });
  expect(keysSentTo).toEqual(["t1"]);
});
