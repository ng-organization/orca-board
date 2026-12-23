import { WorkGroupRosterDocSchema, resolveRoleCandidates, type RoleEntry } from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { runCleanups, startGroup } from "../../testing/work-groups-805-test-fixture.ts";
import { bootSpawn, createSpawnHarness, spawn, spawnOk } from "../../testing/work-groups-855-test-fixture.ts";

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
