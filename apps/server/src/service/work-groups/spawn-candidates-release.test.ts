import { SpawnWorkGroupOutputSchema, parseJson, type SpawnWorkGroupOutput } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../../adapters/herdr-exec-test-fixture.ts";
import { bindingToml, closeMemorySpawns, startMemorySpawn, type MemorySpawn } from "../../testing/work-group-memory-spawn-test-fixture.ts";

afterEach(closeMemorySpawns);

/** Claude Code (strong) on the first free account of two, then agy with a model of a lower tier. */
const TWO_ACCOUNTS = [
  "[roles.pooled]", "layer = 2", 'display_name = "Pooled"', 'summary = "Pooled"', 'charter = "Do the assigned task."', 'invocation = "cli"', 'tool_policy = "read_only"',
  'ai_program = "claude_code"', 'model = "claude-opus-5-5"', 'account_alias = ["c1", "c2"]',
  "[roles.pooled.fallbacks.google]", "order = 1", 'ai_program = "agy"', 'model = "gemini-4-neon-high"',
  bindingToml("m1", "c1", "cswap", "1"), bindingToml("m1", "c2", "cswap", "2"),
].join("\n");

async function start(env: MemorySpawn, groupId: string, name: string): Promise<SpawnWorkGroupOutput> {
  const res = await env.spawn(groupId, { role: "pooled", name });
  expect(res.status, res.text).toBe(200);
  return parseJson(res.text, SpawnWorkGroupOutputSchema);
}

it("frees the account of a candidate that is passed over after its account was picked, and records the tier that runs", async () => {
  let installed = false;
  let lookups = 0;
  const env = await startMemorySpawn({
    toml: TWO_ACCOUNTS,
    wrap: ({ client, dispatch }) => ({
      dispatch,
      client: {
        ...client,
        execOnMachine: (params) => {
          if (!params.argv.includes("claude") || !params.argv.some((arg) => arg.includes("command -v"))) return client.execOnMachine(params);
          lookups += 1;
          return installed ? client.execOnMachine(params) : Promise.resolve(fakeHcExecResult({ code: 127 }));
        },
      },
    }),
  });
  const groupId = await env.startGroup();

  const fallback = await start(env, groupId, "without-claude");
  expect(fallback.fallbackSelection).toEqual({ selected: "google", skipped: [{ candidate: null, reason: "command_not_installed" }] });
  expect(lookups).toBeGreaterThan(0);
  const member = env.roster(groupId).members.find((entry) => entry.role === "pooled");
  expect(member, "the main config is strong").toMatchObject({ model: "gemini-4-neon-high", modelTier: "medium" });

  installed = true;
  const main = await start(env, groupId, "with-claude");
  expect(main.fallbackSelection).toEqual({ selected: null, skipped: [] });
  expect(main.accountSelection?.selectedAlias, "c1 must not still be held by the candidate passed over").toBe("c1");
});

it("frees the account of a candidate that stops the spawn", async () => {
  const env = await startMemorySpawn({ toml: TWO_ACCOUNTS });
  const groupId = await env.startGroup();
  const device = env.wiring.spawn.devices.profile("m1");
  const { hcVersion } = device;
  device.hcVersion = "hc 0.1.20";
  const refused = await env.spawn(groupId, { role: "pooled", name: "old-hc" });
  expect(refused.status, refused.text).toBe(400);
  expect(refused.text).toContain("hc_version");

  device.hcVersion = hcVersion;
  expect((await start(env, groupId, "new-hc")).accountSelection?.selectedAlias, "c1 must not still be held by the refused spawn").toBe("c1");
});
