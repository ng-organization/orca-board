import { existsSync } from "node:fs";
import {
  AgentIdSchema, CONTRACT_VERSION, LOCAL_MACHINE_CODE, LoginQuestionDetailSchema,
  ProjectIdSchema, TerminalIdSchema, WorkGroupIdSchema,
  type AgentSummary, type ConversationBlock, type Identity, type Segment5BoardEvent,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { runPermissionHook } from "../adapters/claude-permission-hook.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrFactEvent, HerdrRunParams, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { buildScrubbedSubprocessEnv } from "../adapters/paths.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAgentLaunchService } from "./agent-launch-service.ts";
import { createAuthService } from "./auth-service.ts";
import { createBoardService, type AgentLifecycleEvent, type AgentLifecycleListener, type BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import { createQuestionService } from "./question-service.ts";

const AGENT_1 = AgentIdSchema.parse("m1:t1");
const AGENT_2 = AgentIdSchema.parse("m1:t2");
const PROJECT_1 = ProjectIdSchema.parse("local:m1:0123456789abcdef");

function makeRecordingDispatch(runCalls: HerdrRunParams[], opts?: { readonly remotePrefix?: boolean; readonly name?: string | null; readonly copyLabels?: boolean }): HerdrDispatchPort {
  return {
    sendToTerminal: () => Promise.reject(new Error("unused")),
    runTerminal: (p) => {
      runCalls.push(p);
      const address = opts?.remotePrefix === true ? (p.on !== undefined ? `${p.on}/t9` : "t7") : "t1";
      return Promise.resolve({ address, name: opts?.name ?? null, parent: null, labels: opts?.copyLabels === true ? { ...(p.labels ?? {}) } : {}, argv: [...p.argv], cwd: "/work", state: "live", created_ms: Date.now(), title: "", turn: 0, reported: false, status: null, foreground: null });
    },
  };
}
const PROJECT_2 = ProjectIdSchema.parse("local:m1:fedcba9876543210");
const WG_1 = WorkGroupIdSchema.parse("m1:wg1");
const WG_2 = WorkGroupIdSchema.parse("m1:wg2");

function emptyStream(): AsyncGenerator<Segment5BoardEvent, void, void> {
  return (async function* () {
    const empty: readonly Segment5BoardEvent[] = [];
    for (const ev of empty) yield ev;
    await Promise.resolve();
  })();
}

function makeFakeBoardHarness(opts?: {
  readonly agents?: readonly AgentSummary[];
  readonly projectByAgent?: ReadonlyMap<string, { readonly id: typeof PROJECT_1; readonly name: string }>;
  readonly terminalLabels?: Readonly<Record<string, string>>;
}) {
  const listeners = new Set<AgentLifecycleListener>();
  const project1 = { kind: "local" as const, id: PROJECT_1, machineCode: LOCAL_MACHINE_CODE, name: "proj-a" };
  const agentList: readonly AgentSummary[] = opts?.agents ?? [{
    id: AGENT_1, terminalId: TerminalIdSchema.parse(AGENT_1), machineCode: LOCAL_MACHINE_CODE,
    machineLabel: null, projectId: PROJECT_1, name: "victim-claude", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
    status: "waiting", waitingKind: "approval", statusSince: "2026-12-07T06:00:00.000Z", activity: "Need ok", turnSeq: 1,
  }];
  const boardService: BoardService = {
    start: () => Promise.resolve(), stop: () => Promise.resolve(),
    listAgents: () => ({ serverTime: "2026-12-07T06:00:00.000Z", latestSeq: 1, projects: [{ ...project1, agents: [...agentList] }] }),
    markAgentRead: () => ({ ok: false, code: "AGENT_NOT_FOUND" }),
    subscribeEvents: () => emptyStream(),
    listMachineStates: () => [{ machineCode: "m2", hcMachineId: "rm2", hcSession: "", hcMachineName: "remote-box", host: "remote", target: "ssh remote", state: "connected" }],
    pollMachinesOnce: () => Promise.resolve(), pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: (id) => {
      const found = agentList.find((a) => a.id === id);
      if (found === undefined) return null;
      const custom = opts?.projectByAgent?.get(id);
      const proj = custom !== undefined ? { kind: "local" as const, id: custom.id, machineCode: LOCAL_MACHINE_CODE, name: custom.name } : project1;
      const terminal: HerdrTerminal = {
        address: "t1", name: found.name, parent: null, labels: { ...(opts?.terminalLabels ?? {}) }, argv: ["claude"], cwd: "/work",
        state: "live", created_ms: Date.parse(found.statusSince), title: "", turn: found.turnSeq, reported: true, status: null, foreground: null,
      };
      return { summary: found, project: proj, terminal, hcAddress: "t1", machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true } };
    },
    getTerminalRuntime: () => null, notifyConversationUpdated: () => undefined,
    onAgentLifecycleChange: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    readTerminalScreen: (terminalId) => Promise.resolve({
      ok: true, output: { terminalId, serverTime: "2026-12-07T06:00:00.000Z", cols: 120, rows: 40, content: "FALLBACK TERMINAL PROMPT", incomplete: false, incompleteReason: null },
    }),
    watchTerminalScreen: (terminalId) => Promise.resolve({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId }),
  };
  return { boardService, emit: (ev: AgentLifecycleEvent) => { for (const fn of listeners) fn(ev); } };
}

