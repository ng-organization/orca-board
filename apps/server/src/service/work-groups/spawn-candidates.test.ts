import { WorkGroupRosterDocSchema, resolveRoleCandidates, type RoleEntry } from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { HerdrRpcError } from "../../adapters/herdr-connection.ts";
import { fakeHcExecResult } from "../../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, HerdrMachineView } from "../../adapters/herdr-types.ts";
import { createNoopLogger } from "../../adapters/logger.ts";
import { createSqliteStore } from "../../adapters/sqlite-store.ts";
import { boot, runCleanups, startGroup } from "../../testing/work-groups-805-test-fixture.ts";
import { REMOTE, bootSpawn, createSpawnHarness, expectRefused, spawn, spawnOk, workerBody } from "../../testing/work-groups-855-test-fixture.ts";
import { createBoardService } from "../board-service.ts";
import { createBoardEventBus } from "../event-bus.ts";
import { createAccountSelectionRuntime } from "../work-group-account-runtime.ts";
import { WorkGroupCleanupTracker } from "../work-group-cleanup.ts";
import { entryFailure } from "../work-group-spawn-checks.ts";
import type { SpawnWorkGroupDeps } from "../work-group-spawn-helpers.ts";
import { evaluateSpawnCandidates, type SpawnCandidatesContext } from "./spawn-candidates.ts";

afterEach(runCleanups);

async function tiersByCandidate(localOverrideToml = ""): Promise<Record<string, string | undefined>> {
  const { roles } = await loadOrchestrationConfig({ localOverrideToml });
  return Object.fromEntries(roles.flatMap((role) =>
    resolveRoleCandidates(role).map(({ fallback, role: effective }) => [`${role.id}/${fallback?.id ?? "main"}`, effective.modelTier])));
}

const DEFAULT_TIERS = {
  "liaison/main": "strong", "dispatcher/main": "medium", "lead/main": "medium",
  "verifier/main": "strong", "verifier/carbon_gemini_app": "strong", "verifier/neon_agy": "medium",
  "worker/main": "light", "worker/sonnet_agy": "medium", "worker/sonnet_claude_code": "medium",
  "worker_complex/main": "medium", "worker_complex/sonnet_agy": "medium", "worker_complex/sonnet_claude_code": "medium",
  "reviewer/main": "strong", "reviewer/carbon_gemini_app": "strong", "reviewer/neon_agy": "medium",
  "researcher/main": "strong", "side_reviewer/main": "medium", "prototyper/main": "medium",
};

describe("model tiers of launch candidates", () => {
  it("knows the tier of every role and fallback in the default table, and follows local model changes", async () => {
    expect(await tiersByCandidate()).toEqual(DEFAULT_TIERS);
    const changed = await tiersByCandidate([
      "[roles.worker]", 'model = "claude-opus-5-5"',
      "[roles.reviewer.fallbacks.neon_agy]", 'model = "gemini-4-carbon-high"',
    ].join("\n"));
    expect(changed).toEqual({ ...DEFAULT_TIERS, "worker/main": "strong", "reviewer/neon_agy": "strong" });
  });

  it("rejects a tier written by hand, pointing at its line", async () => {
    for (const table of ["roles.worker", "roles.worker.fallbacks.sonnet_agy"]) {
      await expect(loadOrchestrationConfig({ localOverridePath: "local.toml", localOverrideToml: `[${table}]\nmodel_tier = "strong"` }))
        .rejects.toMatchObject({ issues: [expect.objectContaining({ source: "local.toml", line: 2, path: `${table}.model_tier` })] });
    }
  });

  it("starts from a role table pinned before tiers were recorded, without treating the model as too weak or inventing a tier", async () => {
    const h = await createSpawnHarness();
    const { server } = await bootSpawn(h);
    const { groupId } = await startGroup(server);
    const roster = WorkGroupRosterDocSchema.parse(h.core.readDoc(`owg-${groupId}`).value);
    const withoutTier = <T extends Pick<RoleEntry, "modelTier">>(entry: T): T => {
      const old = { ...entry };
      delete old.modelTier;
      return old;
    };
    const roles = (roster.pinnedTables?.roles ?? []).map((role) => (
      { ...withoutTier(role), minModelTier: "strong", fallbacks: (role.fallbacks ?? []).map(withoutTier) }
    ));
    h.core.writeDocDirect(`owg-${groupId}`, { ...roster, pinnedTables: { ...roster.pinnedTables, roles } });

    const output = spawnOk(await spawn(server, groupId, { role: "lead", name: "old-table" }), "spawn from an old table");
    expect(output).toMatchObject({ model: "gemini-4-neon-high", rootRoleId: "lead", fallbackSelection: { selected: null, skipped: [] } });
    expect(output).not.toHaveProperty("modelTier");
  });
});

