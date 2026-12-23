import { WorkGroupRosterDocSchema, resolveRoleCandidates, type RoleEntry } from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult } from "../../adapters/herdr-types.ts";
import { boot, runCleanups, startGroup } from "../../testing/work-groups-805-test-fixture.ts";
import { REMOTE, bootSpawn, createSpawnHarness, expectRefused, spawn, spawnOk, workerBody } from "../../testing/work-groups-855-test-fixture.ts";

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
  "reviewer/main": "medium", "reviewer/sonnet_claude_code": "medium", "reviewer/carbon_gemini_app": "strong", "reviewer/neon_agy": "medium",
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
/** A same-vendor way out for the reviewer, behind the default fallbacks. */
const REVIEWER_NEON = '[roles.reviewer.fallbacks.same_vendor]\norder = 9\nai_program = "agy"\nmodel = "gemini-4-neon-high"';

/** A group with a Google worker on a device where agy only lists Google models; `claude` answers lookups of that command. */
async function groupOnGoogleDevice(toml: string, claude: () => Promise<HerdrExecResult>) {
  const h = await createSpawnHarness();
  h.spawn.devices.profile(REMOTE).models = ["gemini-helium-high", "gemini-4-neon-high"];
  const lookups: string[] = [];
  const client = {
    ...h.spawn.client,
    execOnMachine: (params: Parameters<typeof h.spawn.client.execOnMachine>[0]) => {
      if (!params.argv.includes("claude")) return h.spawn.client.execOnMachine(params);
      lookups.push(params.argv.join(" "));
      return claude();
    },
  };
  const { server } = await boot(h, `${AGY_MODELS}\n${toml}\n`, { client, dispatch: h.spawn.dispatch });
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody()), "google worker");
  return { h, lookups, review: () => spawn(server, groupId, { role: "reviewer", machine: REMOTE, name: "rv" }) };
}

describe("programs without a model_check_command", () => {
  it("skips one that is not installed and no longer counts its vendor, looking it up once", async () => {
    const { lookups, review } = await groupOnGoogleDevice(REVIEWER_NEON, () => Promise.resolve(fakeHcExecResult({ code: 127 })));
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
    const { review } = await groupOnGoogleDevice(REVIEWER_NEON, answer);
    expect(spawnOk(await review(), "reviewer")).toMatchObject({ aiProgram: "claude_code", degradedToSameVendor: false });
  });
});

describe("candidates that stop the spawn instead of being passed over", () => {
  it("stops at the first candidate reached whose account is not bound on the device, naming it and the settings", async () => {
    const unbound = '[roles.reviewer.fallbacks.sonnet_claude_code]\naccount_alias = "not-bound"';
    const { h, review } = await groupOnGoogleDevice(`${REVIEWER_NEON}\n${unbound}`, () => Promise.resolve(fakeHcExecResult({})));
    const res = await review();
    expectRefused(res, "unbound account", /not-bound/u);
    for (const part of ["sonnet_claude_code", "account_alias", "account_bindings", REMOTE]) expect(res.text).toContain(part);
    expect(h.spawn.started()).toHaveLength(1);
  });

  it("does not look at accounts of candidates behind the one that starts", async () => {
    const { review } = await groupOnGoogleDevice(`${REVIEWER_NEON}\naccount_alias = "not-bound"`, () => Promise.resolve(fakeHcExecResult({})));
    expect(spawnOk(await review(), "reviewer")).toMatchObject({ aiProgram: "claude_code" });
  });

  it("lets a reviewer move on from an unusable Gemini app, but not a role that writes code", async () => {
    const app = (id: string) => `[roles.${id}]\ninvocation = "gemini_app"\nai_program = "gemini_app"\nmodel = "gemini-app-carbon"`;
    const h = await createSpawnHarness();
    const { server } = await bootSpawn(h, { roles: `${app("worker")}\n${app("reviewer")}` });
    const { groupId } = await startGroup(server);
    expectRefused(await spawn(server, groupId, workerBody()), "worker on the app", /gemini/iu);
    expect(h.spawn.started()).toHaveLength(0);
    expect(spawnOk(await spawn(server, groupId, { role: "reviewer", machine: REMOTE, name: "rv" }), "reviewer")).toMatchObject({
      aiProgram: "claude_code", fallbackSelection: { selected: "sonnet_claude_code", skipped: [{ candidate: null, reason: "command_not_installed" }] },
    });
  });
});
