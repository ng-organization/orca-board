import {
  DEFAULT_ORCHESTRATION_LIMITS,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type AccountBindingEntry,
  type AiProgramEntry,
  type Identity,
  type RoleEntry,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { expect, it, onTestFinished } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { RemoteExecParams } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { GitCommandOutcome } from "../adapters/project-resolver-git.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { createMemoryBoard } from "../testing/work-group-memory-board-test-fixture.ts";
import { SpawnCore } from "../testing/work-group-spawn-core-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { SupervisorCore, createFakeClock } from "../testing/work-groups-supervisor-core-test-fixture.ts";
import type { BoardService } from "./board-service.ts";
import { checkWaitAllWorkGroupsAccess, resolvePermittedWaitAllGroupIds } from "./work-group-access.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { WorkGroupSupervisor } from "./work-group-supervisor.ts";

const PROJECT_A = ProjectIdSchema.parse("repo:0123456789abcdef");
const PROJECT_B = ProjectIdSchema.parse("repo:fedcba9876543210");
const GROUP_A = "wg-1030-groupa";
const GROUP_B = "wg-1030-groupb";
const SHA = "a".repeat(64);

const AI_PROGRAMS: readonly AiProgramEntry[] = [
  { id: "agy", mode: "cli", defaultMachine: "m1", adapter: "builtin:agy", command: ["agy"], modelVendorRules: { gemini: "google" }, statusReporting: "osc7501" },
];

const LEAD_ROLE: RoleEntry = {
  id: "lead", layer: 2, displayName: "Lead", summary: "Lead", invocation: "cli", aiProgram: "agy",
  model: "gemini-4-neon-high", canSpawnChildren: true, mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "read_only",
};

const BINDINGS: readonly AccountBindingEntry[] = [
  { machineId: "m1", accountAlias: "acct-alpha", adapter: "custom", command: "acct-run", extraArgs: ["--account", "acct-alpha"] },
  { machineId: "m1", accountAlias: "acct-bravo", adapter: "custom", command: "acct-run", extraArgs: ["--account", "acct-bravo"] },
];

const ROLES: readonly RoleEntry[] = [
  {
    id: "liaison", layer: 1, displayName: "Liaison", summary: "Liaison", invocation: "cli", aiProgram: "agy",
    model: "gemini-helium-high", canSpawnChildren: false, mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "read_only",
  },
  {
    id: "dispatcher", layer: 1, displayName: "Dispatcher", summary: "Dispatcher", invocation: "cli", aiProgram: "agy",
    model: "gemini-4-neon-high", canSpawnChildren: true, mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "read_only",
  },
  LEAD_ROLE,
  {
    id: "worker", layer: 2, displayName: "Worker", summary: "Worker", invocation: "cli", aiProgram: "agy",
    model: "gemini-helium-high", canSpawnChildren: false, mustDifferVendorFrom: [], escalateQuestionsToParent: true, toolPolicy: "worker",
  },
];

const NOOP_LOGGER: ServerLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  operation: () => undefined,
  usage: () => undefined,
  registerRemoteMachines: () => undefined,
  getDroppedCount: () => 0,
};

const STUB_BOARD: Pick<BoardService, "listMachineStates"> = {
  listMachineStates: () => [],
};

const STUB_STORE: Pick<StoragePort, "ensureMachineCode"> = {
  ensureMachineCode: () => "m2",
};

function makeRoster(groupId: WorkGroupRosterDoc["groupId"], projectId: WorkGroupRosterDoc["projectId"], leadTerminalId: string): WorkGroupRosterDoc {
  return {
    groupId,
    projectId,
    issueNumber: 1030,
    issueQueue: [1030],
    completedIssues: [],
    leadTerminalId,
    configVersion: SHA,
    createdAt: "2026-12-20T07:00:00.000Z",
    members: [],
    worktrees: [],
    scratchDirs: [],
    pendingCleanupDirs: [],
    isolatedSessions: [],
  };
}

