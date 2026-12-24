import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_PREFIX,
  ProjectIdSchema,
  RoleIdSchema,
  TerminalIdSchema,
  type Identity,
} from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { loadServerConfig } from "../adapters/config.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createCoreBoardAndWorkGroups } from "../server-bootstrap.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { ORIGIN_URL } from "../testing/work-groups-855-device-test-fixture.ts";
import { WiringCore } from "../testing/work-groups-910-core-test-fixture.ts";
import { createAuthService } from "./auth-service.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import type { WorkGroupQuoteSync } from "./work-group-quote-sync.ts";
import { createWorkGroupService } from "./work-group-service.ts";
import { buildEffectiveSlotReservations } from "./work-group-spawn-wiring.ts";

const OWNER: Identity = { kind: "owner" };
const PROJECT_ID = ProjectIdSchema.parse("repo:0123456789abcdef");
const WORKER_ROLE = RoleIdSchema.parse("worker");
const LEAD_TERMINAL = TerminalIdSchema.parse("m1:t1");
const REMOTE = "box2";
const REMOTE_ID = "box2-core-id";
const AGY_MODELS = '[ai_programs.agy]\nmodel_check_command = ["agy", "models", "--plain"]';
const LOCAL_API_BASE = ["http", "://", "127.0.0.1:47821", API_PREFIX].join("");

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

