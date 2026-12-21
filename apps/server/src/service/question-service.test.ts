import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  TerminalIdSchema,
  type AgentId,
  type AgentSummary,
  type ConversationBlock,
  type Identity,
  type ListAgentsOutput,
  type ProjectSummary,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type { AgentLifecycleEvent, AgentLifecycleListener, BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import { createQuestionService } from "./question-service.ts";

const AGENT_1 = AgentIdSchema.parse("m1:t1");
const AGENT_2 = AgentIdSchema.parse("m1:t2");
const AGENT_FALLBACK = AgentIdSchema.parse("m1:t4");
const AGENT_LOGIN = AgentIdSchema.parse("m1:t3");
const PROJECT_1 = ProjectIdSchema.parse("local:m1:0123456789abcdef");

function emptyStream(): AsyncGenerator<Segment5BoardEvent, void, void> {
  return (async function* () {
    const empty: readonly Segment5BoardEvent[] = [];
    for (const ev of empty) yield ev;
    await Promise.resolve();
  })();
}

function makeFakeConversationService(blocksByAgent: ReadonlyMap<AgentId, readonly ConversationBlock[]>, getNowIso: () => string): ConversationService {
  return {
    getConversation: (identity, input) => {
      if (identity.kind !== "owner") {
        return Promise.resolve({ ok: false, code: "FORBIDDEN", identity: identity.kind, procedure: "conversations.get" });
      }
      const blocks = blocksByAgent.get(input.agentId);
      if (blocks === undefined) {
        return Promise.resolve({
          ok: true,
          output: {
            agentId: input.agentId, serverTime: getNowIso(), mode: "terminal_fallback",
            sessionId: null, isCurrentSession: true,
            fallbackReason: "file_unavailable", terminalId: TerminalIdSchema.parse(input.agentId),
            hasPreviousSessions: false, conversationSeq: 1,
          },
        });
      }
      return Promise.resolve({
        ok: true,
        output: {
          agentId: input.agentId, serverTime: getNowIso(), mode: "conversation", sessionId: "sess-1",
          isCurrentSession: true, hasPreviousSessions: false, conversationSeq: 1, hasMoreOlder: false,
          olderCursor: null, blocks: [...blocks],
        },
      });
    },
    listSessions: () => Promise.resolve({ ok: false, code: "AGENT_NOT_FOUND", agentId: AGENT_1 }),
    getOutput: () => Promise.resolve({ ok: false, code: "AGENT_NOT_FOUND", agentId: AGENT_1 }),
    subscribeConversation: () => ({ ok: false, code: "AGENT_NOT_FOUND", agentId: AGENT_1 }),
    capturePreSendWatermark: () => Promise.resolve({ sessionId: null, byteOffset: null, liveSessionVanished: false, remoteForegroundDead: false }),
    registerPendingOutboundMessage: () => undefined,
    untrackOutboundMessage: () => undefined,
    nudgeAfterSend: () => undefined,
    trackOutboundMessage: () => undefined,
    close: () => undefined,
  };
}

function makeHarness(overrides?: {
  readonly agents?: readonly AgentSummary[];
  readonly conversationBlocksByAgent?: ReadonlyMap<AgentId, readonly ConversationBlock[]>;
  readonly machineNeedsLogin?: boolean;
}) {
  let nowMs = Date.parse("2026-12-07T06:00:00.000Z");
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const listeners = new Set<AgentLifecycleListener>();
  const project: ProjectSummary = { kind: "local", id: PROJECT_1, machineCode: LOCAL_MACHINE_CODE, name: "demo" };
  const agentList = overrides?.agents ?? [{
    id: AGENT_1, terminalId: TerminalIdSchema.parse(AGENT_1), machineCode: LOCAL_MACHINE_CODE,
    machineLabel: null, projectId: PROJECT_1, name: "claude-hooked", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
    status: "working", waitingKind: null, statusSince: "2026-12-07T06:00:00.000Z", activity: null, turnSeq: 1,
  }];
  const boardService: BoardService = {
    start: () => Promise.resolve(), stop: () => Promise.resolve(),
    listAgents: (): ListAgentsOutput => ({
      serverTime: new Date(nowMs).toISOString(), latestSeq: 1,
      projects: agentList.length > 0 ? [{ ...project, agents: [...agentList] }] : [],
    }),
    markAgentRead: () => ({ ok: false, code: "AGENT_NOT_FOUND" }),
    subscribeEvents: () => emptyStream(),
    listMachineStates: () => overrides?.machineNeedsLogin === true
      ? [{ machineCode: "m2", hcMachineId: "rm1", hcSession: "", hcMachineName: "remote-box", host: "remote", target: "ssh remote", state: "needs_login" }]
      : [],
    pollMachinesOnce: () => Promise.resolve(), pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: (id) => {
      const found = agentList.find((a) => a.id === id);
      return found !== undefined ? { summary: found, project, terminal: null, hcAddress: "t1", machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true } } : null;
    },
    getTerminalRuntime: () => null, notifyConversationUpdated: () => undefined,
    onAgentLifecycleChange: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    readTerminalScreen: (terminalId) => Promise.resolve({
      ok: true, output: { terminalId, serverTime: new Date(nowMs).toISOString(), cols: 120, rows: 40, content: "", incomplete: false, incompleteReason: null },
    }),
    watchTerminalScreen: (terminalId) => Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId }),
  };
  const conv = overrides?.conversationBlocksByAgent !== undefined
    ? makeFakeConversationService(overrides.conversationBlocksByAgent, () => new Date(nowMs).toISOString())
    : undefined;
  const service = createQuestionService({
    boardService, ...(conv !== undefined ? { conversationService: conv } : {}),
    store, logger: createNoopLogger(), hookIdleGraceMs: 5_000, resolvedRetentionMs: 5_000, sweepIntervalMs: 60_000,
    now: () => new Date(nowMs),
  });
  return {
    service, store,
    advanceMs: (ms: number) => { nowMs += ms; },
    emitLifecycle: (ev: AgentLifecycleEvent) => { for (const fn of listeners) fn(ev); },
  };
}