function createUnitSupervisor(core: FakeWorkGroupCore, nowMsRef: { value: number }) {
  return new WorkGroupSupervisor({
    herdrClient: core.client,
    herdrDispatch: core.dispatch,
    boardService: STUB_BOARD,
    store: STUB_STORE,
    roles: ROLES,
    aiPrograms: [],
    accountBindings: [],
    enablePeriodicPatrol: false,
    getLocalCoreId: () => "hub-core-id",
    logger: NOOP_LOGGER,
    now: () => new Date(nowMsRef.value),
  });
}

it("enforces waitAll access control and permitted group filtering by identity", () => {
  const owner: Identity = { kind: "owner" };
  const liaison: Identity = { kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE, projectId: PROJECT_A, workGroupId: null, issueNumber: null };
  const dispatcher: Identity = { kind: "role", role: "dispatcher", machineCode: LOCAL_MACHINE_CODE, projectId: PROJECT_A, workGroupId: `m1:${GROUP_A}`, issueNumber: 1030 };
  const worker: Identity = { kind: "role", role: "worker", machineCode: LOCAL_MACHINE_CODE, projectId: PROJECT_A, workGroupId: `m1:${GROUP_A}`, issueNumber: 1030 };
  const standalone: Identity = { kind: "standalone_agent", agentId: "m1:t1", machineCode: LOCAL_MACHINE_CODE };

  expect(checkWaitAllWorkGroupsAccess(owner, ROLES)).toBeNull();
  expect(checkWaitAllWorkGroupsAccess(liaison, ROLES)).toBeNull();
  expect(checkWaitAllWorkGroupsAccess(dispatcher, ROLES)).toBeNull();
  expect(checkWaitAllWorkGroupsAccess(worker, ROLES)).toMatchObject({ ok: false, code: "FORBIDDEN" });
  expect(checkWaitAllWorkGroupsAccess(standalone, ROLES)).toMatchObject({ ok: false, code: "FORBIDDEN" });

  const rosters = [makeRoster(GROUP_A, PROJECT_A, "t1"), makeRoster(GROUP_B, PROJECT_B, "t2")];
  expect(resolvePermittedWaitAllGroupIds(owner, rosters)).toBeNull();
  expect([...(resolvePermittedWaitAllGroupIds(liaison, rosters) ?? [])]).toEqual([GROUP_A]);
  expect([...(resolvePermittedWaitAllGroupIds(worker, rosters) ?? [])]).toEqual([GROUP_A]);
});

it("filters notices by groupIds without losing other groups and deduplicates liaison pushes", async () => {
  const core = new FakeWorkGroupCore("/tmp/fake-supervisor");
  const nowMsRef = { value: Date.UTC(2026, 11, 20, 8, 0, 0) };
  await core.addTerminal("t1", { "orca.role": "lead" });
  await core.addTerminal("t2", { "orca.role": "lead" });
  await core.addTerminal("t9", { "orca.role": "liaison" });
  core.writeDocDirect("owg-index", { groups: [GROUP_A, GROUP_B] });
  core.writeDocDirect(workGroupRosterDocName(GROUP_A), makeRoster(GROUP_A, PROJECT_A, "t1"));
  core.writeDocDirect(workGroupRosterDocName(GROUP_B), makeRoster(GROUP_B, PROJECT_B, "t2"));
  core.writeDocDirect(workGroupInboxDocName(GROUP_A), {
    groupId: GROUP_A,
    entries: [{ id: "t5#1", seq: 1, time: "2026-12-20T08:00:00.000Z", from: "t5", role: "worker", kind: "done", summary: "A done", links: [], read: false }],
  });
  core.writeDocDirect(workGroupInboxDocName(GROUP_B), {
    groupId: GROUP_B,
    entries: [{ id: "t6#1", seq: 1, time: "2026-12-20T08:00:00.000Z", from: "t6", role: "worker", kind: "done", summary: "B done", links: [], read: false }],
  });

  const supervisor = createUnitSupervisor(core, nowMsRef);
  try {
    const onlyA = await supervisor.waitAll({
      timeoutSeconds: 1,
      includeMainAhead: true,
      requestedGroupIds: [GROUP_A],
      resolvePermittedGroupIds: () => null,
    });
    expect(onlyA.reason).toBe("notices");
    expect(onlyA.notices.map((n) => n.groupId)).toEqual([GROUP_A]);

    const onlyB = await supervisor.waitAll({
      timeoutSeconds: 1,
      includeMainAhead: true,
      requestedGroupIds: [GROUP_B],
      resolvePermittedGroupIds: () => null,
    });
    expect(onlyB.reason).toBe("notices");
    expect(onlyB.notices.map((n) => n.groupId)).toEqual([GROUP_B]);

    expect(core.sendsTo("t9")).toHaveLength(2);
    await supervisor.patrol({ includeMainAhead: true });
    expect(core.sendsTo("t9")).toHaveLength(2);

    const controller = new AbortController();
    controller.abort();
    const aborted = await supervisor.waitAll(
      { timeoutSeconds: 10, includeMainAhead: true, requestedGroupIds: undefined, resolvePermittedGroupIds: () => null },
      controller.signal,
    );
    expect(aborted).toEqual({ timedOut: false, reason: "aborted", notices: [] });
  } finally {
    supervisor.close();
  }
});

