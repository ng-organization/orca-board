// #1366 验收测试（二）：不同家按根角色算、两个方向都查，已结束的成员也算；when.peer_vendor_is 看实际成员的厂商。
// 黑盒：真后台 + 假 herdr-core / 假设备（#805、#855 夹具），只经 HTTP 起角色。审查、验收用随包默认角色表，
// 只把 worker_complex 改成 Claude（worker 仍是 google），所以按角色 id 比、或拿 worker 的配置当厂商都会出错。
// fallbackSelection 的形状见 work-group-spawn.fallback-chain.integration.test.ts 开头。
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadServerConfig } from "../adapters/config.ts";
import type { RunningServer } from "../index.ts";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import { SETTLE, boot, call, okJson, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { createSpawnHarness, spawn, type SpawnHarness } from "./work-groups-855-test-fixture.ts";

const ORCHESTRATION = `
[roles.worker_complex]
ai_program = "claude_code"
model = "claude-sonnet-5-5"

[roles.worker_complex.fallbacks.neon]
order = 3
ai_program = "agy"
model = "gemini-4-neon-high"

[roles.by_peer]
layer = 2
display_name = "By peer"
summary = "Main config never starts; every fallback depends on the worker's vendor."
charter = "Do the assigned task."
invocation = "cli"
ai_program = "agy"
model = "gemini-helium-ultra"
tool_policy = "read_only"

[roles.by_peer.fallbacks.google_worker]
order = 1
when = { peer_vendor_is = { role = "worker", vendor = "google" } }
model = "claude-opus-5-5"

[roles.by_peer.fallbacks.anthropic_worker]
order = 2
when = { peer_vendor_is = { role = "worker", vendor = "anthropic" } }
model = "gemini-4-neon-high"

[roles.by_peer.fallbacks.no_worker]
order = 3
model = "gemini-helium-low"
`;

let h: SpawnHarness;
let server: RunningServer;

beforeAll(async () => {
  h = await createSpawnHarness();
  const home = join(h.root, "vendor-home");
  mkdirSync(join(home, "config"), { recursive: true });
  writeFileSync(join(home, "config", "orchestration.toml"), ORCHESTRATION, "utf8");
  // 写明假的 tailscale，后台就碰不到这台机器上真的 Tailscale。
  const tailscale = join(h.root, "fake-tailscale");
  writeFileSync(tailscale, `#!/bin/sh\nprintf '%s\\n' '{"BackendState":"Stopped"}'\n`, "utf8");
  chmodSync(tailscale, 0o755);
  const config = loadServerConfig({ env: { ORCA_HOME: home, ORCA_PORT: "0", ORCA_TAILSCALE_BIN: tailscale }, homeDir: home });
  ({ server } = await boot(h, undefined, h.spawn, { config }));
});

afterAll(runCleanups);

const MemberSchema = z.looseObject({ terminalId: z.string(), role: z.string(), stagedDir: z.string().optional() });
const RosterSchema = z.looseObject({ members: z.array(MemberSchema) });

function memberOf(groupId: string, terminalId: string): z.infer<typeof MemberSchema> | undefined {
  return RosterSchema.parse(h.core.readDoc(`owg-${groupId}`).value).members.find((m) => m.terminalId === terminalId);
}

async function spawned(groupId: string, role: string) {
  const res = await spawn(server, groupId, { role, name: role });
  const output = z.looseObject({ terminalId: z.string() }).parse(okJson(res, `spawn ${role}`));
  const labels = h.spawn.started().find((run) => run.address === toAddress(output.terminalId))?.params.labels ?? {};
  return { output, labels };
}

/** 成员干完：终端结束并从 herdr-core 消失，等后台收拾完它的临时目录，只剩花名册里的记录。 */
async function finishAndRemove(groupId: string, terminalId: string): Promise<void> {
  await h.core.finish(terminalId);
  await vi.waitFor(() => { expect(memberOf(groupId, terminalId)).not.toHaveProperty("stagedDir"); }, SETTLE);
  await h.core.remove(terminalId);
}

/** 把花名册改回老样子：成员没有 #1366 新加的三项。 */
function forgetNewFields(groupId: string): void {
  const doc = RosterSchema.parse(h.core.readDoc(`owg-${groupId}`).value);
  const added = new Set(["modelTier", "rootRoleId", "fallbackSelection"]);
  const members = doc.members.map((m) => Object.fromEntries(Object.entries(m).filter(([key]) => !added.has(key))));
  h.core.writeDocDirect(`owg-${groupId}`, { ...doc, members });
}

const NEON = { aiProgram: "agy", model: "gemini-4-neon-high", modelTier: "medium", degradedToSameVendor: false };

it("#1366 标准2：worker_complex 起的 Claude 工人在跑或已结束，审查和验收都自动起成另一家；老花名册没有新字段也一样", async () => {
  const { groupId } = await startGroup(server);
  const worker = await spawned(groupId, "worker_complex");
  const recorded = {
    aiProgram: "claude_code", model: "claude-sonnet-5-5", modelTier: "medium", rootRoleId: "worker",
    fallbackSelection: { selected: null, skipped: [] },
  };
  expect(worker.output).toMatchObject(recorded);

  const whileRunning = await spawned(groupId, "reviewer");
  expect(whileRunning.output).toMatchObject({ ...NEON, rootRoleId: "reviewer", fallbackSelection: { selected: "neon_agy" } });
  expect(whileRunning.labels).toMatchObject({ "orca.provider": "agy", "orca.model": "gemini-4-neon-high" });

  await finishAndRemove(groupId, worker.output.terminalId);
  expect(memberOf(groupId, worker.output.terminalId), "工人结束后花名册仍留着实际用的配置").toMatchObject(recorded);
  const afterFinish = await spawned(groupId, "verifier");
  expect(afterFinish.output).toMatchObject({ ...NEON, rootRoleId: "verifier", fallbackSelection: { selected: "neon_agy" } });

  forgetNewFields(groupId);
  okJson(await call(server, "GET", `/work-groups/${groupId}`), "read an old roster");
  expect((await spawned(groupId, "reviewer")).output).toMatchObject(NEON);
});

it("#1366 标准3：组里先有 Claude 验收（已结束），后起工人时跟验收同家的候选逐条跳过", async () => {
  const { groupId } = await startGroup(server);
  const verifier = await spawned(groupId, "verifier");
  expect(verifier.output).toMatchObject({ aiProgram: "claude_code", model: "claude-opus-5-5" });
  await finishAndRemove(groupId, verifier.output.terminalId);

  const worker = await spawned(groupId, "worker_complex");
  expect(worker.output).toMatchObject({
    ...NEON, rootRoleId: "worker",
    fallbackSelection: {
      selected: "neon",
      skipped: [null, "sonnet_agy", "sonnet_claude_code"].map((candidate) => ({ candidate, reason: "same_vendor_conflict" })),
    },
  });
  expect(worker.labels).toMatchObject({ "orca.provider": "agy", "orca.model": "gemini-4-neon-high" });
});

it("#1366 要做3：when.peer_vendor_is 看组里实际成员的厂商（按根角色、含已结束的），没有这个角色的成员时算没命中", async () => {
  const empty = await startGroup(server);
  const withGoogle = await startGroup(server);
  await spawned(withGoogle.groupId, "worker");
  const withClaude = await startGroup(server);
  const claudeWorker = await spawned(withClaude.groupId, "worker_complex");
  await finishAndRemove(withClaude.groupId, claudeWorker.output.terminalId);

  const picked: unknown[] = [];
  for (const { groupId } of [empty, withGoogle, withClaude]) picked.push((await spawned(groupId, "by_peer")).output["fallbackSelection"]);
  const noModel = { candidate: null, reason: "model_not_available" };
  const missed = (candidate: string) => ({ candidate, reason: "when_not_matched" });
  expect(picked).toEqual([
    { selected: "no_worker", skipped: [noModel, missed("google_worker"), missed("anthropic_worker")] },
    { selected: "google_worker", skipped: [noModel] },
    { selected: "anthropic_worker", skipped: [noModel, missed("google_worker")] },
  ]);
});