it("rejects non-board_device credentials when answering and enforces cross-agent isolation", async () => {
  const h = makeHarness();
  const idA: Identity = { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: AGENT_1 };
  const idB: Identity = { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: AGENT_2 };
  const approval = { toolName: "Bash", summary: "run", command: "ls", inputPreview: null, suggestions: [] };

  expect(h.service.registerQuestion(idA, { source: "hook", kind: "approval", agentId: AGENT_2, approval })).toMatchObject({ ok: false, code: "FORBIDDEN" });
  const reg = h.service.registerQuestion(idA, { source: "hook", kind: "approval", clientRequestId: "req:same-1", approval });
  expect(reg.ok).toBe(true);
  const qid = reg.ok ? reg.output.question.id : "q:00000000";

  const dedup = h.service.registerQuestion(idA, { source: "hook", kind: "approval", clientRequestId: "req:same-1", approval });
  expect(dedup.ok && dedup.output.deduplicated && dedup.output.question.id === qid).toBe(true);
  expect(await h.service.waitQuestion(idB, { questionId: qid, timeoutSeconds: 1 })).toMatchObject({ ok: false, code: "FORBIDDEN" });
  expect(h.service.cancelQuestion(idB, { questionId: qid, reason: "caller_cancelled" })).toMatchObject({ ok: false, code: "FORBIDDEN" });

  expect(await h.service.answerQuestion({ identity: { kind: "owner" }, origin: "owner_cli_file", boundAgentId: null }, { questionId: qid, answer: { kind: "approval", decision: "allow" } })).toMatchObject({ ok: false, code: "BOARD_DEVICE_CREDENTIAL_REQUIRED" });
  expect(await h.service.answerQuestion({ identity: { kind: "owner" }, origin: "owner_env", boundAgentId: null }, { questionId: qid, answer: { kind: "approval", decision: "allow" } })).toMatchObject({ ok: false, code: "BOARD_DEVICE_CREDENTIAL_REQUIRED" });
  expect((await h.service.answerQuestion({ identity: { kind: "owner" }, origin: "board_device", boundAgentId: null }, { questionId: qid, answer: { kind: "approval", decision: "allow" } })).ok).toBe(true);
  expect(await h.service.answerQuestion({ identity: { kind: "owner" }, origin: "board_device", boundAgentId: null }, { questionId: qid, answer: { kind: "approval", decision: "deny" } })).toMatchObject({ ok: false, code: "QUESTION_ALREADY_RESOLVED" });
  expect(h.store.listBoardEventsAfter(0)).toEqual([]);
  h.service.close();
  h.store.close();
});