it("relaunches quota-exhausted lead once, enforces cooldown gap, and detects stalled leads without duplicate spam", async () => {
  const base = new FakeWorkGroupCore("/tmp/fake-supervisor-quota");
  const clock = createFakeClock();
  const core = new SupervisorCore(base, clock);
  await base.addTerminal("t1", { "orca.role": "lead", "orca.name": "lead-q", "orca.account": "acct-alpha" });
  await base.addTerminal("t9", { "orca.role": "liaison" });
  base.writeDocDirect("owg-index", { groups: [GROUP_A] });
  base.writeDocDirect(workGroupRosterDocName(GROUP_A), makeRoster(GROUP_A, PROJECT_A, "m1:t1"));
  base.writeDocDirect(workGroupInboxDocName(GROUP_A), {
    groupId: GROUP_A,
    entries: [{ id: "t7#1", seq: 1, time: "2026-12-20T08:00:00.000Z", from: "t7", role: "worker", kind: "done", summary: "handoff-item", links: [], read: false }],
  });

  // 重起负责人要先投放设置和凭证：投放的命令和写文件由假设备应答，凭证服务是内存里真的那个。
  const devices = new SpawnCore(base);
  const herdrClient = { ...core.client, execOnMachine: (params: RemoteExecParams) => devices.client.execOnMachine(params) };
  const herdrDispatch: HerdrDispatchPort = {
    ...core.dispatch, writeFile: (params) => devices.dispatch.writeFile?.(params) ?? Promise.reject(new Error("fake devices have no file.write")),
  };
  const board = createMemoryBoard(herdrClient, NOOP_LOGGER);
  onTestFinished(() => board.close());
  const supervisor = new WorkGroupSupervisor({
    herdrClient, herdrDispatch, boardService: STUB_BOARD, store: STUB_STORE,
    authService: board.authService, getApiBaseUrl: () => "local-api",
    cleanupTracker: new WorkGroupCleanupTracker({ herdrClient, authService: board.authService, logger: NOOP_LOGGER }),
    roles: ROLES, aiPrograms: AI_PROGRAMS, accountBindings: BINDINGS, enablePeriodicPatrol: false,
    limits: { ...DEFAULT_ORCHESTRATION_LIMITS, quotaRelaunchGapMinutes: 30 },
    getLocalCoreId: () => "hub-core-id", logger: NOOP_LOGGER, now: clock.now,
  });
  try {
    core.setScreen("t1", "Wait until quota resets (in 2h).");
    await core.setStatus("t1", "blocked");
    const first = await supervisor.waitAll({ timeoutSeconds: 0.1, includeMainAhead: true, requestedGroupIds: undefined, resolvePermittedGroupIds: () => null });
    expect(first.notices.map((n) => n.kind)).toContain("quota_relaunched");
    expect(core.runs).toHaveLength(1);
    const newAddr = core.runs[0]?.address ?? "";
    expect(WorkGroupRosterDocSchema.parse(base.readDoc(workGroupRosterDocName(GROUP_A)).value).leadTerminalId).toBe(newAddr);

    clock.advanceMinutes(5);
    core.setScreen(newAddr, "Wait until quota resets (in 2h).");
    await core.setStatus(newAddr, "blocked");
    await supervisor.patrol({ includeMainAhead: true });
    expect(core.runs).toHaveLength(1);

    clock.advanceMinutes(30);
    await supervisor.patrol({ includeMainAhead: true });
    expect(core.runs).toHaveLength(2);
    const secondAddr = core.runs[1]?.address ?? "";
    await core.setStatus(secondAddr, "done");
    clock.advanceMinutes(21);
    const stalled = await supervisor.waitAll({ timeoutSeconds: 0.1, includeMainAhead: true, requestedGroupIds: undefined, resolvePermittedGroupIds: () => null });
    expect(stalled.notices.filter((n) => n.kind === "lead_stalled")).toHaveLength(1);
    clock.advanceMinutes(20);
    const after = await supervisor.waitAll({ timeoutSeconds: 0.05, includeMainAhead: true, requestedGroupIds: undefined, resolvePermittedGroupIds: () => null });
    expect(after.notices.filter((n) => n.kind === "lead_stalled")).toEqual([]);
  } finally {
    supervisor.close();
  }
});

