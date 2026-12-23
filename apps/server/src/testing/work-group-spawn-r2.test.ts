import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOCAL_MACHINE_CODE,
  WorkGroupRosterDocSchema,
  workGroupRosterDocName,
} from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { api } from "../device-pairing-test-fixture.ts";
import { startServer } from "../index.ts";
import { PROJECT_ID, call, okJson, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { ORIGIN_URL } from "./work-groups-855-device-test-fixture.ts";
import {
  REMOTE,
  bootSpawn,
  createSpawnHarness,
  expectRefused,
  roleToken,
  spawn,
  spawnOk,
  stagedAssets,
  startedRun,
  workerBody,
} from "./work-groups-855-test-fixture.ts";
import { acquireSlotInDoc, listSlotsFromDoc, reconcileSlotsInDoc } from "../service/work-group-slots.ts";

const extraCleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (extraCleanups.length > 0) await extraCleanups.pop()?.();
  await runCleanups();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  extraCleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  updateOwnerQuoteCache({ cacheDir: join(dir, ".cache", "orca-board", "owner-quote"), roots: [] });
  return dir;
}

it("#855 R2 Fix 1: reconcileSlotsInDoc protects active pending slot holders and reclaims them after cleared", async () => {
  const h = await createSpawnHarness();
  await bootSpawn(h);
  const pendingHolder = `${LOCAL_MACHINE_CODE}:t_pending_${randomBytes(6).toString("hex")}`;
  const slotDeps = { herdrClient: h.spawn.client, herdrDispatch: h.spawn.dispatch };
  const listed = await h.spawn.client.listTerminals(true);
  const entry = { machineCode: LOCAL_MACHINE_CODE, hcMachineId: LOCAL_MACHINE_CODE, hcMachineName: LOCAL_MACHINE_CODE, state: "connected" as const };
  const machineCtx = { byCode: new Map([[LOCAL_MACHINE_CODE, entry]]), byName: new Map([[LOCAL_MACHINE_CODE, entry]]) };
  expect((await acquireSlotInDoc(slotDeps, { scope: `project:${PROJECT_ID}`, holder: pendingHolder, limit: 1 }, machineCtx)).status).toBe("acquired");

  await reconcileSlotsInDoc(slotDeps, machineCtx, listed.terminals, new Set([pendingHolder]));
  expect((await listSlotsFromDoc(h.spawn.client, machineCtx)).slots[0]?.holders.map((x) => x.holder)).toEqual([pendingHolder]);

  await reconcileSlotsInDoc(slotDeps, machineCtx, listed.terminals, new Set());
  expect((await listSlotsFromDoc(h.spawn.client, machineCtx)).slots).toEqual([]);
});

it("#855 R2 Fix 2: failure in registerSpawnedMemberInRoster kills terminal, revokes token, cleans dir, releases rebound slot, and cleans worktree", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h, { roles: "[roles.worker]\nmax_concurrent_per_project = 2\n" });
  const { groupId } = await startGroup(server);
  const killed: string[] = [];
  const removed: string[] = [];
  const dispatch = h.spawn.dispatch;
  const wrappedDispatch = {
    ...dispatch,
    killTerminal: async (p: { readonly terminal: string }) => {
      killed.push(p.terminal);
      if (dispatch.killTerminal === undefined) throw new Error("missing killTerminal");
      return dispatch.killTerminal(p);
    },
    removeTerminal: async (p: { readonly terminal: string }) => {
      removed.push(p.terminal);
      if (dispatch.removeTerminal === undefined) throw new Error("missing removeTerminal");
      return dispatch.removeTerminal(p);
    },
    setDoc: (p: Parameters<NonNullable<typeof dispatch.setDoc>>[0]) => {
      if (p.name === workGroupRosterDocName(groupId) && JSON.stringify(p.value).includes("stagedDir")) {
        return Promise.reject(new Error("simulated roster write failure"));
      }
      return dispatch.setDoc?.(p) ?? Promise.reject(new Error("missing setDoc"));
    },
  };
  const root2 = makeTempDir("orca-r2-rollback-");
  const server2 = await startServer({
    configOptions: { env: { ORCA_HOME: root2, ORCA_PORT: "0" }, homeDir: root2 },
    herdrClient: h.spawn.client,
    herdrDispatch: wrappedDispatch,
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
    boardDistDir: "",
  });
  extraCleanups.push(() => server2.stop());
  const wtPath = "/srv/orca/worktrees/wg-855-rb";
  const res = await spawn(server2, groupId, workerBody({
    name: "wk-rb",
    worktree: { originUrl: ORIGIN_URL, repoPath: "/srv/orca/repos/repo", worktreePath: wtPath, branch: "feat/855-rb", baseRef: "origin/main" },
  }));
  expect(res.status).toBe(503);
  const run = startedRun(h);
  const assets = stagedAssets(h, run);
  expect(killed).toContain(run.address);
  expect(removed).toContain(run.address);
  expect((await api(server2, "GET", "/slots", { token: assets.token })).status).toBe(401);
  expect(h.spawn.leftovers(REMOTE, assets.dir)).toEqual([]);
  expect(h.spawn.devices.fs.get(REMOTE, wtPath)).toBeUndefined();
  expect(z.object({ slots: z.array(z.unknown()) }).parse(okJson(await call(server2, "GET", "/slots"), "slots.list")).slots).toEqual([]);
});

