import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  TerminalIdSchema,
  type AgentId,
  type AgentProvider,
  type AgentSummary,
  type ConversationBlock,
  type ListAgentsOutput,
  type ProjectSummary,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import { collectObservedQuestions } from "./question-observed-builder.ts";
import { createQuestionService } from "./question-service.ts";

const PROJECT_1 = ProjectIdSchema.parse("local:m1:0123456789abcdef");
const AGY_AGENT = AgentIdSchema.parse("m1:t1");
const CLAUDE_AGENT = AgentIdSchema.parse("m1:t2");
const NOW_ISO = "2026-12-20T09:00:00.000Z";

function emptyStream(): AsyncGenerator<Segment5BoardEvent, void, void> {
  return (async function* () {
    const empty: readonly Segment5BoardEvent[] = [];
    for (const ev of empty) yield ev;
    await Promise.resolve();
  })();
}

function makeAgent(id: AgentId, provider: AgentProvider, name: string): AgentSummary {
  return {
    id,
    terminalId: TerminalIdSchema.parse(id),
    machineCode: LOCAL_MACHINE_CODE,
    machineLabel: null,
    projectId: PROJECT_1,
    name,
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider,
    status: "waiting",
    waitingKind: "answer",
    statusSince: NOW_ISO,
    activity: "Waiting for answer",
    turnSeq: 1,
  };
}

function makeAskToolCallBlock(toolCallId: string, question: string): ConversationBlock {
  return {
    kind: "tool_call",
    id: `tc-${toolCallId}`,
    sessionId: "sess-ask-builder",
    timestamp: NOW_ISO,
    toolCallId,
    toolName: "ask_question",
    status: "running",
    summary: "Ask owner",
    inputPreview: JSON.stringify({
      questions: [{ question, options: ["先上预发", "直接发正式"] }],
    }),
    inputTruncated: false,
    inputOutputId: null,
    fileDiff: null,
    outputPreview: null,
    outputTruncated: false,
    outputTotalBytes: null,
    outputId: null,
  };
}

function makeConversationService(
  blocksByAgent: ReadonlyMap<AgentId, readonly ConversationBlock[]>,
): ConversationService {
  return {
    getConversation: (identity, input) => {
      if (identity.kind !== "owner") {
        return Promise.resolve({
          ok: false,
          code: "FORBIDDEN",
          identity: identity.kind,
          procedure: "conversations.get",
        });
      }
      const blocks = blocksByAgent.get(input.agentId) ?? [];
      return Promise.resolve({
        ok: true,
        output: {
          agentId: input.agentId,
          serverTime: NOW_ISO,
          mode: "conversation",
          sessionId: "sess-ask-builder",
          isCurrentSession: true,
          hasPreviousSessions: false,
          conversationSeq: 1,
          hasMoreOlder: false,
          olderCursor: null,
          blocks: [...blocks],
        },
      });
    },
    listSessions: () => Promise.resolve({ ok: false, code: "AGENT_NOT_FOUND", agentId: AGY_AGENT }),
    getOutput: () => Promise.resolve({ ok: false, code: "AGENT_NOT_FOUND", agentId: AGY_AGENT }),
    subscribeConversation: () => ({ ok: false, code: "AGENT_NOT_FOUND", agentId: AGY_AGENT }),
    capturePreSendWatermark: () =>
      Promise.resolve({
        sessionId: null,
        byteOffset: null,
        liveSessionVanished: false,
        remoteForegroundDead: false,
      }),
    registerPendingOutboundMessage: () => undefined,
    untrackOutboundMessage: () => undefined,
    nudgeAfterSend: () => undefined,
    trackOutboundMessage: () => undefined,
    close: () => undefined,
  };
}

function makeBoardService(agents: readonly AgentSummary[]): BoardService {
  const project: ProjectSummary = {
    kind: "local",
    id: PROJECT_1,
    machineCode: LOCAL_MACHINE_CODE,
    name: "demo",
  };
  return {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    listAgents: (): ListAgentsOutput => ({
      serverTime: NOW_ISO,
      latestSeq: 1,
      projects: [{ ...project, agents: [...agents] }],
    }),
    markAgentRead: () => ({ ok: false, code: "AGENT_NOT_FOUND" }),
    subscribeEvents: () => emptyStream(),
    listMachineStates: () => [],
    pollMachinesOnce: () => Promise.resolve(),
    pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: (id) => {
      const found = agents.find((a) => a.id === id);
      return found !== undefined
        ? {
            summary: found,
            project,
            terminal: null,
            hcAddress: id,
            machineInfo: {
              machineCode: LOCAL_MACHINE_CODE,
              hcMachineName: null,
              machineLabel: "board-host",
              machineConnected: true,
            },
          }
        : null;
    },
    getTerminalRuntime: () => null,
    notifyConversationUpdated: () => undefined,
    onAgentLifecycleChange: () => () => undefined,
    readTerminalScreen: (terminalId) =>
      Promise.resolve({
        ok: true,
        output: {
          terminalId,
          serverTime: NOW_ISO,
          cols: 120,
          rows: 40,
          content: "",
          incomplete: false,
          incompleteReason: null,
        },
      }),
    watchTerminalScreen: (terminalId) =>
      Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId }),
  };
}