it("honors includeMainAhead=false without dropping main_ahead notices for subsequent callers", async () => {
  const core = new FakeWorkGroupCore("/tmp/fake-supervisor-main");
  const clock = createFakeClock();
  const gitRunner = (cwd: string, args: readonly string[]): Promise<GitCommandOutcome> => {
    if (args[0] === "fetch") return Promise.resolve({ ok: true, stdout: "" });
    if (args[0] === "rev-parse" && cwd === "/deployed") return Promise.resolve({ ok: true, stdout: "aaa1111\n" });
    if (args[0] === "rev-parse") return Promise.resolve({ ok: true, stdout: "bbb2222\n" });
    if (args[0] === "rev-list") return Promise.resolve({ ok: true, stdout: "1\n" });
    if (args[0] === "diff") return Promise.resolve({ ok: true, stdout: "src/app.ts\n" });
    return Promise.resolve({ ok: true, stdout: "bbb2222 feat: update app\n" });
  };
  const supervisor = new WorkGroupSupervisor({
    herdrClient: core.client, herdrDispatch: core.dispatch, boardService: STUB_BOARD, store: STUB_STORE,
    roles: ROLES, aiPrograms: AI_PROGRAMS, accountBindings: [], enablePeriodicPatrol: false,
    mainAheadWatches: [{ id: "demo", repoDir: "/repo", deployedDir: "/deployed", remote: "origin", branch: "main", ignorePatterns: ["docs/**", "*.md"] }],
    runGit: gitRunner, getLocalCoreId: () => "hub-core-id", logger: NOOP_LOGGER, now: clock.now,
  });
  try {
    await supervisor.patrol({ includeMainAhead: true });
    const filteredOut = await supervisor.waitAll({ timeoutSeconds: 0.02, includeMainAhead: false, requestedGroupIds: undefined, resolvePermittedGroupIds: () => null });
    expect(filteredOut.timedOut).toBe(true);
    const received = await supervisor.waitAll({ timeoutSeconds: 0.1, includeMainAhead: true, requestedGroupIds: undefined, resolvePermittedGroupIds: () => null });
    expect(received.notices.map((n) => n.kind)).toEqual(["main_ahead"]);
  } finally {
    supervisor.close();
  }
});