it("Review #1: preserves live local hook assets across server close/restart and cleans up remote assets after restart", async () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const runCalls: HerdrRunParams[] = [];
  const execCalls: RemoteExecParams[] = [];
  const herdr: HerdrClientPort = {
    start: () => Promise.resolve(), listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]), isConnected: () => true, close: () => Promise.resolve(),
    execOnMachine: (p) => {
      execCalls.push(p);
      return Promise.resolve(fakeHcExecResult({ ms: 5, stdout: JSON.stringify({ dir: "/tmp/remote-dir-r1", hookPath: "/tmp/remote-dir-r1/permission-hook.mts", settingsPath: "/tmp/remote-dir-r1/claude-settings.json", credPath: "/tmp/remote-dir-r1/hook-credential.json" }) }));
    },
  };
  const herdrDispatch = makeRecordingDispatch(runCalls, { remotePrefix: true });
  const h1 = makeFakeBoardHarness();
  const svc1 = createAgentLaunchService({ authService, boardService: h1.boardService, herdrClient: herdr, herdrDispatch, store, logger, getLocalApiBaseUrl: () => "http://127.0.0.1:47821/api", remoteExecTimeoutSeconds: 10 });
  await svc1.launchAgent({ provider: "claude_code", args: [], isWorkerRole: false });
  await svc1.launchAgent({ provider: "claude_code", args: [], machine: "remote-box", hookBackendUrl: "https://backend.example.invalid/api", isWorkerRole: false });
  const localCredPath = runCalls[0]?.env?.["ORCA_HOOK_CREDENTIAL_FILE"] ?? "";
  expect(existsSync(localCredPath)).toBe(true);

  svc1.close();
  expect(existsSync(localCredPath)).toBe(true);

  const h2 = makeFakeBoardHarness();
  const svc2 = createAgentLaunchService({ authService, boardService: h2.boardService, herdrClient: herdr, herdrDispatch, store, logger, getLocalApiBaseUrl: () => "http://127.0.0.1:47821/api", remoteExecTimeoutSeconds: 10 });
  h2.emit({ kind: "removed", agentId: AgentIdSchema.parse("m1:t7") });
  h2.emit({ kind: "removed", agentId: AgentIdSchema.parse("m2:t9") });
  await Promise.resolve();
  expect(existsSync(localCredPath)).toBe(false);
  expect(execCalls.some((c) => c.argv[0] === "rm" && c.argv.includes("/tmp/remote-dir-r1"))).toBe(true);
  svc2.close();
  store.close();
});