it("#855 R2 Fix 3: server restart reconciles persisted orphan member from owg doc, revokes credential, and removes stagedDir", async () => {
  const h = await createSpawnHarness();
  const home = makeTempDir("orca-r2-restart-");
  const emptySessions = { locate: () => Promise.resolve({ kind: "empty" as const }) };
  let muteServer1 = false;
  const server1Client = {
    ...h.spawn.client,
    start: (handlers: Parameters<typeof h.spawn.client.start>[0]) =>
      h.spawn.client.start({
        ...handlers,
        onSnapshot: (s) => (muteServer1 ? Promise.resolve() : handlers.onSnapshot(s)),
        onEvent: (e) => (muteServer1 ? Promise.resolve() : handlers.onEvent(e)),
      }),
  };
  const server1 = await startServer({
    configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0" }, homeDir: home },
    herdrClient: server1Client,
    herdrDispatch: h.spawn.dispatch,
    sessionLocator: emptySessions,
    boardDistDir: "",
  });
  const { groupId } = await startGroup(server1);
  spawnOk(await spawn(server1, groupId, workerBody({ name: "wk-orphan" })), "spawn worker");
  const run = startedRun(h);
  const assets = stagedAssets(h, run);
  expect((await api(server1, "GET", "/slots", { token: assets.token })).status).toBe(200);
  expect(h.spawn.leftovers(REMOTE, assets.dir).length).toBeGreaterThan(0);

  muteServer1 = true;
  await server1.stop();
  await h.core.remove(run.address);

  const server2 = await startServer({
    configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0" }, homeDir: home },
    herdrClient: h.spawn.client,
    herdrDispatch: h.spawn.dispatch,
    sessionLocator: emptySessions,
    boardDistDir: "",
  });
  extraCleanups.push(() => server2.stop());
  const listed = await h.spawn.client.listTerminals(true);
  await server2.workGroupService.handleHerdrSnapshot({ source: "reconnect", seq: 1, terminals: listed.terminals, machines: listed.machines });

  expect((await api(server2, "GET", "/slots", { token: assets.token })).status).toBe(401);
  expect(h.spawn.leftovers(REMOTE, assets.dir)).toEqual([]);
  const roster = WorkGroupRosterDocSchema.parse(h.core.readDoc(workGroupRosterDocName(groupId)).value);
  expect(roster.members[0]?.stagedDir).toBeUndefined();
  expect(roster.members[0]?.agentId).toBeDefined();
});

it("#855 R2 Fix 4: default orchestration-tables.toml configures agy model_check_command and unverified program emits warning & log", async () => {
  const defaults = await loadOrchestrationConfig();
  expect(defaults.aiPrograms.find((p) => p.id === "agy")?.modelCheckCommand).toEqual(["agy", "models"]);

  const h = await createSpawnHarness();
  const warnings: { event: string; meta?: unknown }[] = [];
  const customLogger = {
    ...createNoopLogger(),
    warn: (event: string, meta?: Readonly<Record<string, unknown>>) => { warnings.push({ event, meta }); },
  };
  const root2 = makeTempDir("orca-r2-unverified-");
  const server = await startServer({
    configOptions: { env: { ORCA_HOME: root2, ORCA_PORT: "0" }, homeDir: root2 },
    herdrClient: h.spawn.client,
    herdrDispatch: h.spawn.dispatch,
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
    boardDistDir: "",
    logger: customLogger,
  });
  extraCleanups.push(() => server.stop());
  const { groupId } = await startGroup(server);
  const out = spawnOk(await spawn(server, groupId, { role: "verifier", machine: REMOTE, name: "vf-unverified", ticket: 855 }), "spawn verifier without model_check_command");
  expect(out.warning ?? "").toMatch(/not verified|model_check_command/iu);
  expect(warnings.some((w) => w.event === "work_group_spawn_model_unverified")).toBe(true);
});