const AGY_MODELS = '[ai_programs.agy]\nmodel_check_command = ["agy", "models", "--plain"]';
/** Puts Claude Code ahead of the default fallbacks of the reviewer. */
const SONNET_FIRST = [
  "[roles.reviewer.fallbacks.carbon_gemini_app]", "order = 2", "[roles.reviewer.fallbacks.neon_agy]", "order = 3",
  "[roles.reviewer.fallbacks.sonnet_claude_code]", "order = 1", 'invocation = "cli"', 'ai_program = "claude_code"', 'model = "claude-sonnet-5-5"',
].join("\n");
/** A reviewer on agy with a model of another vendor, then Claude Code, then a same-vendor way out behind the default fallbacks. */
const REVIEWER_CHAIN = `[roles.reviewer]\nai_program = "agy"\nmodel = "claude-sonnet-5-5-high"\n${SONNET_FIRST}
[roles.reviewer.fallbacks.same_vendor]\norder = 9\nai_program = "agy"\nmodel = "gemini-4-neon-high"`;

/**
 * A group with a Google worker on a device where agy only lists Google models; `claude` answers lookups of that
 * command, and `afterWorker` may answer any other command once the worker runs.
 */
async function groupOnGoogleDevice(
  toml: string, claude: () => Promise<HerdrExecResult>, afterWorker?: (argv: readonly string[]) => HerdrExecResult | undefined,
) {
  const h = await createSpawnHarness();
  h.spawn.devices.profile(REMOTE).models = ["gemini-helium-high", "gemini-4-neon-high"];
  const lookups: string[] = [];
  let workerRuns = false;
  const client = {
    ...h.spawn.client,
    execOnMachine: (params: Parameters<typeof h.spawn.client.execOnMachine>[0]) => {
      const answer = workerRuns ? afterWorker?.(params.argv) : undefined;
      if (answer !== undefined) return Promise.resolve(answer);
      if (!params.argv.includes("claude")) return h.spawn.client.execOnMachine(params);
      lookups.push(params.argv.join(" "));
      return claude();
    },
  };
  const { server } = await boot(h, `${AGY_MODELS}\n${toml}\n`, { client, dispatch: h.spawn.dispatch });
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody()), "google worker");
  workerRuns = true;
  return { h, lookups, review: () => spawn(server, groupId, { role: "reviewer", machine: REMOTE, name: "rv" }) };
}

describe("programs without a model_check_command", () => {
  it("skips one that is not installed and no longer counts its vendor, looking it up once", async () => {
    const { lookups, review } = await groupOnGoogleDevice(REVIEWER_CHAIN, () => Promise.resolve(fakeHcExecResult({ code: 127 })));
    expect(spawnOk(await review(), "reviewer")).toMatchObject({
      aiProgram: "agy", model: "gemini-4-neon-high", degradedToSameVendor: true,
      fallbackSelection: {
        selected: "same_vendor",
        skipped: [
          { candidate: null, reason: "model_not_available" }, { candidate: "sonnet_claude_code", reason: "command_not_installed" },
          { candidate: "carbon_gemini_app", reason: "when_not_matched" }, { candidate: "neon_agy", reason: "when_not_matched" },
        ],
      },
    });
    expect(lookups).toHaveLength(1);
  });

  it.each([
    { label: "found", answer: () => Promise.resolve(fakeHcExecResult({ stdout: "" })) },
    { label: "another exit code", answer: () => Promise.resolve(fakeHcExecResult({ code: 1, stderr: "sh: unexpected" })) },
    { label: "timeout", answer: () => Promise.resolve(fakeHcExecResult({ code: null, timedOut: true })) },
    { label: "failed call", answer: () => Promise.reject(new Error("connection reset")) },
  ])("takes it to be installed unless the device says otherwise: $label", async ({ answer }) => {
    const { review } = await groupOnGoogleDevice(REVIEWER_CHAIN, answer);
    expect(spawnOk(await review(), "reviewer")).toMatchObject({ aiProgram: "claude_code", degradedToSameVendor: false });
  });
});