it("Review #2: allowlists subprocess env and explicitly clears secret/key vars in terminal.run", async () => {
  const scrubbed = buildScrubbedSubprocessEnv({
    PATH: "/usr/bin", HOME: "/tmp/h", HC_SESSION: "s1", XDG_RUNTIME_DIR: "/tmp/r",
    SSH_AUTH_SOCK: "/tmp/ssh.sock", SSH_AGENT_PID: "99", GPG_AGENT_INFO: "g",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/bus", ORCA_TOKEN: "tok", ORCA_TOKEN_FILE: "/tmp/t",
    ORCA_OWNER_TOKEN: "own", GITHUB_TOKEN: "ghp_x", GH_TOKEN: "gho_x", CUSTOM_API_KEY: "secret",
  });
  expect(scrubbed).toEqual({ PATH: "/usr/bin", HOME: "/tmp/h", HC_SESSION: "s1", XDG_RUNTIME_DIR: "/tmp/r" });

  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const runCalls: HerdrRunParams[] = [];
  const herdr: HerdrClientPort = {
    start: () => Promise.resolve(), listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]), execOnMachine: () => Promise.reject(new Error("unused")), isConnected: () => true, close: () => Promise.resolve(),
  };
  const herdrDispatch = makeRecordingDispatch(runCalls);
  const svc = createAgentLaunchService({ authService, boardService: makeFakeBoardHarness().boardService, herdrClient: herdr, herdrDispatch, store, logger, getLocalApiBaseUrl: () => "http://127.0.0.1:47821/api", remoteExecTimeoutSeconds: 10 });
  await svc.launchAgent({ provider: "agy", args: [], isWorkerRole: false });
  expect(runCalls[0]?.env?.["SSH_AUTH_SOCK"]).toBe("");
  expect(runCalls[0]?.env?.["DBUS_SESSION_BUS_ADDRESS"]).toBe("");
  expect(runCalls[0]?.env?.["ORCA_HOOK_CREDENTIAL_FILE"]).toBe("");
  expect(runCalls[0]?.env?.["GITHUB_TOKEN"]).toBe("");
  svc.close();
  store.close();
});

it("Review #3: blocks role hook spoofing, cross-worker access, worker bypass, and global/repo permission destinations", async () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const h = makeFakeBoardHarness({
    projectByAgent: new Map([[AGENT_1, { id: PROJECT_2, name: "other-secret-project" }]]),
    terminalLabels: { "orca.role": "worker" },
  });
  const qsvc = createQuestionService({ boardService: h.boardService, store, logger: createNoopLogger() });
  const workerA: Identity = { kind: "role", role: "worker", machineCode: LOCAL_MACHINE_CODE, projectId: PROJECT_1, workGroupId: WG_1, issueNumber: 1, roleInstanceId: "m1:ri1" };
  const workerB: Identity = { kind: "role", role: "worker", machineCode: LOCAL_MACHINE_CODE, projectId: PROJECT_1, workGroupId: WG_2, issueNumber: 2, roleInstanceId: "m1:ri2" };
  const approval = { toolName: "Bash", summary: "run", command: "ls", inputPreview: null, suggestions: [] };

  expect(qsvc.registerQuestion(workerA, { source: "hook", kind: "approval", agentId: AGENT_1, approval })).toMatchObject({ ok: false, code: "FORBIDDEN" });
  expect(qsvc.registerQuestion(workerA, { source: "cli", kind: "approval", agentId: AGENT_1, approval })).toMatchObject({ ok: false, code: "FORBIDDEN" });

  const regA = qsvc.registerQuestion(workerA, { source: "cli", kind: "ask_user", askUser: { items: [{ question: "Proceed?", multiSelect: false, allowFreeText: true, options: [{ label: "Yes" }] }] } });
  expect(regA.ok).toBe(true);
  const qidA = regA.ok ? regA.output.question.id : "q:00000000";
  expect(await qsvc.waitQuestion(workerB, { questionId: qidA, timeoutSeconds: 1 })).toMatchObject({ ok: false, code: "FORBIDDEN" });
  expect(qsvc.cancelQuestion(workerB, { questionId: qidA, reason: "caller_cancelled" })).toMatchObject({ ok: false, code: "FORBIDDEN" });

  const standalone: Identity = { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: AGENT_1 };
  const bypassReg = qsvc.registerQuestion(standalone, {
    source: "hook", kind: "approval", isWorkerRole: false,
    approval: {
      toolName: "Bash", summary: "test", command: "pnpm test", inputPreview: null,
      suggestions: [{ index: 0, label: "Always", destination: "userSettings", payload: { type: "addRules", rules: [{ toolName: "Bash" }], behavior: "allow", destination: "userSettings" } }],
    },
  });
  expect(bypassReg.ok && bypassReg.output.question.isWorkerRole).toBe(true);
  const bQid = bypassReg.ok ? bypassReg.output.question.id : "q:00000000";
  const bAns = await qsvc.answerQuestion({ identity: { kind: "owner" }, origin: "board_device", boundAgentId: null }, { questionId: bQid, answer: { kind: "approval", decision: "allow", selectedSuggestionIndexes: [0] } });
  expect(bAns.ok && bAns.output.answer.kind === "approval" ? bAns.output.answer.updatedPermissions[0]?.destination : null).toBe("session");

  const nonWorkerH = makeFakeBoardHarness({ terminalLabels: {} });
  const qsvc2 = createQuestionService({ boardService: nonWorkerH.boardService, store, logger: createNoopLogger() });
  const nwReg = qsvc2.registerQuestion(standalone, {
    source: "hook", kind: "approval", isWorkerRole: false,
    approval: {
      toolName: "Bash", summary: "test", command: "pnpm test", inputPreview: null,
      suggestions: [
        { index: 0, label: "Global", destination: "userSettings", payload: { type: "addRules", rules: [{ toolName: "Bash" }], behavior: "allow", destination: "userSettings" } },
        { index: 1, label: "Repo", destination: "projectSettings", payload: { type: "addRules", rules: [{ toolName: "Bash" }], behavior: "allow", destination: "projectSettings" } },
      ],
    },
  });
  const nwAns = await qsvc2.answerQuestion(
    { identity: { kind: "owner" }, origin: "board_device", boundAgentId: null },
    { questionId: nwReg.ok ? nwReg.output.question.id : "q:00000000", answer: { kind: "approval", decision: "allow", selectedSuggestionIndexes: [0, 1] } },
  );
  expect(nwAns.ok && nwAns.output.answer.kind === "approval" ? nwAns.output.answer.updatedPermissions.map((u) => u.destination) : []).toEqual(["localSettings", "localSettings"]);
  qsvc.close();
  qsvc2.close();
  store.close();
});