it("forces worker updatedPermissions destination to session and requires complete AskUserQuestion batch answers", async () => {
  const h = makeHarness();
  const idA: Identity = { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: AGENT_1 };
  const boardAuth = { identity: { kind: "owner" as const }, origin: "board_device" as const, boundAgentId: null };

  const workerReg = h.service.registerQuestion(idA, {
    source: "hook", kind: "approval", isWorkerRole: true,
    approval: {
      toolName: "Bash", summary: "Run tests", command: "pnpm test", inputPreview: null,
      suggestions: [{
        index: 0, label: "Always allow pnpm test", destination: "localSettings",
        payload: { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "pnpm test" }], behavior: "allow", destination: "localSettings" },
      }],
    },
  });
  const wQid = workerReg.ok ? workerReg.output.question.id : "q:00000000";
  const wAns = await h.service.answerQuestion(boardAuth, { questionId: wQid, answer: { kind: "approval", decision: "allow", selectedSuggestionIndexes: [0] } });
  expect(wAns.ok && wAns.output.answer.kind === "approval" ? wAns.output.answer.updatedPermissions[0]?.destination : null).toBe("session");

  const askReg = h.service.registerQuestion(idA, {
    source: "hook", kind: "ask_user",
    askUser: {
      items: [
        { question: "Pick color?", multiSelect: false, allowFreeText: true, options: [{ label: "Red" }] },
        { question: "Pick toppings?", multiSelect: true, allowFreeText: true, options: [{ label: "Cheese" }, { label: "Olives" }] },
      ],
    },
    rawClaudeQuestions: [{ question: "Pick color?" }, { question: "Pick toppings?" }],
  });
  const askId = askReg.ok ? askReg.output.question.id : "q:00000000";
  expect(await h.service.answerQuestion(boardAuth, { questionId: askId, answer: { kind: "ask_user", answers: [{ question: "Pick color?", selectedLabels: ["Red"] }] } })).toMatchObject({ ok: false, code: "INVALID_QUESTION_ANSWER" });
  expect((await h.service.answerQuestion(boardAuth, {
    questionId: askId,
    answer: { kind: "ask_user", answers: [{ question: "Pick color?", selectedLabels: [], freeText: "Custom Indigo" }, { question: "Pick toppings?", selectedLabels: ["Cheese", "Olives"] }] },
  })).ok).toBe(true);

  const waited = await h.service.waitQuestion(idA, { questionId: askId, timeoutSeconds: 1 });
  expect(waited.ok && waited.output.status === "answered" ? waited.output.claudeHookOutput : null).toEqual({
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: {
        behavior: "allow",
        updatedInput: {
          questions: [{ question: "Pick color?" }, { question: "Pick toppings?" }],
          answers: { "Pick color?": "Custom Indigo", "Pick toppings?": "Cheese, Olives" },
        },
      },
    },
  });
  h.service.close();
  h.store.close();
});

