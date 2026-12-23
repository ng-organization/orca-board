// 验收测试：#782 标准 2、3（及标准 1 的「缺比对参数即拒」）——硬规矩写在流程表节点的 checks 上，由编排服务在起角色前执行，
// 不过就拒派并说清原因（ADR 0026 第 2 节、决定第 94 条⑤⑥）。黑盒：真后台 + 假 herdr-core / 假设备（#855 夹具），只经 HTTP。
//
// #782 新增约定（工人照此实现）：
// - POST /work-groups/{groupId}/spawn 请求体新增两个可选字段（其余字段与「未知字段一律 400」照旧）：
//     workflowNode?  流程表节点 id（如 "review"、"judge"、"dispatch"、"implement"）。给了就按「本组起组时锁定的那版流程表」里
//                    该节点的 checks 逐项检查，任一项不过即拒派（4xx，不是 401/404），不签凭证、不写文件、不起终端；
//                    节点 id 在锁定的流程表里不存在也拒派并点名该 id。
//     pretests?      { repoPath, pretestsCommit, headCommit }：节点声明 pretests_unchanged 时必填，缺了即拒派并点名 pretestsCommit；
//                    repoPath 是目标设备上的仓库目录，git 经 machine.exec 在目标设备上跑（见 work-groups-782-pretests.integration.test.ts）。
// - 节点检查不过时，拒派响应里写明没过的检查 id（pretests_unchanged / vendor_differs_from_worker / model_id_available）及细节：
//     vendor_differs_from_worker → 撞上的厂商名（如 google）；model_id_available → 缺的模型编号；pretests_unchanged → 被改动的预写测试路径。
// - vendor_differs_from_worker 只看节点声明，不靠角色表的 must_differ_vendor_from：目标角色模型厂商须与本组 worker 成员不同家，
//   装了两家以上厂商时同家直接拒派（只装一家时的降级规则同 #855，不在本文件测）。
// - model_id_available：目标设备上 AI 程序列出的模型里没有该角色的固定模型编号即拒派。
import { afterEach, expect, it } from "vitest";
import { runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import {
  REMOTE, bootSpawn, createSpawnHarness, expectRefused, spawn, spawnOk, workerBody, type SpawnHarness,
} from "./work-groups-855-test-fixture.ts";

afterEach(runCleanups);

/** 角色表不再要求审查与工人不同家：只剩流程表节点 review 上的 vendor_differs_from_worker 在管。 */
const REVIEWER_GOOGLE_NO_ROLE_RULE = '[roles.reviewer]\nai_program = "agy"\nmodel = "gemini-helium-low"\nmin_model_tier = "light"\nmust_differ_vendor_from = []\n';
const REVIEWER_ANTHROPIC_NO_ROLE_RULE = '[roles.reviewer]\nmust_differ_vendor_from = []\n';
const LEAD_MISSING_MODEL = '[roles.lead]\nmodel = "gemini-4-neon-ultra"\n';

function reviewerBody(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return { role: "reviewer", machine: REMOTE, name: "rv-782", ticket: 782, workflowNode: "review", ...overrides };
}

async function groupWithWorker(h: SpawnHarness, roles: string) {
  const { server } = await bootSpawn(h, { roles });
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody({ name: "wk-782", ticket: 782 })), "worker spawn");
  return { server, groupId };
}

it("#782 标准2：review 节点声明 vendor_differs_from_worker——角色表没写 must_differ_vendor_from，审查与工人同为 google 仍拒派并点名检查与厂商", async () => {
  const h = await createSpawnHarness();
  const { server, groupId } = await groupWithWorker(h, REVIEWER_GOOGLE_NO_ROLE_RULE);
  const res = await spawn(server, groupId, reviewerBody());
  expectRefused(res, "reviewer same vendor at review node", /vendor_differs_from_worker/u);
  expect(res.text, "须说明撞上的厂商").toMatch(/google/u);
  expect(h.spawn.started(), "拒派时不起审查终端").toHaveLength(1);
});

it("#782 标准2：review 节点上审查用另一家（anthropic）模型时放行", async () => {
  const h = await createSpawnHarness();
  const { server, groupId } = await groupWithWorker(h, REVIEWER_ANTHROPIC_NO_ROLE_RULE);
  const reviewer = spawnOk(await spawn(server, groupId, reviewerBody()), "reviewer spawn at review node");
  expect(reviewer.degradedToSameVendor).toBe(false);
  expect(h.spawn.started()).toHaveLength(2);
});

it("#782 标准3：dispatch 节点声明 model_id_available——角色固定模型编号不在目标设备的模型列表里时拒派，点名检查与缺的模型编号", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h, { roles: LEAD_MISSING_MODEL });
  const { groupId } = await startGroup(server);
  const res = await spawn(server, groupId, { role: "lead", name: "ld-782", ticket: 782, workflowNode: "dispatch" });
  expectRefused(res, "lead model missing at dispatch node", /model_id_available/u);
  expect(res.text, "须点名缺的模型编号").toMatch(/gemini-4-neon-ultra/u);
  expect(h.spawn.devices.execsWith("m1", "agy", "models").length, "须在目标设备（负责人固定在 m1）上核对模型列表").toBeGreaterThan(0);
  expect(h.spawn.runs).toEqual([]);
  expect(h.spawn.writes).toEqual([]);
});

it("#782 标准3：dispatch 节点上模型编号在目标设备列表里时放行", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, { role: "lead", name: "ld-782", ticket: 782, workflowNode: "dispatch" }), "lead spawn at dispatch node");
  expect(h.spawn.started()).toHaveLength(1);
});

it("#782 标准1：judge 节点声明 pretests_unchanged——不给 pretestsCommit / headCommit 就起验收，拒派并点名缺的比对参数", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  const res = await spawn(server, groupId, { role: "verifier", name: "vf-782", ticket: 782, workflowNode: "judge" });
  expectRefused(res, "judge without pretests", /pretests_unchanged/u);
  expect(res.text, "须点名缺的 pretestsCommit").toMatch(/pretestsCommit/u);
  expect(h.spawn.runs).toEqual([]);
  expect(h.spawn.writes).toEqual([]);
});

it("#782：workflowNode 在本组锁定的流程表里不存在时拒派并点名该节点 id", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  const res = await spawn(server, groupId, workerBody({ workflowNode: "no_such_node" }));
  expectRefused(res, "unknown workflow node", /no_such_node/u);
  expect(h.spawn.runs).toEqual([]);
});