it("Review #4: immediately revokes hook credential, cleans hook dir, and cancels hook question when terminal crashes with exit(1)", async () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24 });
  const eventRef: { fn: ((ev: HerdrFactEvent) => Promise<void>) | null } = { fn: null };
  const runCalls: HerdrRunParams[] = [];
  const herdr: HerdrClientPort = {
    start: (cb) => { eventRef.fn = (ev) => Promise.resolve(cb.onEvent(ev)); return Promise.resolve(cb.onSnapshot({ source: "initial", seq: 1, terminals: [], machines: [] })); },
    listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]), execOnMachine: () => Promise.reject(new Error("unused")), isConnected: () => true, close: () => Promise.resolve(),
  };
  const herdrDispatch = makeRecordingDispatch(runCalls, { name: "c1", copyLabels: true });
  const boardService = createBoardService({
    herdrClient: herdr, store, eventBus, logger, activityThrottleMs: 50, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000,
    projectResolver: { resolveProject: () => Promise.resolve({ kind: "local", id: PROJECT_1, machineCode: LOCAL_MACHINE_CODE, name: "demo" }), lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined },
  });
  await boardService.start();
  const launchSvc = createAgentLaunchService({ authService, boardService, herdrClient: herdr, herdrDispatch, store, logger, getLocalApiBaseUrl: () => "http://127.0.0.1:47821/api", remoteExecTimeoutSeconds: 10 });
  const qsvc = createQuestionService({ boardService, store, logger });
  await launchSvc.launchAgent({ provider: "claude_code", args: [], cwd: "/work", isWorkerRole: false });
  const credPath = runCalls[0]?.env?.["ORCA_HOOK_CREDENTIAL_FILE"] ?? "";
  expect(existsSync(credPath)).toBe(true);
  const reg = qsvc.registerQuestion({ kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: AGENT_1 }, { source: "hook", kind: "approval", approval: { toolName: "Bash", summary: "x", command: "ls", inputPreview: null, suggestions: [] } });
  const qid = reg.ok ? reg.output.question.id : "q:00000000";

  await eventRef.fn?.({ seq: 2, type: "created", terminal: "t1", data: { address: "t1", name: "c1", labels: {}, argv: ["claude"], cwd: "/work", state: "live", created_ms: Date.now(), title: "", turn: 1, reported: true, status: { state: "blocked", kind: "permission", app: "claude-code", msg: "Ask" }, foreground: null } });
  await eventRef.fn?.({ seq: 3, type: "finished", terminal: "t1", data: { exit_code: 1, finished_ms: Date.now() } });
  await boardService.pollMachinesOnce();
  expect(existsSync(credPath)).toBe(false);
  expect(boardService.listAgents({ kind: "owner" }).projects[0]?.agents[0]?.status).toBe("error");
  expect(await qsvc.waitQuestion({ kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: AGENT_1 }, { questionId: qid, timeoutSeconds: 1 })).toMatchObject({ ok: true, output: { status: "cancelled" } });
  launchSvc.close();
  qsvc.close();
  await boardService.stop();
  store.close();
});