it("withdraws hook questions on waiting->non-waiting transition or idle grace while keeping CLI role questions", async () => {
  const h = makeHarness();
  const hookId: Identity = { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: AGENT_1 };
  const roleId: Identity = { kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE, projectId: PROJECT_1, workGroupId: null, issueNumber: null };

  const hookReg = h.service.registerQuestion(hookId, {
    source: "hook", kind: "approval", approval: { toolName: "Edit", summary: "edit", command: null, inputPreview: null, suggestions: [] },
  });
  const cliReg = h.service.registerQuestion(roleId, {
    source: "cli", kind: "ask_user", askUser: { items: [{ question: "Confirm release?", multiSelect: false, allowFreeText: true, options: [{ label: "Yes" }] }] },
  });
  const hQid = hookReg.ok ? hookReg.output.question.id : "q:00000000";
  const cQid = cliReg.ok ? cliReg.output.question.id : "q:00000000";

  h.emitLifecycle({ kind: "updated", agentId: AGENT_1, status: "working", statusSince: "2026-12-07T06:00:00.000Z", turnSeq: 1 });
  expect((await h.service.listQuestions()).questions.some((q) => q.id === hQid)).toBe(true);

  h.emitLifecycle({ kind: "updated", agentId: AGENT_1, status: "waiting", statusSince: "2026-12-07T06:00:01.000Z", turnSeq: 1 });
  h.emitLifecycle({ kind: "updated", agentId: AGENT_1, status: "working", statusSince: "2026-12-07T06:00:02.000Z", turnSeq: 1 });
  expect(await h.service.waitQuestion(hookId, { questionId: hQid, timeoutSeconds: 1 })).toMatchObject({ ok: true, output: { status: "cancelled", reason: "agent_left_waiting" } });
  expect((await h.service.listQuestions()).questions.map((q) => q.id)).toEqual([cQid]);

  const hook2 = h.service.registerQuestion(hookId, {
    source: "hook", kind: "approval", approval: { toolName: "Bash", summary: "run", command: "id", inputPreview: null, suggestions: [] },
  });
  const hQid2 = hook2.ok ? hook2.output.question.id : "q:00000000";
  h.advanceMs(6_000);
  h.service.sweepStaleQuestionsOnce();
  expect(await h.service.waitQuestion(hookId, { questionId: hQid2, timeoutSeconds: 1 })).toMatchObject({ ok: true, output: { status: "cancelled", reason: "hook_disconnected" } });
  h.service.close();
  h.store.close();
});