it("#855 R2 Fix 5: printenv PATH failure refuses spawn instead of falling back to hardcoded PATH", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  const client = h.spawn.client;
  const origExec = client.execOnMachine.bind(client);
  client.execOnMachine = (params) =>
    params.argv[0] === "printenv" && params.argv[1] === "PATH"
      ? Promise.resolve(fakeHcExecResult({ code: 1, stderr: "printenv failed" }))
      : origExec(params);
  const res = await spawn(server, groupId, workerBody());
  expect(res.status).toBe(503);
  expect(res.text).toMatch(/PATH/u);
  expect(h.spawn.runs).toEqual([]);
  expect(h.spawn.writes).toEqual([]);
});

it("#855 R2 Fix 7: production mode refuses remote spawn without reachable HTTPS master URL", async () => {
  const h = await createSpawnHarness();
  const root2 = makeTempDir("orca-r2-https-");
  const server = await startServer({
    configOptions: { env: { ORCA_HOME: root2, ORCA_PORT: "0" }, homeDir: root2 },
    herdrClient: h.spawn.client,
    herdrDispatch: h.spawn.dispatch,
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
    boardDistDir: "",
    allowInsecureRemoteSpawnUrl: false,
  });
  extraCleanups.push(() => server.stop());
  const { groupId } = await startGroup(server);
  expectRefused(await spawn(server, groupId, workerBody()), "remote spawn without HTTPS", /HTTPS|Tailscale/iu);
  expect(h.spawn.runs).toEqual([]);
  expect(h.spawn.writes).toEqual([]);
});

it("#855 R2 Fix 8: other AI program model listing failure refuses spawn instead of downgrading; exit 127 treats as not installed", async () => {
  const h = await createSpawnHarness();
  const allGoogleRoles = [
    '[roles.liaison]\nai_program = "agy"\nmodel = "gemini-4-neon-high"\n',
    '[roles.verifier]\nai_program = "agy"\nmodel = "gemini-4-neon-high"\n',
    '[roles.reviewer]\nai_program = "agy"\nmodel = "gemini-helium-low"\nmin_model_tier = "light"\n',
    '[ai_programs.claude_code]\nmodel_check_command = ["claude-models", "--plain"]\n',
  ].join("\n");
  const { server } = await bootSpawn(h, { roles: allGoogleRoles });
  for (const machine of ["m1", REMOTE]) h.spawn.devices.profile(machine).models = ["gemini-helium-high", "gemini-helium-low", "gemini-4-neon-high"];
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody()), "worker spawn");

  const client = h.spawn.client;
  const origExec = client.execOnMachine.bind(client);
  let mode: "timeout" | "fail" | "not_installed" = "timeout";
  client.execOnMachine = (params) => {
    if (params.argv[0] !== "claude-models") return origExec(params);
    if (mode === "timeout") return Promise.resolve(fakeHcExecResult({ code: null, timedOut: true }));
    if (mode === "fail") return Promise.resolve(fakeHcExecResult({ code: 1, stderr: "network error" }));
    return Promise.resolve(fakeHcExecResult({ code: 127, stderr: "claude-models: command not found" }));
  };

  expectRefused(await spawn(server, groupId, { role: "reviewer", machine: REMOTE, name: "rv-timeout", ticket: 855 }), "vendor timeout", /claude_code|downgrad/iu);
  mode = "fail";
  expectRefused(await spawn(server, groupId, { role: "reviewer", machine: REMOTE, name: "rv-fail", ticket: 855 }), "vendor error", /claude_code|downgrad/iu);
  mode = "not_installed";
  expect(spawnOk(await spawn(server, groupId, { role: "reviewer", machine: REMOTE, name: "rv-127", ticket: 855 }), "vendor not installed").degradedToSameVendor).toBe(true);
});

it("#855 R2 Hardening: local:m1 project rejects remote spawn; checkDevice restricts role callers; default orca.name applied", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const localGroup = z.object({ groupId: z.string() }).parse(okJson(await call(server, "POST", "/work-groups", {
    projectId: `local:${LOCAL_MACHINE_CODE}:0123456789abcdef`,
    issueNumber: 855,
    leadTerminalId: "m1:t1",
  }), "start local group"));
  expectRefused(await spawn(server, localGroup.groupId, workerBody()), "local project remote spawn", /local projectId|machineCode/iu);
  expect(h.spawn.runs).toEqual([]);

  const { groupId } = await startGroup(server);
  expect((await api(server, "POST", `/work-groups/devices/${REMOTE}/check`, { token: roleToken(server, "worker", groupId) })).status).toBe(403);
  expect((await api(server, "POST", `/work-groups/devices/${REMOTE}/check`, { token: roleToken(server, "reviewer", groupId) })).status).toBe(403);
  expect((await api(server, "POST", `/work-groups/devices/${REMOTE}/check`, { token: roleToken(server, "lead", groupId) })).status).toBe(200);

  spawnOk(await spawn(server, groupId, { role: "worker", machine: REMOTE, ticket: 901 }), "default name spawn");
  expect(startedRun(h).params.labels?.["orca.name"]).toBe("worker-901");
});