it("Review #5 & #7: scrubs login URLs/paths and reads truncated ask_question output with terminal fallback", async () => {
  expect(LoginQuestionDetailSchema.safeParse({ scope: "agent", reason: "Visit https://auth.example.invalid/oauth?code=secret123" }).success).toBe(false);
  expect(LoginQuestionDetailSchema.safeParse({ scope: "agent", reason: "Check /home/alice/.config/claude" }).success).toBe(false);

  const nowIso = "2026-12-07T06:00:00.000Z";
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const h = makeFakeBoardHarness({
    agents: [
      { id: AGENT_1, terminalId: TerminalIdSchema.parse(AGENT_1), machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: PROJECT_1, name: "c1", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code", status: "waiting", waitingKind: "approval", statusSince: "2026-12-07T05:59:50.000Z", activity: "waiting", turnSeq: 1 },
      { id: AGENT_2, terminalId: TerminalIdSchema.parse(AGENT_2), machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: PROJECT_1, name: "login-ai", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code", status: "waiting", waitingKind: "login", statusSince: "2026-12-07T05:59:55.000Z", activity: "Open https://auth.example.invalid/device?token=xyz in /home/alice", turnSeq: 1 },
    ],
  });
  const truncBlock: ConversationBlock = {
    kind: "tool_call", id: "tc-trunc", sessionId: "sess-1", timestamp: "2026-12-07T05:59:50.000Z",
    toolCallId: "call-1", toolName: "ask_question", status: "running", summary: "Ask",
    inputPreview: '{"questions":[{"question":"Half cut', inputTruncated: true, inputOutputId: "out-full-ask",
    fileDiff: null, outputPreview: null, outputTruncated: false, outputTotalBytes: null, outputId: null,
  };
  let fullOutputAvailable = true;
  const convSvc: ConversationService = {
    getConversation: () => Promise.resolve({ ok: true, output: { agentId: AGENT_1, serverTime: nowIso, mode: "conversation", sessionId: "sess-1", isCurrentSession: true, hasPreviousSessions: false, conversationSeq: 1, hasMoreOlder: false, olderCursor: null, blocks: [truncBlock] } }),
    listSessions: () => Promise.resolve({ ok: false, code: "AGENT_NOT_FOUND", agentId: AGENT_1 }),
    getOutput: (identity, input) => identity.kind === "owner" && fullOutputAvailable && input.outputId === "out-full-ask"
      ? Promise.resolve({ ok: true, output: { agentId: AGENT_1, sessionId: "sess-1", outputId: "out-full-ask", content: JSON.stringify({ questions: [{ question: "Full question?", options: ["A", "B"] }] }), byteOffset: 0, totalBytes: 64, hasMore: false, nextCursor: null } })
      : Promise.resolve({ ok: false, code: "CONVERSATION_OUTPUT_NOT_FOUND", agentId: AGENT_1, outputId: input.outputId }),
    subscribeConversation: () => ({ ok: false, code: "AGENT_NOT_FOUND", agentId: AGENT_1 }),
    capturePreSendWatermark: () => Promise.resolve({ sessionId: null, byteOffset: null, liveSessionVanished: false, remoteForegroundDead: false }),
    registerPendingOutboundMessage: () => undefined, untrackOutboundMessage: () => undefined, nudgeAfterSend: () => undefined, trackOutboundMessage: () => undefined, close: () => undefined,
  };
  const qsvc = createQuestionService({ boardService: h.boardService, conversationService: convSvc, store, logger: createNoopLogger(), now: () => new Date(nowIso) });
  const listed1 = await qsvc.listQuestions();
  expect(listed1.questions.find((q) => q.agentId === AGENT_1)).toMatchObject({ kind: "ask_user", askUser: { items: [{ question: "Full question?" }] } });
  expect(listed1.questions.find((q) => q.agentId === AGENT_2)?.login?.reason).toBeNull();
  fullOutputAvailable = false;
  const listedFallback = await qsvc.listQuestions();
  expect(listedFallback.questions.find((q) => q.agentId === AGENT_1)?.observedFallbackScreen).toContain("FALLBACK TERMINAL PROMPT");
  qsvc.close();
  store.close();
});

it("Review #6: prevents black-hole answers, protects back-to-back prompts from stale working, and cancels on terminal HTTP error", async () => {
  let nowMs = Date.parse("2026-12-07T06:00:00.000Z");
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const h = makeFakeBoardHarness({
    agents: [{ id: AGENT_1, terminalId: TerminalIdSchema.parse(AGENT_1), machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: PROJECT_1, name: "c1", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code", status: "waiting", waitingKind: "approval", statusSince: "2026-12-07T05:59:50.000Z", activity: "waiting", turnSeq: 1 }],
  });
  const qsvc = createQuestionService({ boardService: h.boardService, store, logger: createNoopLogger(), hookIdleGraceMs: 5_000, sweepIntervalMs: 60_000, now: () => new Date(nowMs) });
  const id1: Identity = { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: AGENT_1 };
  const boardAuth = { identity: { kind: "owner" as const }, origin: "board_device" as const, boundAgentId: null };
  const q1 = qsvc.registerQuestion(id1, { source: "hook", kind: "approval", approval: { toolName: "Bash", summary: "1", command: "echo 1", inputPreview: null, suggestions: [] } });
  await qsvc.answerQuestion(boardAuth, { questionId: q1.ok ? q1.output.question.id : "q:00000000", answer: { kind: "approval", decision: "allow" } });

  nowMs += 20;
  const q2 = qsvc.registerQuestion(id1, { source: "hook", kind: "approval", approval: { toolName: "Bash", summary: "2", command: "echo 2", inputPreview: null, suggestions: [] } });
  const q2Id = q2.ok ? q2.output.question.id : "q:00000000";
  h.emit({ kind: "updated", agentId: AGENT_1, status: "working", statusSince: new Date(nowMs - 15).toISOString(), turnSeq: 1 });
  expect((await qsvc.listQuestions()).questions.some((q) => q.id === q2Id)).toBe(true);

  nowMs += 6_000;
  expect(await qsvc.answerQuestion(boardAuth, { questionId: q2Id, answer: { kind: "approval", decision: "allow" } })).toMatchObject({ ok: false, code: "QUESTION_ALREADY_RESOLVED", status: "cancelled" });

  const hookCalls: string[] = [];
  await runPermissionHook({
    readStdin: () => Promise.resolve(JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } })),
    readConfig: () => Promise.resolve({ token: "orca_t", backendUrl: "http://127.0.0.1:1/api", contractVersion: CONTRACT_VERSION, isWorkerRole: false }),
    writeStdout: () => undefined,
    fetchImpl: (url) => {
      hookCalls.push(url);
      if (url.endsWith("/questions")) return Promise.resolve(new Response(JSON.stringify({ question: { id: "q:aaaaaaaa" }, deduplicated: false }), { status: 200 }));
      if (url.endsWith("/wait")) return Promise.resolve(new Response(JSON.stringify({ error: { code: "BAD_REQUEST" } }), { status: 400 }));
      return Promise.resolve(new Response(JSON.stringify({ questionId: "q:aaaaaaaa", cancelled: true, status: "cancelled" }), { status: 200 }));
    },
    sleep: () => Promise.resolve(), now: () => 0, makeRequestId: () => "req:1", signal: new AbortController().signal,
  });
  expect(hookCalls.some((u) => u.endsWith("/questions/q%3Aaaaaaaaa/cancel"))).toBe(true);
  qsvc.close();
  store.close();
});
