// 工作组起的时候把角色表、AI 程序表、流程表锁在主控机的 herdr-core 上。交办人改了表、后台重新加载以后，
// 改表前起的组照旧按锁住的那版走，新起的组才用新表。
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { REMOTE } from "./work-group-core-test-fixture.ts";
import { closeMemorySpawns, startMemorySpawn, type MemorySpawn } from "./work-group-memory-spawn-test-fixture.ts";

afterEach(closeMemorySpawns);

/** 组甲用 `before` 这版表起，然后改成 `after` 这版、换空数据目录重启，再起组乙。 */
async function groupsAcrossTableChange(before: string, after: string) {
  const old = await startMemorySpawn({ toml: before });
  const groupA = await old.startGroup();
  await old.close();
  const env = await startMemorySpawn({ toml: after, restart: old });
  expect(env.configVersion).not.toBe(old.configVersion);
  return { env, groupA, groupB: await env.startGroup(), versions: { a: old.configVersion, b: env.configVersion } };
}

// 去掉默认备选：这里看的是主配置不行就拒派，留着会自动换到下一条
const REVIEWER_ON_GOOGLE = '[roles.reviewer.fallbacks.carbon_gemini_app]\nremove = true\n[roles.reviewer.fallbacks.neon_agy]\nremove = true\n[roles.reviewer]\nai_program = "agy"\nmodel = "gemini-4-neon-high"\nmust_differ_vendor_from = []\n';
const lockedVersion = async (env: MemorySpawn, groupId: string) =>
  parseJson((await env.send("GET", `/work-groups/${groupId}`)).text, z.looseObject({ workGroup: z.looseObject({ configVersion: z.string() }) })).workGroup.configVersion;
const worker = (name: string) => ({ role: "worker", machine: REMOTE, name });
const reviewer = (name: string) => ({ role: "reviewer", machine: REMOTE, name, workflowNode: "review" });

it("改了工人的模型：旧组派工人用旧模型，新组用新模型，各自记着起组时的表版本", async () => {
  const { env, groupA, groupB, versions } = await groupsAcrossTableChange("", '[roles.worker]\nmodel = "gemini-helium-low"\n');
  const models: string[] = [];
  for (const [groupId, name] of [[groupA, "wk-a"], [groupB, "wk-b"]] as const) {
    const res = await env.spawn(groupId, worker(name));
    expect.soft(res.status, res.text).toBe(200);
    models.push(parseJson(res.text, z.looseObject({ model: z.string() })).model);
  }
  expect.soft(models).toEqual(["gemini-helium-high", "gemini-helium-low"]);
  expect.soft(env.wiring.spawn.started().map((run) => run.params.labels?.["orca.model"])).toEqual(["gemini-helium-high", "gemini-helium-low"]);
  expect.soft({ a: await lockedVersion(env, groupA), b: await lockedVersion(env, groupB) }).toEqual(versions);
});

it("给审查节点加了不同家的要求：旧组照旧放行同家审查，新组拒派", async () => {
  const { env, groupA, groupB } = await groupsAcrossTableChange(
    `${REVIEWER_ON_GOOGLE}[workflow.review]\nchecks = []\n`,
    `${REVIEWER_ON_GOOGLE.replace("must_differ_vendor_from = []", 'must_differ_vendor_from = ["worker"]')}[workflow.review]\nchecks = ["vendor_differs_from_worker"]\n`,
  );
  for (const [groupId, name] of [[groupA, "wk-a"], [groupB, "wk-b"]] as const) expect((await env.spawn(groupId, worker(name))).status).toBe(200);
  const inA = await env.spawn(groupA, reviewer("rv-a"));
  expect.soft(inA.status, inA.text).toBe(200);
  const inB = await env.spawn(groupB, reviewer("rv-b"));
  expect.soft(inB.status, inB.text).toBe(400);
  expect.soft(inB.text).toContain("vendor_differs_from_worker");
  expect.soft(env.wiring.spawn.started()).toHaveLength(3);
});

it("把派角色的权限从负责人挪给审查：旧组还是只有负责人能解散", async () => {
  const canSpawn = (lead: boolean) => `[roles.lead]\ncan_spawn_children = ${String(lead)}\n[roles.reviewer]\ncan_spawn_children = ${String(!lead)}\n`;
  const { env, groupA } = await groupsAcrossTableChange(canSpawn(true), canSpawn(false));
  const disbandAs = (role: string) => env.send("POST", `/work-groups/${groupA}/disband`, { force: false }, env.roleToken(role, groupA));
  const byReviewer = await disbandAs("reviewer");
  expect.soft(byReviewer.status, byReviewer.text).toBe(403);
  expect.soft(byReviewer.text).toContain('"code":"FORBIDDEN"');
  expect.soft(byReviewer.text).toContain("workGroups.disband");
  const byLead = await disbandAs("lead");
  expect.soft(byLead.status, byLead.text).toBe(200);
  expect.soft(parseJson(byLead.text, z.unknown())).toMatchObject({ groupId: groupA, disbanded: true });
});