it("skips read inbox entries and does not replay them after supervisor restart", async () => {
  const core = new FakeWorkGroupCore("/tmp/fake-supervisor-read-skip");
  const nowMsRef = { value: Date.UTC(2026, 11, 20, 8, 0, 0) };
  await core.addTerminal("t1", { "orca.role": "lead" });
  await core.addTerminal("t9", { "orca.role": "liaison" });
  core.writeDocDirect("owg-index", { groups: [GROUP_A] });
  core.writeDocDirect(workGroupRosterDocName(GROUP_A), makeRoster(GROUP_A, PROJECT_A, "t1"));
  const readEntry = { id: "t5#1", seq: 1, time: "2026-12-20T07:50:00.000Z", from: "t5", role: "worker", kind: "done", summary: "historical read report", links: [], read: true };
  const unreadEntry = { id: "t5#2", seq: 2, time: "2026-12-20T08:00:00.000Z", from: "t5", role: "worker", kind: "done", summary: "fresh unread report", links: [], read: false };
  core.writeDocDirect(workGroupInboxDocName(GROUP_A), { groupId: GROUP_A, entries: [readEntry, unreadEntry] });

  const first = createUnitSupervisor(core, nowMsRef);
  try {
    const out = await first.waitAll({ timeoutSeconds: 0.05, includeMainAhead: false, requestedGroupIds: undefined, resolvePermittedGroupIds: () => null });
    expect(out.notices.map((n) => n.summary)).toEqual(["fresh unread report"]);
    expect(core.sendsTo("t9")).toHaveLength(1);
    expect(core.sendsTo("t9")[0]?.text).toContain("fresh unread report");
  } finally {
    first.close();
  }

  core.writeDocDirect(workGroupInboxDocName(GROUP_A), { groupId: GROUP_A, entries: [readEntry, { ...unreadEntry, read: true }] });
  const restarted = createUnitSupervisor(core, nowMsRef);
  try {
    const afterRestart = await restarted.waitAll({ timeoutSeconds: 0.03, includeMainAhead: false, requestedGroupIds: undefined, resolvePermittedGroupIds: () => null });
    expect(afterRestart).toEqual({ timedOut: true, reason: "timeout", notices: [] });
    expect(core.sendsTo("t9")).toHaveLength(1);
  } finally {
    restarted.close();
  }
});

it("额度用完自动换了负责人：新负责人是另一个终端，一起来就停在确认框上照样叫醒对接", async () => {
  const base = new FakeWorkGroupCore("/tmp/fake-supervisor-relaunched");
  const clock = createFakeClock();
  const core = new SupervisorCore(base, clock);
  await base.addTerminal("t1", { "orca.role": "lead", "orca.name": "lead-old", "orca.account": "acct-alpha" });
  await base.addTerminal("t9", { "orca.role": "liaison" });
  base.writeDocDirect("owg-index", { groups: [GROUP_A] });
  base.writeDocDirect(workGroupRosterDocName(GROUP_A), makeRoster(GROUP_A, PROJECT_A, "m1:t1"));
  const devices = new SpawnCore(base);
  const herdrClient = { ...core.client, execOnMachine: (params: RemoteExecParams) => devices.client.execOnMachine(params) };
  const told: string[] = [];
  const herdrDispatch: HerdrDispatchPort = {
    ...core.dispatch,
    writeFile: (params) => devices.dispatch.writeFile?.(params) ?? Promise.reject(new Error("fake devices have no file.write")),
    sendToTerminal: (params) => { told.push(`${params.terminal} ${params.text}`); return core.dispatch.sendToTerminal(params); },
  };
  const board = createMemoryBoard(herdrClient, NOOP_LOGGER);
  onTestFinished(() => board.close());
  const supervisor = new WorkGroupSupervisor({
    herdrClient, herdrDispatch, boardService: STUB_BOARD, store: STUB_STORE,
    authService: board.authService, getApiBaseUrl: () => "local-api",
    cleanupTracker: new WorkGroupCleanupTracker({ herdrClient, authService: board.authService, logger: NOOP_LOGGER }),
    roles: ROLES, aiPrograms: AI_PROGRAMS, accountBindings: BINDINGS, enablePeriodicPatrol: false,
    getLocalCoreId: () => "hub-core-id", logger: NOOP_LOGGER, now: clock.now,
  });
  onTestFinished(() => { supervisor.close(); });
  supervisor.setOwnerPush(() => Promise.resolve(true));
  core.setScreen("t1", "Wait until quota resets (in 2h).");
  await core.setStatus("t1", "blocked");
  await supervisor.patrol({ includeMainAhead: false });
  const newAddr = core.runs[0]?.address ?? "";
  expect(told.join("\n")).toContain("quota_relaunched");

  clock.advanceMinutes(1);
  core.setScreen(newAddr, "");
  await core.setStatus(newAddr, "blocked");
  await supervisor.patrol({ includeMainAhead: false });
  expect(told.filter((line) => line.startsWith("t9 [orca:watchdog]") && line.includes(newAddr))).toHaveLength(1);
});