describe("candidates that stop the spawn instead of being passed over", () => {
  it("stops at the first candidate reached whose account is not bound on the device, naming it and the settings", async () => {
    const unbound = REVIEWER_CHAIN.replace(SONNET_FIRST, `${SONNET_FIRST}\naccount_alias = "not-bound"`);
    const { h, review } = await groupOnGoogleDevice(unbound, () => Promise.resolve(fakeHcExecResult({})));
    const res = await review();
    expectRefused(res, "unbound account", /not-bound/u);
    for (const part of ["sonnet_claude_code", "account_alias", "account_bindings", REMOTE]) expect(res.text).toContain(part);
    expect(h.spawn.started()).toHaveLength(1);
  });

  it("does not look at accounts of candidates behind the one that starts", async () => {
    const { review } = await groupOnGoogleDevice(`${REVIEWER_CHAIN}\naccount_alias = "not-bound"`, () => Promise.resolve(fakeHcExecResult({})));
    expect(spawnOk(await review(), "reviewer")).toMatchObject({ aiProgram: "claude_code" });
  });

  it("lets a reviewer move on from an unusable Gemini app, but not a role that writes code", async () => {
    const app = (id: string) => `[roles.${id}]\ninvocation = "gemini_app"\nai_program = "gemini_app"\nmodel = "gemini-app-carbon"`;
    const h = await createSpawnHarness();
    const { server } = await bootSpawn(h, { roles: `${app("worker")}\n${app("reviewer")}\n${SONNET_FIRST}` });
    const { groupId } = await startGroup(server);
    expectRefused(await spawn(server, groupId, workerBody()), "worker on the app", /gemini/iu);
    expect(h.spawn.started()).toHaveLength(0);
    expect(spawnOk(await spawn(server, groupId, { role: "reviewer", machine: REMOTE, name: "rv" }), "reviewer")).toMatchObject({
      aiProgram: "claude_code", fallbackSelection: { selected: "sonnet_claude_code", skipped: [{ candidate: null, reason: "command_not_installed" }] },
    });
  });

  it("stops when the workflow node must verify the model but the program has no command for it", async () => {
    const h = await createSpawnHarness();
    const { server } = await bootSpawn(h, { roles: '[roles.verifier.fallbacks.neon]\norder = 9\nai_program = "agy"\nmodel = "gemini-4-neon-high"' });
    h.spawn.devices.profile(REMOTE).models = ["gemini-4-neon-high"];
    const { groupId } = await startGroup(server);
    const res = await spawn(server, groupId, { role: "verifier", machine: REMOTE, name: "vf", workflowNode: "write_tests" });
    expectRefused(res, "model cannot be verified", /model_id_available/u);
    for (const part of ["claude_code", "model_check_command"]) expect(res.text).toContain(part);
    expect(res.text).not.toContain("No usable candidate");
    expect(h.spawn.started()).toHaveLength(0);
  });
});

const PRINTED = ["someone@example.com", "/home/someone/.secret-dir"];
const START_MS = Date.parse("2026-12-23T00:00:00.000Z");

type Exec = (argv: readonly string[]) => HerdrExecResult | undefined;
type Overrides = Partial<Pick<SpawnCandidatesContext, "prepareTarget">> & Partial<Pick<SpawnWorkGroupDeps, "listRosters">> & { readonly machines?: HerdrMachineView[] };