it("R2: exposes removeMachineQuoteSnapshot with warn on failure and skips dev: ids in onDeviceRevoked", async () => {
  const warnings: { event: string; fields?: Record<string, unknown> }[] = [];
  const logger = {
    ...createNoopLogger(),
    warn: (event: string, fields?: Record<string, unknown>) => {
      warnings.push({ event, ...(fields !== undefined ? { fields } : {}) });
    },
  };
  const root = mkdtempSync(join(tmpdir(), "orca-910-r2-rm-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const core = new FakeWorkGroupCore(join(root, "work"));
  await core.addTerminal("m1:t1");
  const wiring = new WiringCore(core);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  authService.ensureOwnerToken();
  const orchestration = await loadOrchestrationConfig({ localOverrideToml: `${AGY_MODELS}\n` });
  const config = loadServerConfig({ homeDir: root, env: { HOME: root } });
  const { boardService, workGroupService } = createCoreBoardAndWorkGroups({
    config,
    orchestration,
    getOrchestration: () => orchestration,
    herdrClient: wiring.client,
    herdrDispatch: wiring.dispatch,
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store, authService, getApiBaseUrl: () => LOCAL_API_BASE, getRemoteApiBaseUrl: () => null,
    allowInsecureRemoteSpawnUrl: true, logger, homeOpt: { homeDir: root }, nowOpt: {},
  });
  await boardService.start();
  cleanups.push(async () => {
    workGroupService.close(); await boardService.stop(); core.detach(); store.close();
  });

  // Revoking paired dev: device skips removeMachineQuoteSnapshot and logs no quote-removal warning.
  const pairing = authService.createPairing();
  const exchanged = authService.exchangePairing({ kind: "one_time_code", code: pairing.code });
  if (!exchanged.ok) throw new Error("pairing exchange failed");
  expect(exchanged.output.device.id.startsWith("dev:")).toBe(true);
  expect(authService.revokeDevice(exchanged.output.device.id).ok).toBe(true);
  expect(warnings.filter((w) => w.event === "work_group_quote_snapshot_remove_failed")).toEqual([]);

  // Explicit removeMachineQuoteSnapshot succeeds for connected remote machine and warns on failure.
  expect(await workGroupService.removeMachineQuoteSnapshot(REMOTE)).toEqual({ ok: true });
  const failRm = await workGroupService.removeMachineQuoteSnapshot("ghost-machine");
  expect(failRm.ok).toBe(false);
  expect(
    warnings.some(
      (w) => w.event === "work_group_quote_snapshot_remove_failed" && w.fields?.["machine"] === "ghost-machine",
    ),
  ).toBe(true);
});

it("R2: hard-refuses local gemini_app when localCore.id is missing and forces limit=1 on duplicate resource scope", async () => {
  const gemToml = [
    "[roles.worker]",
    'invocation = "gemini_app"',
    'ai_program = "gemini_app"',
    "max_concurrent_per_project = 2",
  ].join("\n");
  const orchestration = await loadOrchestrationConfig({ localOverrideToml: `${AGY_MODELS}\n${gemToml}\n` });
  const workerRole = orchestration.roles.find((r) => r.id === "worker");
  const gemProg = orchestration.aiPrograms.find((p) => p.id === "gemini_app");
  if (workerRole === undefined || gemProg === undefined) throw new Error("missing gemini worker/program");

  const missingCore = buildEffectiveSlotReservations({
    roster: {
      groupId: "wg-910-local", projectId: PROJECT_ID, issueNumber: 910, issueQueue: [], completedIssues: [], leadTerminalId: LEAD_TERMINAL,
      configVersion: orchestration.version, createdAt: "2026-12-19T00:00:00.000Z", members: [], worktrees: [],
      scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
    },
    validated: {
      role: workerRole,
      program: gemProg,
      target: { isLocal: true, machineCode: "m1", hcMachineName: "m1", hcMachineId: null },
    },
    extraScopes: undefined,
  });
  expect(missingCore).toMatchObject({ ok: false, code: "INVALID_INPUT", field: "machine" });
  expect("message" in missingCore ? (missingCore.message ?? "") : "").toMatch(/localCore\.id/u);

  const dupScope = buildEffectiveSlotReservations({
    roster: {
      groupId: "wg-910-limit", projectId: PROJECT_ID, issueNumber: 910, issueQueue: [], completedIssues: [], leadTerminalId: LEAD_TERMINAL,
      configVersion: orchestration.version, createdAt: "2026-12-19T00:00:00.000Z", members: [], worktrees: [],
      scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
    },
    validated: {
      role: workerRole,
      program: gemProg,
      target: { isLocal: false, machineCode: "m2", hcMachineName: REMOTE, hcMachineId: REMOTE_ID },
    },
    extraScopes: [`resource:${REMOTE_ID}:gemini_app`],
  });
  expect(dupScope).toMatchObject({ ok: true });
  const specs = dupScope.ok ? dupScope.specs : [];
  expect(specs.find((s) => s.scope === `resource:${REMOTE_ID}:gemini_app`)).toEqual({
    scope: `resource:${REMOTE_ID}:gemini_app`,
    limit: 1,
  });
});

async function setupNoSyncContext(warnings: string[]) {
  const logger = { ...createNoopLogger(), warn: (event: string) => { warnings.push(event); } };
  const root = mkdtempSync(join(tmpdir(), "orca-910-r2-nosync-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const core = new FakeWorkGroupCore(join(root, "work"));
  await core.addTerminal("m1:t1");
  const wiring = new WiringCore(core);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  authService.ensureOwnerToken();
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 1 });
  const boardService = createBoardService({
    herdrClient: wiring.client,
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store, eventBus, logger, activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  const orchestration = await loadOrchestrationConfig({ localOverrideToml: `${AGY_MODELS}\n` });
  const noSyncService = createWorkGroupService({
    herdrClient: wiring.client, herdrDispatch: wiring.dispatch, boardService, store,
    configVersion: orchestration.version, roles: orchestration.roles, aiPrograms: orchestration.aiPrograms,
    authService, getApiBaseUrl: () => LOCAL_API_BASE, allowInsecureRemoteSpawnUrl: true, logger,
  });
  await boardService.start();
  cleanups.push(async () => {
    noSyncService.close(); await boardService.stop(); core.detach(); store.close();
  });
  return { wiring, boardService, store, authService, logger, orchestration, noSyncService };
}

it("R2: hard-refuses remote spawn when quoteSync is missing and warns on removeMachineQuoteSnapshot without quoteSync", async () => {
  const warnings: string[] = [];
  const ctx = await setupNoSyncContext(warnings);
  const started = await ctx.noSyncService.startWorkGroup(OWNER, {
    projectId: PROJECT_ID, issueNumber: 910, leadTerminalId: LEAD_TERMINAL,
  });
  if (!started.ok) throw new Error("failed to start work group");
  const refused = await ctx.noSyncService.spawnWorkGroup(OWNER, {
    groupId: started.output.groupId, role: WORKER_ROLE, machine: REMOTE, name: "wk-no-sync",
  });
  expect(refused).toMatchObject({ ok: false, code: "INVALID_INPUT" });
  expect("message" in refused ? (refused.message ?? "") : "").toMatch(/quote.*snapshot|snapshot.*quote/iu);
  expect(ctx.wiring.sideEffects()).toEqual([]);

  expect((await ctx.noSyncService.removeMachineQuoteSnapshot(REMOTE)).ok).toBe(false);
  expect(warnings).toContain("work_group_quote_snapshot_remove_failed");

  const ensureSpy = vi.fn<WorkGroupQuoteSync["ensureMachineQuoteSnapshot"]>(() =>
    Promise.resolve({ ok: false, reason: "disk full" }),
  );
  const failingSync: WorkGroupQuoteSync = {
    ensureMachineQuoteSnapshot: ensureSpy,
    notifyOwnerConversationUpdated: () => undefined,
    sendHubHeartbeat: () => Promise.resolve({ ok: true }),
    removeMachineQuoteSnapshot: () => Promise.resolve({ ok: true }),
    close: () => undefined,
    dispose: () => undefined,
  };
  const syncService = createWorkGroupService({
    herdrClient: ctx.wiring.client, herdrDispatch: ctx.wiring.dispatch, boardService: ctx.boardService, store: ctx.store,
    configVersion: ctx.orchestration.version, roles: ctx.orchestration.roles, aiPrograms: ctx.orchestration.aiPrograms,
    quoteSync: failingSync, authService: ctx.authService, getApiBaseUrl: () => LOCAL_API_BASE, allowInsecureRemoteSpawnUrl: true, logger: ctx.logger,
  });
  cleanups.push(() => { syncService.close(); });
  const failRes = await syncService.spawnWorkGroup(OWNER, {
    groupId: started.output.groupId, role: WORKER_ROLE, machine: REMOTE, name: "wk-fail-sync",
  });
  expect(failRes.ok).toBe(false);
  expect(ensureSpy).toHaveBeenCalledWith(REMOTE);
  expect(ctx.wiring.sideEffects()).toEqual([]);
});

async function setupGeminiSpawnContext() {
  const root = mkdtempSync(join(tmpdir(), "orca-910-r3-gem-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const core = new FakeWorkGroupCore(join(root, "work"));
  await core.addTerminal("m1:t1");
  const wiring = new WiringCore(core);
  wiring.prepareMac("m1");
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  authService.ensureOwnerToken();
  const gemToml = [
    "[roles.worker]",
    'invocation = "gemini_app"',
    'ai_program = "gemini_app"',
    "max_concurrent_per_project = 2",
  ].join("\n");
  const orchestration = await loadOrchestrationConfig({ localOverrideToml: `${AGY_MODELS}\n${gemToml}\n` });
  const config = loadServerConfig({ homeDir: root, env: { HOME: root } });
  const { boardService, workGroupService } = createCoreBoardAndWorkGroups({
    config,
    orchestration,
    getOrchestration: () => orchestration,
    herdrClient: wiring.client,
    herdrDispatch: wiring.dispatch,
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store, authService, getApiBaseUrl: () => LOCAL_API_BASE, getRemoteApiBaseUrl: () => null,
    allowInsecureRemoteSpawnUrl: true, logger, homeOpt: { homeDir: root }, nowOpt: {},
  });
  await boardService.start();
  cleanups.push(async () => {
    workGroupService.close(); await boardService.stop(); core.detach(); store.close();
  });
  const started = await workGroupService.startWorkGroup(OWNER, {
    projectId: PROJECT_ID, issueNumber: 910, leadTerminalId: LEAD_TERMINAL,
  });
  if (!started.ok) throw new Error("failed to start work group");
  return { wiring, workGroupService, groupId: started.output.groupId };
}

it("R3: omits --cwd (and never passes /tmp) when spawning gemini_app without worktree, and passes --cwd <worktreePath> when provided", async () => {
  const noWt = await setupGeminiSpawnContext();
  const resNoWt = await noWt.workGroupService.spawnWorkGroup(OWNER, {
    groupId: noWt.groupId, role: WORKER_ROLE, machine: "m1", name: "wk-gem-no-wt",
  });
  expect(resNoWt.ok, JSON.stringify(resNoWt)).toBe(true);
  const argvNoWt = noWt.wiring.spawn.runs.find((r) => r.params.labels?.["orca.role"] === "worker")?.params.argv ?? [];
  expect(argvNoWt.length).toBeGreaterThan(0);
  expect(argvNoWt).not.toContain("--cwd");
  expect(argvNoWt).not.toContain("/tmp");

  const wtPath = "/srv/orca/worktrees/wg-910-gem";
  const withWt = await setupGeminiSpawnContext();
  const resWithWt = await withWt.workGroupService.spawnWorkGroup(OWNER, {
    groupId: withWt.groupId,
    role: WORKER_ROLE,
    machine: "m1",
    name: "wk-gem-with-wt",
    worktree: {
      originUrl: ORIGIN_URL,
      repoPath: "/srv/orca/repos/repo",
      worktreePath: wtPath,
      branch: "feat/910-gem",
      baseRef: "origin/main",
    },
  });
  expect(resWithWt.ok, JSON.stringify(resWithWt)).toBe(true);
  const argvWithWt = withWt.wiring.spawn.runs.find((r) => r.params.labels?.["orca.role"] === "worker")?.params.argv ?? [];
  const cwdIdx = argvWithWt.indexOf("--cwd");
  expect(cwdIdx).toBeGreaterThanOrEqual(0);
  expect(argvWithWt[cwdIdx + 1]).toBe(wtPath);
});