it("可达的 agy 单题带选项 ask_user 产出只读题卡且不入可答映射，不影响 claude_code", async () => {
  const agyAgent = makeAgent(AGY_AGENT, "agy", "agy-worker");
  const claudeAgent = makeAgent(CLAUDE_AGENT, "claude_code", "claude-worker");
  const boardService = makeBoardService([agyAgent, claudeAgent]);
  const conversationService = makeConversationService(
    new Map([
      [AGY_AGENT, [makeAskToolCallBlock("call-agy", "agy 这题先上预发吗？")]],
      [CLAUDE_AGENT, [makeAskToolCallBlock("call-claude", "claude 这题先上预发吗？")]],
    ]),
  );

  const collected = await collectObservedQuestions({
    boardService,
    conversationService,
    logger: createNoopLogger(),
    agentsWithActiveHook: new Set(),
    startingQuestionNumber: 1,
    nowIso: NOW_ISO,
    screenReads: { screenLane: "pull" },
  });

  const agyItem = collected.items.find((item) => item.agentId === AGY_AGENT);
  const claudeItem = collected.items.find((item) => item.agentId === CLAUDE_AGENT);
  expect(agyItem).toMatchObject({
    kind: "ask_user",
    source: "observed",
    answerableOnBoard: false,
    askUser: {
      items: [
        {
          question: "agy 这题先上预发吗？",
          allowFreeText: false,
          options: [{ label: "先上预发" }, { label: "直接发正式" }],
        },
      ],
    },
  });
  expect(agyItem !== undefined && collected.readOnlyIds.get(agyItem.id)).toBe("observed_terminal_only");
  expect(agyItem !== undefined && collected.answerableById.has(agyItem.id)).toBe(false);

  expect(claudeItem).toMatchObject({
    kind: "ask_user",
    source: "observed",
    answerableOnBoard: true,
  });
  expect(claudeItem !== undefined && collected.answerableById.has(claudeItem.id)).toBe(true);
});

it("经 questionService 提交 agy ask_user 答案时拒答且不向终端发送任何按键", async () => {
  const agyAgent = makeAgent(AGY_AGENT, "agy", "agy-worker");
  const boardService = makeBoardService([agyAgent]);
  const conversationService = makeConversationService(
    new Map([[AGY_AGENT, [makeAskToolCallBlock("call-agy-press", "agy 这题选哪个？")]]]),
  );
  const sendTerminalKeys = vi.fn(() => Promise.resolve({ status: "working", turn: 2 }));
  const herdrDispatch: HerdrDispatchPort = {
    sendToTerminal: () => Promise.reject(new Error("unexpected sendToTerminal")),
    runTerminal: () => Promise.reject(new Error("unexpected runTerminal")),
    sendTerminalKeys,
  };
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const service = createQuestionService({
    boardService,
    conversationService,
    herdrDispatch,
    store,
    logger: createNoopLogger(),
    hookIdleGraceMs: 5_000,
    resolvedRetentionMs: 5_000,
    sweepIntervalMs: 60_000,
    now: () => new Date(NOW_ISO),
  });
  try {
    const listed = await service.listQuestions();
    const agyQuestion = listed.questions.find((q) => q.agentId === AGY_AGENT);
    expect(agyQuestion?.answerableOnBoard).toBe(false);
    const result = await service.answerQuestion(
      { identity: { kind: "owner" }, origin: "board_device", boundAgentId: null },
      {
        questionId: agyQuestion?.id ?? "q:obs_missing",
        answer: {
          kind: "ask_user",
          answers: [{ question: "agy 这题选哪个？", selectedLabels: ["先上预发"] }],
        },
      },
    );
    expect(result).toMatchObject({
      ok: false,
      code: "QUESTION_NOT_ANSWERABLE_ON_BOARD",
      reason: "observed_terminal_only",
    });
    expect(sendTerminalKeys).not.toHaveBeenCalled();
  } finally {
    service.close();
    store.close();
  }
});