/** What a spawn on the master machine needs, without a server around it; `exec` answers commands before the fake machine does. */
async function localDeps(
  config: Pick<SpawnWorkGroupDeps, "roles" | "aiPrograms" | "accountBindings">, exec: Exec, now: () => number, listRosters: Overrides["listRosters"],
): Promise<SpawnWorkGroupDeps> {
  const { spawn: { client, dispatch: herdrDispatch } } = await createSpawnHarness();
  const herdrClient = {
    ...client,
    execOnMachine: (params: Parameters<typeof client.execOnMachine>[0]) => {
      const answer = exec(params.argv);
      return answer === undefined ? client.execOnMachine(params) : Promise.resolve(answer);
    },
  };
  const logger = createNoopLogger();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const boardService = createBoardService({
    herdrClient, store, logger, eventBus: createBoardEventBus({ store, retentionMaxEvents: 10, retentionMaxHours: 1 }),
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
      lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined,
    },
    activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  return {
    ...config, herdrClient, herdrDispatch, store, boardService, callerIdentity: { kind: "owner" }, workflow: [],
    cleanupTracker: new WorkGroupCleanupTracker({ herdrClient, herdrDispatch, logger }), activePendingSlotHolders: new Set(), activeSpawningAgentIds: new Set(),
    logger, localCoreId: "hub-core-id", nowIso: new Date(START_MS).toISOString(), getApiBaseUrl: () => "http://127.0.0.1:1",
    ...(listRosters !== undefined ? { listRosters } : {}),
    accountRuntime: createAccountSelectionRuntime({ herdrClient, logger, now }),
    geminiPreflight: {
      check: () => Promise.reject(new Error("no Gemini app candidate expected")),
      answerInstallConsent: () => Promise.reject(new Error("must not install anything")),
    },
  };
}

/** Evaluates a role of an empty group on the master machine. */
async function evaluateLocally(roleId: string, toml: string, exec: Exec, now: () => number = () => START_MS, more: Overrides = {}) {
  const { roles, aiPrograms, accountBindings } = await loadOrchestrationConfig({ localOverrideToml: `${AGY_MODELS}\n${toml}` });
  const role = roles.find((entry) => entry.id === roleId);
  if (role === undefined) throw new Error(`no role ${roleId}`);
  const deps = await localDeps({ roles, aiPrograms, accountBindings }, exec, now, more.listRosters);
  const result = await evaluateSpawnCandidates({
    deps, input: { groupId: "wg-1366-chain1", role: roleId, machine: "m1" }, role, roles, aiPrograms, workflowNode: undefined,
    roster: WorkGroupRosterDocSchema.parse({
      groupId: "wg-1366-chain1", projectId: "repo:0123456789abcdef", issueNumber: 1366, leadTerminalId: "m1:t1", members: [],
      configVersion: "0".repeat(64), createdAt: new Date(START_MS).toISOString(),
    }),
    listed: { machines: more.machines ?? [], terminals: [], hidden_finished: 0 }, machineCtx: { byCode: new Map(), byName: new Map() }, snapshotCapturedAtMs: START_MS,
    ...(more.prepareTarget !== undefined ? { prepareTarget: more.prepareTarget } : {}),
  });
  return { role, result };
}

/** A Mac without the helper of the Gemini app, where Claude Code is missing too and the other app checks fail with output. */
function macWithoutAppHelper(h: Awaited<ReturnType<typeof createSpawnHarness>>) {
  return {
    ...h.spawn.client,
    execOnMachine: (params: Parameters<typeof h.spawn.client.execOnMachine>[0]) => {
      const command = params.argv.join(" ");
      if (command === "uname -s") return Promise.resolve(fakeHcExecResult({ stdout: "Darwin\n" }));
      if (/^(?:which agent-desktop|test -x .*agent-desktop)$/u.test(command)) return Promise.resolve(fakeHcExecResult({ code: 1 }));
      if (/^(?:ioreg|agy models|test -f .*gemini-task-worker)/u.test(command)) return Promise.resolve(fakeHcExecResult({ code: 2, stderr: PRINTED.join(" at ") }));
      return params.argv.includes("claude") ? Promise.resolve(fakeHcExecResult({ code: 127 })) : h.spawn.client.execOnMachine(params);
    },
  };
}

describe("a chain where no candidate can start", () => {
  it("answers with reasons and exit codes, never with what the commands printed", async () => {
    const { h, review } = await groupOnGoogleDevice(
      REVIEWER_CHAIN, () => Promise.resolve(fakeHcExecResult({ code: 127 })),
      (argv) => argv[0] === "agy" ? fakeHcExecResult({ code: 3, stderr: PRINTED.join(" at ") }) : undefined,
    );
    const res = await review();
    expectRefused(res, "nothing can start", /No usable candidate/u);
    for (const part of ["main config: model_not_available", "same_vendor: same_vendor_conflict", "model_check_failed", "exit code 3"]) {
      expect(res.text).toContain(part);
    }
    for (const part of PRINTED) {
      expect(res.text).not.toContain(part);
      expect(JSON.stringify([...h.core.docs.values()])).not.toContain(part);
    }
  });

  it("spends the time limit for checking accounts once per spawn, not once per candidate", async () => {
    let now = START_MS;
    const calls: string[] = [];
    const accounts = ["a1", "a2", "a3", "a4", "a5"];
    const { role, result } = await evaluateLocally("worker", [
      "[roles.worker]", `account_alias = ${JSON.stringify(accounts)}`,
      "[roles.worker.fallbacks.sonnet_claude_code]", "remove = true",
      "[roles.worker.fallbacks.neon]", "order = 9", 'model = "gemini-4-neon-high"',
      ...accounts.flatMap((alias, i) => [
        "[[account_bindings]]", 'machine_id = "hub-core-id"', `account_alias = "${alias}"`, 'adapter = "agy_swap"', `account_ref = "${String(i + 1)}"`,
      ]),
    ].join("\n"), ([command]) => {
      if (command === "agy") return fakeHcExecResult({ stdout: "gemini-4-neon-high\n" });
      if (command !== "agy-swap") return undefined;
      calls.push(command);
      now += 30_000;
      return fakeHcExecResult({ code: null, timedOut: true });
    }, () => now);
    expect(resolveRoleCandidates(role)).toHaveLength(3);
    expect(result).toMatchObject({ ok: false, failure: { code: "NO_CANDIDATE_AVAILABLE" } });
    expect((now - START_MS) / 1000).toBe(90);
    expect(calls).toHaveLength(3);
  });

  it("names the helper that the Gemini app at the end of the chain misses, without what its checks printed", async () => {
    const app = '[roles.reviewer.fallbacks.app]\norder = 9\ninvocation = "gemini_app"\nai_program = "gemini_app"\nmodel = "gemini-app-carbon"';
    const h = await createSpawnHarness();
    const logged: string[] = [];
    const record = (event: string, fields?: Record<string, unknown>): void => { logged.push(JSON.stringify([event, fields])); };
    const logger = { ...createNoopLogger(), debug: record, info: record, warn: record, error: record };
    const { server } = await boot(h, `${AGY_MODELS}\n${app}\n`, { client: macWithoutAppHelper(h), dispatch: h.spawn.dispatch }, { logger });
    const { groupId } = await startGroup(server);
    const res = await spawn(server, groupId, { role: "reviewer", machine: REMOTE, name: "rv" });
    expectRefused(res, "nothing can start", /No usable candidate.*app: command_not_installed.*missingDependencies: agent-desktop/u);
    for (const part of ["screen_unlocked", "gemini-task-worker", "exit code 2"]) expect(res.text).toContain(part);
    for (const part of PRINTED) expect(JSON.stringify([res.text, [...h.core.docs.values()], logged])).not.toContain(part);
    expect(logged.length).toBeGreaterThan(0);
  });
});

describe("a call that throws while candidates are evaluated", () => {
  const thrown = (): Promise<never> => Promise.reject(new HerdrRpcError(-32000, PRINTED.join(" at "), { kind: "unreachable" }));
  const offline: HerdrMachineView = { name: "box9", target: "box9", id: "box9-core-id", host: "box9", version: "0", state: "unreachable" };
  const pool = '[roles.worker]\naccount_alias = "a1"\n[[account_bindings]]\nmachine_id = "hub-core-id"\naccount_alias = "a1"\nadapter = "agy_swap"\naccount_ref = "1"';

  it.each([
    { step: "Preparing the target device", toml: "", more: { prepareTarget: thrown } },
    { step: "Reading the rosters of all groups", toml: pool, more: { listRosters: thrown, machines: [offline] } },
  ])("is reported as its step and a code: $step", async ({ step, toml, more }) => {
    const models = fakeHcExecResult({ stdout: "gemini-helium-high\n" });
    const failure: unknown = await evaluateLocally("worker", toml, ([command]) => command?.startsWith("agy") === true ? models : undefined, undefined, more)
      .then(() => null, (err: unknown) => err);
    expect(entryFailure(createNoopLogger(), "Starting the role", failure)).toMatchObject({ code: "BACKEND_UNAVAILABLE", message: `${step} failed (unreachable)` });
  });
});