it("marks extracted observed manual questions answerable, keeps fallback/login read-only, and rejects free text on observed items", async () => {
  const h = makeHarness({
    agents: [
      { id: AGENT_2, terminalId: TerminalIdSchema.parse(AGENT_2), machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: PROJECT_1, name: "claude-manual", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code", status: "waiting", waitingKind: "answer", statusSince: "2026-12-07T05:57:00.000Z", activity: "Asking", turnSeq: 1 },
      { id: AGENT_FALLBACK, terminalId: TerminalIdSchema.parse(AGENT_FALLBACK), machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: PROJECT_1, name: "agy-fallback", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "agy", status: "waiting", waitingKind: "approval", statusSince: "2026-12-07T05:58:00.000Z", activity: "Manual prompt", turnSeq: 1 },
      { id: AGENT_LOGIN, terminalId: TerminalIdSchema.parse(AGENT_LOGIN), machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: PROJECT_1, name: "claude-login", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code", status: "waiting", waitingKind: "login", statusSince: "2026-12-07T05:59:00.000Z", activity: "Sign in required", turnSeq: 1 },
    ],
    conversationBlocksByAgent: new Map([[
      AGENT_2,
      [{
        kind: "tool_call", id: "tc-1", sessionId: "sess-1", timestamp: "2026-12-07T05:57:00.000Z",
        toolCallId: "call-1", toolName: "ask_question", status: "running", summary: "Ask owner",
        inputPreview: JSON.stringify({ questions: [{ question: "Ship today?", options: ["Yes", "No"] }] }),
        inputTruncated: false, inputOutputId: null, fileDiff: null, outputPreview: null, outputTruncated: false, outputTotalBytes: null, outputId: null,
      }],
    ]]),
    machineNeedsLogin: true,
  });

  const listed = await h.service.listQuestions();
  expect(listed.totalCount).toBe(4);
  expect(listed.questions[0]).toMatchObject({ source: "observed", answerableOnBoard: true, kind: "ask_user", agentId: AGENT_2, askUser: { items: [{ question: "Ship today?", allowFreeText: false }] } });
  expect(listed.questions[1]).toMatchObject({ source: "observed", answerableOnBoard: false, kind: "approval", agentId: AGENT_FALLBACK });
  expect(listed.questions[2]).toMatchObject({ source: "observed", answerableOnBoard: false, kind: "login", agentId: AGENT_LOGIN });
  expect(listed.questions[2]?.observedFallbackScreen).toBeUndefined();
  expect(listed.questions[3]).toMatchObject({ source: "observed", answerableOnBoard: false, kind: "login", agentId: null, machineCode: "m2" });

  const boardAuth = { identity: { kind: "owner" as const }, origin: "board_device" as const, boundAgentId: null };
  const obsAskId = listed.questions[0]?.id ?? "q:obs_fallback";
  const obsFallbackId = listed.questions[1]?.id ?? "q:obs_unparsed";
  const loginId = listed.questions[2]?.id ?? "q:login_fallback";

  expect(await h.service.answerQuestion(boardAuth, { questionId: obsAskId, answer: { kind: "ask_user", answers: [{ question: "Ship today?", selectedLabels: [], freeText: "maybe" }] } })).toMatchObject({ ok: false, code: "OBSERVED_FREE_TEXT_NOT_ALLOWED" });
  expect(await h.service.answerQuestion(boardAuth, { questionId: obsAskId, answer: { kind: "ask_user", answers: [{ question: "Ship today?", selectedLabels: ["Yes"] }] } })).toMatchObject({ ok: false, code: "OBSERVED_SCREEN_MISMATCH" });
  expect(await h.service.answerQuestion(boardAuth, { questionId: obsFallbackId, answer: { kind: "approval", decision: "allow" } })).toMatchObject({ ok: false, code: "QUESTION_NOT_ANSWERABLE_ON_BOARD", reason: "observed_terminal_only" });
  expect(await h.service.answerQuestion(boardAuth, { questionId: loginId, answer: { kind: "approval", decision: "allow" } })).toMatchObject({ ok: false, code: "QUESTION_NOT_ANSWERABLE_ON_BOARD", reason: "login_on_machine" });
  h.service.close();
  h.store.close();
});

it("keeps multi-item observed ask_user questions read-only and rejects key answering", async () => {
  const h = makeHarness({
    agents: [
      { id: AGENT_2, terminalId: TerminalIdSchema.parse(AGENT_2), machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: PROJECT_1, name: "claude-multi", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code", status: "waiting", waitingKind: "answer", statusSince: "2026-12-07T05:57:00.000Z", activity: "Asking batch", turnSeq: 1 },
    ],
    conversationBlocksByAgent: new Map([[
      AGENT_2,
      [{
        kind: "tool_call", id: "tc-multi", sessionId: "sess-1", timestamp: "2026-12-07T05:57:00.000Z",
        toolCallId: "call-multi", toolName: "AskUserQuestion", status: "running", summary: "Ask batch",
        inputPreview: JSON.stringify({
          questions: [
            { question: "First?", options: ["A", "B"] },
            { question: "Second?", options: ["C", "D"] },
          ],
        }),
        inputTruncated: false, inputOutputId: null, fileDiff: null, outputPreview: null, outputTruncated: false, outputTotalBytes: null, outputId: null,
      }],
    ]]),
  });

  const listed = await h.service.listQuestions();
  expect(listed.questions[0]).toMatchObject({ source: "observed", answerableOnBoard: false, kind: "ask_user", agentId: AGENT_2 });
  const multiId = listed.questions[0]?.id ?? "q:obs_multi";
  const boardAuth = { identity: { kind: "owner" as const }, origin: "board_device" as const, boundAgentId: null };
  expect(await h.service.answerQuestion(boardAuth, {
    questionId: multiId,
    answer: {
      kind: "ask_user",
      answers: [
        { question: "First?", selectedLabels: ["A"] },
        { question: "Second?", selectedLabels: ["C"] },
      ],
    },
  })).toMatchObject({ ok: false, code: "QUESTION_NOT_ANSWERABLE_ON_BOARD", reason: "observed_terminal_only" });
  h.service.close();
  h.store.close();
});
