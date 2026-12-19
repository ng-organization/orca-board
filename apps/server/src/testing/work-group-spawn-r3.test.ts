import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AiProgramEntrySchema,
  LOCAL_MACHINE_CODE,
  WorkGroupRosterDocSchema,
  workGroupRosterDocName,
} from "@orca-board/contract";
import { updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { api } from "../device-pairing-test-fixture.ts";
import { startServer } from "../index.ts";
import { createTargetModelChecker, listTargetDeviceModels } from "../service/work-group-model-check.ts";
import { acquireSlotInDoc, listSlotsFromDoc, reconcileSlotsInDoc } from "../service/work-group-slots.ts";
import { PROJECT_ID, call, okJson, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { REMOTE, bootSpawn, createSpawnHarness, spawn, spawnOk, stagedAssets, startedRun, workerBody } from "./work-groups-855-test-fixture.ts";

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

function makeGate(): { readonly promise: Promise<undefined>; readonly resolve: () => void } {
  let resolveFn: () => void = () => undefined;
  const promise = new Promise<undefined>((resolve) => {
    resolveFn = () => { resolve(undefined); };
  });
  return { promise, resolve: resolveFn };
}

const AGY_REAL_CMD = AiProgramEntrySchema.parse({
  id: "agy",
  mode: "cli",
  adapter: "builtin:agy",
  modelCheckCommand: ["agy", "models"],
  modelVendorRules: { gemini: "google", claude: "anthropic" },
});

it("#855 R3: parseModelList supports real agy models tab-separated output and rejects unknown or prefix-only models", async () => {
  const stdout = "gemini-4-neon-high\tGemini Neon (High)\ngemini-helium-high\tGemini Helium (High)\nclaude-sonnet-4-6\tClaude Sonnet 4.6\n";
  const checker = createTargetModelChecker({
    client: { execOnMachine: () => Promise.resolve(fakeHcExecResult({ code: 0, stdout })) },
    now: () => 0,
  });
  expect(await checker.check({ machine: REMOTE, program: AGY_REAL_CMD, model: "gemini-4-neon-high" })).toEqual({ ok: true, verified: true });
  expect(await checker.check({ machine: REMOTE, program: AGY_REAL_CMD, model: "gemini-helium-high" })).toEqual({ ok: true, verified: true });
  expect(await checker.check({ machine: REMOTE, program: AGY_REAL_CMD, model: "gemini-4-neon" })).toMatchObject({ ok: false, reason: "model_not_available" });
  expect(await checker.check({ machine: REMOTE, program: AGY_REAL_CMD, model: "Gemini Neon (High)" })).toMatchObject({ ok: false, reason: "model_not_available" });
  expect(await checker.check({ machine: REMOTE, program: AGY_REAL_CMD, model: "missing-model" })).toMatchObject({ ok: false, reason: "model_not_available" });
});

it("#855 R3: no such file or directory is not misclassified as command_not_installed", async () => {
  const stderrClient = {
    execOnMachine: () => Promise.resolve(fakeHcExecResult({ code: 1, stderr: "open /missing/config.json: no such file or directory" })),
  };
  expect(await listTargetDeviceModels(stderrClient, REMOTE, AGY_REAL_CMD, "gemini-helium-high")).toMatchObject({
    ok: false,
    reason: "model_check_failed",
  });

  const thrownPathClient = {
    execOnMachine: () => Promise.reject(new Error("read config failed: no such file or directory")),
  };
  expect(await listTargetDeviceModels(thrownPathClient, REMOTE, AGY_REAL_CMD, "gemini-helium-high")).toMatchObject({
    ok: false,
    reason: "model_check_exec_failed",
  });

  const enoentErr = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
  const enoentClient = { execOnMachine: () => Promise.reject(enoentErr) };
  expect(await listTargetDeviceModels(enoentClient, REMOTE, AGY_REAL_CMD, "gemini-helium-high")).toMatchObject({
    ok: false,
    reason: "command_not_installed",
  });
});

async function setupRaceServer() {
  const h = await createSpawnHarness();
  const home = makeTempDir("orca-r3-race-");
  const toml = ['[ai_programs.agy]', 'model_check_command = ["agy", "models"]', "[roles.worker]", "max_concurrent_per_project = 2"].join("\n");
  mkdirSync(join(home, "config"), { recursive: true });
  writeFileSync(join(home, "config", "orchestration.toml"), toml, "utf8");
  for (const machine of ["m1", REMOTE]) h.spawn.devices.profile(machine).models = ["gemini-helium-high", "gemini-4-neon-high"];
  const entered = makeGate();
  const gate = makeGate();
  const state = { stallNextList: false, listCallCount: 0 };
  const origList = h.spawn.client.listTerminals.bind(h.spawn.client);
  const raceClient = {
    ...h.spawn.client,
    listTerminals: async (refresh?: boolean) => {
      if (!state.stallNextList) return origList(refresh);
      state.stallNextList = false;
      state.listCallCount += 1;
      const staleSnapshot = await origList(refresh);
      entered.resolve();
      await gate.promise;
      return staleSnapshot;
    },
  };
  const server = await startServer({
    configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0" }, homeDir: home },
    herdrClient: raceClient,
    herdrDispatch: h.spawn.dispatch,
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
    boardDistDir: "",
    allowInsecureRemoteSpawnUrl: true,
  });
  extraCleanups.push(() => server.stop());
  return { h, server, entered, gate, state, origList };
}

it("#855 R3: reconcile ignores roles spawned and rebound while listTerminals(true) is in flight", async () => {
  const { h, server, entered, gate, state, origList } = await setupRaceServer();
  const { groupId } = await startGroup(server);
  const deadHolder = `${LOCAL_MACHINE_CODE}:t_dead_${randomBytes(4).toString("hex")}`;
  const entry = { machineCode: LOCAL_MACHINE_CODE, hcMachineId: LOCAL_MACHINE_CODE, hcMachineName: LOCAL_MACHINE_CODE, state: "connected" as const };
  const machineCtx = { byCode: new Map([[LOCAL_MACHINE_CODE, entry]]), byName: new Map([[LOCAL_MACHINE_CODE, entry]]) };
  await acquireSlotInDoc({ herdrClient: h.spawn.client, herdrDispatch: h.spawn.dispatch }, { scope: `project:${PROJECT_ID}`, holder: deadHolder, limit: 2 }, machineCtx);

  state.stallNextList = true;
  const listedBefore = await origList(true);
  const reconcilePromise = server.workGroupService.handleHerdrSnapshot({
    source: "reconnect", seq: 1, terminals: listedBefore.terminals, machines: listedBefore.machines,
  });
  await entered.promise;
  expect(state.listCallCount).toBe(1);

  const out = spawnOk(await spawn(server, groupId, workerBody({ name: "wk-race" })), "spawn during reconcile");
  const spawnedTerminalId = z.string().parse(out["terminalId"]);
  const assets = stagedAssets(h, startedRun(h));

  gate.resolve();
  await reconcilePromise;

  expect((await api(server, "GET", "/slots", { token: assets.token })).status).toBe(200);
  expect(h.spawn.leftovers(REMOTE, assets.dir).length).toBeGreaterThan(0);
  const slotsOut = z.object({ slots: z.array(z.object({ holders: z.array(z.object({ holder: z.string() })) })) })
    .parse(okJson(await call(server, "GET", "/slots"), "slots.list"));
  const holders = slotsOut.slots.flatMap((s) => s.holders.map((x) => x.holder));
  expect(holders).toContain(spawnedTerminalId);
  expect(holders).not.toContain(deadHolder);
  const roster = WorkGroupRosterDocSchema.parse(h.core.readDoc(workGroupRosterDocName(groupId)).value);
  expect(roster.members.find((m) => m.terminalId === spawnedTerminalId)?.stagedDir).toBe(assets.dir);
});

it("#855 R3: reconcileSlotsInDoc reads live protectedHolders across CAS retries", async () => {
  const h = await createSpawnHarness();
  await bootSpawn(h);
  const holderA = `${LOCAL_MACHINE_CODE}:t_pending_${randomBytes(4).toString("hex")}`;
  const holderB = `${LOCAL_MACHINE_CODE}:t_pending_${randomBytes(4).toString("hex")}`;
  const entry = { machineCode: LOCAL_MACHINE_CODE, hcMachineId: LOCAL_MACHINE_CODE, hcMachineName: LOCAL_MACHINE_CODE, state: "connected" as const };
  const machineCtx = { byCode: new Map([[LOCAL_MACHINE_CODE, entry]]), byName: new Map([[LOCAL_MACHINE_CODE, entry]]) };
  const slotDeps = { herdrClient: h.spawn.client, herdrDispatch: h.spawn.dispatch };
  await acquireSlotInDoc(slotDeps, { scope: `project:${PROJECT_ID}`, holder: holderA, limit: 2 }, machineCtx);
  await acquireSlotInDoc(slotDeps, { scope: `project:${PROJECT_ID}`, holder: holderB, limit: 2 }, machineCtx);

  const liveProtected = new Set<string>([holderA]);
  let conflictedOnce = false;
  const origSetDoc = h.spawn.dispatch.setDoc?.bind(h.spawn.dispatch);
  const retryDispatch = {
    ...h.spawn.dispatch,
    setDoc: (p: Parameters<NonNullable<typeof origSetDoc>>[0]) => {
      if (!conflictedOnce && p.name === "orca-slots") {
        conflictedOnce = true;
        liveProtected.add(holderB);
        return Promise.reject(Object.assign(new Error("version conflict"), { name: "HerdrRpcError", data: { kind: "conflict" } }));
      }
      if (origSetDoc === undefined) return Promise.reject(new Error("missing setDoc"));
      return origSetDoc(p);
    },
  };
  const listed = await h.spawn.client.listTerminals(true);
  await reconcileSlotsInDoc({ herdrClient: h.spawn.client, herdrDispatch: retryDispatch }, machineCtx, listed.terminals, liveProtected);
  expect(conflictedOnce).toBe(true);
  const holders = (await listSlotsFromDoc(h.spawn.client, machineCtx)).slots[0]?.holders.map((x) => x.holder) ?? [];
  expect(holders).toContain(holderA);
  expect(holders).toContain(holderB);
});
