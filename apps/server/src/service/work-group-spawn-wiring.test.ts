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
import { updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { afterEach, expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { ORIGIN_URL } from "../testing/work-groups-855-device-test-fixture.ts";
import { LOCAL_CORE_ID, WiringCore } from "../testing/work-groups-910-core-test-fixture.ts";
import { binding, sqliteTables } from "../testing/work-groups-910-test-fixture.ts";
import { createAuthService } from "./auth-service.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import { createRuntimeWorkGroupQuoteSync } from "./work-group-quote-runtime.ts";
import { wrapHerdrClientWithObserver, type HerdrActivityObserver } from "./work-group-report-labels.ts";
import { createWorkGroupService, type WorkGroupResult } from "./work-group-service.ts";

const OWNER: Identity = { kind: "owner" };
const PROJECT_ID = ProjectIdSchema.parse("repo:0123456789abcdef");
const WORKER_ROLE = RoleIdSchema.parse("worker");
const LEAD_TERMINAL = TerminalIdSchema.parse("m1:t1");
const REMOTE = "box2";
const REMOTE_ID = "box2-core-id";
const AGY_MODELS = '[ai_programs.agy]\nmodel_check_command = ["agy", "models", "--plain"]';
const LOCAL_API_BASE = ["http", "://", "127.0.0.1:47821", API_PREFIX].join("");
const WORKTREE = {
  originUrl: ORIGIN_URL,
  repoPath: "/srv/orca/repos/repo",
  worktreePath: "/srv/orca/worktrees/wg-910-mem",
  branch: "feat/910-mem",
  baseRef: "origin/main",
};

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function createTestBoardAndAuth(wiring: WiringCore, getObserver: () => HerdrActivityObserver | null) {
  const logger = createNoopLogger();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  authService.ensureOwnerToken();
  const observedClient = wrapHerdrClientWithObserver(wiring.client, getObserver);
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 200, retentionMaxHours: 1 });
  const boardService = createBoardService({
    herdrClient: observedClient,
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store, eventBus, logger, activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  return { logger, store, authService, eventBus, boardService };
}

async function setupWiringService(opts: { readonly toml: string; readonly quoteIndex?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), "orca-910-inmem-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const core = new FakeWorkGroupCore(join(root, "work"));
  await core.addTerminal("m1:t1");
  const wiring = new WiringCore(core);
  const cacheHome = join(root, ".cache");
  if (opts.quoteIndex !== false) {
    updateOwnerQuoteCache({ cacheDir: join(cacheHome, "orca-board", "owner-quote"), roots: [] });
  }
  const orchestration = await loadOrchestrationConfig({ localOverrideToml: `${AGY_MODELS}\n${opts.toml}\n` });
  let observer: HerdrActivityObserver | null = null;
  const { logger, store, authService, eventBus, boardService } = createTestBoardAndAuth(wiring, () => observer);
  const quoteSync = createRuntimeWorkGroupQuoteSync({
    herdrClient: wiring.client, herdrDispatch: wiring.dispatch, boardService, store,
    homeDir: root, env: { HOME: root, XDG_CACHE_HOME: cacheHome },
  });
  authService.onDeviceRevoked((deviceId) => {
    eventBus.closeSubscribersForDevice(deviceId);
    void quoteSync.removeMachineQuoteSnapshot(deviceId).catch((err: unknown) => {
      logger.warn("revoke_quote_cleanup_failed", { error: err instanceof Error ? err.message : String(err) });
    });
  });
  const workGroupService = createWorkGroupService({
    herdrClient: wiring.client, herdrDispatch: wiring.dispatch, boardService, store,
    configVersion: orchestration.version, roles: orchestration.roles, aiPrograms: orchestration.aiPrograms,
    accountBindings: orchestration.accountBindings, quoteSync, authService,
    getApiBaseUrl: () => LOCAL_API_BASE, allowInsecureRemoteSpawnUrl: true, logger,
  });
  observer = { onSnapshot: (s) => workGroupService.handleHerdrSnapshot(s), onEvent: (e) => workGroupService.handleHerdrFactEvent(e) };
  await boardService.start();
  cleanups.push(async () => {
    workGroupService.close(); await boardService.stop(); core.detach(); store.close();
  });
  const started = await workGroupService.startWorkGroup(OWNER, {
    projectId: PROJECT_ID, issueNumber: 910, leadTerminalId: LEAD_TERMINAL,
  });
  if (!started.ok) throw new Error("failed to start work group");
  return { wiring, authService, workGroupService, groupId: started.output.groupId, quoteSync };
}

function expectInvalidInput(res: WorkGroupResult<unknown>): string {
  expect(res).toMatchObject({ ok: false, code: "INVALID_INPUT" });
  return !res.ok && res.code !== "FORBIDDEN" ? (res.message ?? "") : "";
}

it("M4: wraps remote and local (localCore.id) spawns with account bindings and refuses missing or mismatched bindings", async () => {
  const toml = [
    "[roles.worker]",
    'account_alias = "agy-helium"',
    "max_concurrent_per_project = 2",
    binding(REMOTE_ID, "agy-helium", "agy_swap", "5"),
    binding(LOCAL_CORE_ID, "agy-helium", "agy_swap", "8"),
  ].join("\n");
  const env = await setupWiringService({ toml });
  const remoteRes = await env.workGroupService.spawnWorkGroup(OWNER, {
    groupId: env.groupId, role: WORKER_ROLE, machine: REMOTE, name: "wk-rem", worktree: WORKTREE,
  });
  expect(remoteRes.ok).toBe(true);
  const remoteArgv = env.wiring.roleRuns()[0]?.params.argv ?? [];
  expect(remoteArgv.slice(0, 5)).toEqual(["agy-swap", "run", "5", "--no-failover", "--"]);
  expect(remoteArgv).toContain("gemini-helium-high");

  const localRes = await env.workGroupService.spawnWorkGroup(OWNER, {
    groupId: env.groupId, role: WORKER_ROLE, machine: "m1", name: "wk-loc",
  });
  expect(localRes.ok).toBe(true);
  expect((env.wiring.roleRuns()[1]?.params.argv ?? []).slice(0, 5)).toEqual(["agy-swap", "run", "8", "--no-failover", "--"]);

  const badEnv = await setupWiringService({
    toml: ['[roles.worker]\naccount_alias = "agy-helium"', binding(REMOTE_ID, "agy-helium", "cswap", "5")].join("\n"),
  });
  const badRes = await badEnv.workGroupService.spawnWorkGroup(OWNER, {
    groupId: badEnv.groupId, role: WORKER_ROLE, machine: REMOTE, name: "wk-bad", worktree: WORKTREE,
  });
  expect(expectInvalidInput(badRes)).toMatch(/cswap/u);
  expect(badEnv.wiring.sideEffects()).toEqual([]);
});

it("M5: runs Gemini App preflight, reserves dual slots (with accountAlias), and rolls back cleanly when full", async () => {
  const gemToml = [
    "[roles.worker]",
    'invocation = "gemini_app"',
    'ai_program = "gemini_app"',
    'account_alias = "gemini-main"',
    "max_concurrent_per_project = 2",
    binding(REMOTE_ID, "gemini-main", "default"),
  ].join("\n");
  const failEnv = await setupWiringService({ toml: gemToml });
  failEnv.wiring.prepareMac(REMOTE, { agentDesktop: false, skill: false });
  const refused = await failEnv.workGroupService.spawnWorkGroup(OWNER, {
    groupId: failEnv.groupId, role: WORKER_ROLE, machine: REMOTE, name: "wk-gem-fail",
  });
  const refusedMsg = expectInvalidInput(refused);
  expect(refusedMsg).toMatch(/agent-desktop/u);
  expect(refusedMsg).toMatch(/gemini-task-worker|install|consent/iu);
  expect(failEnv.wiring.sideEffects()).toEqual([]);

  const okEnv = await setupWiringService({ toml: gemToml });
  okEnv.wiring.prepareMac(REMOTE);
  const first = await okEnv.workGroupService.spawnWorkGroup(OWNER, {
    groupId: okEnv.groupId, role: WORKER_ROLE, machine: REMOTE, name: "wk-gem-1",
  });
  expect(first.ok).toBe(true);
  const beforeJson = JSON.stringify(await okEnv.workGroupService.listSlots(OWNER));
  expect(beforeJson).toContain(`resource:${REMOTE_ID}:gemini_app:gemini-main`);
  expect(beforeJson).toContain(`project:${PROJECT_ID}`);

  const second = await okEnv.workGroupService.spawnWorkGroup(OWNER, {
    groupId: okEnv.groupId, role: WORKER_ROLE, machine: REMOTE, name: "wk-gem-2",
  });
  expect(expectInvalidInput(second)).toMatch(/gemini/iu);
  expect(JSON.stringify(await okEnv.workGroupService.listSlots(OWNER))).toBe(beforeJson);
  expect(okEnv.wiring.roleRuns()).toHaveLength(1);
});

it("M3b: syncs pure-hash quote snapshot before remote worktree/terminal, refuses on missing/failed sync, and skips local m1", async () => {
  const missingEnv = await setupWiringService({ toml: "", quoteIndex: false });
  const missingRemote = await missingEnv.workGroupService.spawnWorkGroup(OWNER, {
    groupId: missingEnv.groupId, role: WORKER_ROLE, machine: REMOTE, name: "wk-no-quote", worktree: WORKTREE,
  });
  expect(expectInvalidInput(missingRemote)).toMatch(/quote|snapshot/iu);
  expect(missingEnv.wiring.sideEffects()).toEqual([]);

  const localOk = await missingEnv.workGroupService.spawnWorkGroup(OWNER, {
    groupId: missingEnv.groupId, role: WORKER_ROLE, machine: "m1", name: "wk-local-ok",
  });
  expect(localOk.ok).toBe(true);

  const okEnv = await setupWiringService({ toml: "" });
  const remoteOk = await okEnv.workGroupService.spawnWorkGroup(OWNER, {
    groupId: okEnv.groupId, role: WORKER_ROLE, machine: REMOTE, name: "wk-with-quote", worktree: WORKTREE,
  });
  expect(remoteOk.ok).toBe(true);
  const snap = okEnv.wiring.settledSnapshot();
  expect(snap).toBeDefined();
  expect((snap?.mode ?? 0o777) & 0o077).toBe(0);
  expect(sqliteTables(snap?.data ?? Buffer.alloc(0))).toEqual(["docs", "meta", "postings"]);
  const wtStep = okEnv.wiring.timeline.find((e) => e.kind === "exec" && e.detail.includes("worktree add"));
  const runStep = okEnv.wiring.timeline.find((e) => e.kind === "run" && e.role);
  expect({ wt: wtStep?.quoteReady, run: runStep?.quoteReady }).toEqual({ wt: true, run: true });
  expect(await okEnv.quoteSync.sendHubHeartbeat()).toEqual({ ok: true });

  const pairing = okEnv.authService.createPairing();
  const exchanged = okEnv.authService.exchangePairing({ kind: "one_time_code", code: pairing.code });
  if (!exchanged.ok) throw new Error("pairing exchange failed");
  expect(okEnv.authService.revokeDevice(exchanged.output.device.id).ok).toBe(true);
});
