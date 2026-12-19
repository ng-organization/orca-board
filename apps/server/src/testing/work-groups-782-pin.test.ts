// 验收测试：#782「每个工作组起的时候记下所用表的版本，改表不影响正在跑的组」。黑盒：真后台 + 假 herdr-core / 假设备（#855 夹具），只经 HTTP。
//
// 「改表」的做法：交办人改了本机 orchestration.toml 后后台重新加载（这里用空数据目录重启后台，状态只能从 herdr-core 重建）。
// #782 新增约定（工人照此实现）：
// - workGroups.start 除了照旧记下 configVersion，还要把那一刻的三张表（角色表、AI 程序表、流程表）快照记在主控机 herdr-core 上
//   （放哪份文档、什么格式由实现定；文档名仍须 ≤ 32 字符），重启后也读得回来。
// - 之后这个组的 spawn（角色的 AI 程序 / 模型、workflowNode 节点上的 checks）一律按起组时锁定的那版表执行，不看后台当前加载的表；
//   改表之后新起的组才用新表，并锁定新表的 configVersion。
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { RunningServer } from "../index.ts";
import { call, okJson, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import {
  REMOTE, bootSpawn, createSpawnHarness, expectRefused, spawn, spawnOk, startedRun, workerBody,
} from "./work-groups-855-test-fixture.ts";

afterEach(runCleanups);

/** V1：审查用 google 模型、角色表不要求不同家，review 节点也不查——同家审查放行。 */
const V1_TABLES = [
  '[roles.reviewer]\nai_program = "agy"\nmodel = "gemini-4-neon-high"\nmust_differ_vendor_from = []\n',
  "[workflow.review]\nchecks = []\n",
].join("\n");
/** V2：只改两处——工人换成 gemini-helium-low；review 节点加上 vendor_differs_from_worker。 */
const V2_TABLES = [
  '[roles.reviewer]\nai_program = "agy"\nmodel = "gemini-4-neon-high"\nmust_differ_vendor_from = []\n',
  '[roles.worker]\nmodel = "gemini-helium-low"\n',
  '[workflow.review]\nchecks = ["vendor_differs_from_worker"]\n',
].join("\n");

const SpawnModelSchema = z.looseObject({ model: z.string() });
const GroupViewSchema = z.looseObject({ workGroup: z.looseObject({ configVersion: z.string() }) });

function reviewerBody(name: string): Record<string, unknown> {
  return { role: "reviewer", machine: REMOTE, name, ticket: 782, workflowNode: "review" };
}

async function lockedVersion(server: RunningServer, groupId: string): Promise<string> {
  return GroupViewSchema.parse(okJson(await call(server, "GET", `/work-groups/${groupId}`), `workGroups.get ${groupId}`)).workGroup.configVersion;
}

async function groupStartedBeforeTableChange() {
  const h = await createSpawnHarness();
  const v1 = await bootSpawn(h, { roles: V1_TABLES });
  const groupA = (await startGroup(v1.server)).groupId;
  await v1.server.stop();
  const v2 = await bootSpawn(h, { roles: V2_TABLES });
  expect(v2.configVersion, "改过表后当前配置版本应变化").not.toBe(v1.configVersion);
  return { h, server: v2.server, groupA, v1Version: v1.configVersion, v2Version: v2.configVersion };
}

it("#782 锁表：改表后，起表前的组 A 派工人仍用 V1 表里的模型；改表后新起的组 B 用 V2 表并锁定 V2 版本", async () => {
  const { h, server, groupA, v1Version, v2Version } = await groupStartedBeforeTableChange();
  const groupB = (await startGroup(server)).groupId;
  const inA = SpawnModelSchema.parse(spawnOk(await spawn(server, groupA, workerBody({ name: "wk-a" })), "worker → group A"));
  const inB = SpawnModelSchema.parse(spawnOk(await spawn(server, groupB, workerBody({ name: "wk-b" })), "worker → group B"));
  expect({ a: inA.model, b: inB.model }).toEqual({ a: "gemini-helium-high", b: "gemini-helium-low" });
  expect(startedRun(h, 0).params.labels?.["orca.model"], "组 A 终端标签记的是 V1 模型").toBe("gemini-helium-high");
  expect(startedRun(h, 1).params.labels?.["orca.model"], "组 B 终端标签记的是 V2 模型").toBe("gemini-helium-low");
  expect({ a: await lockedVersion(server, groupA), b: await lockedVersion(server, groupB) }).toEqual({ a: v1Version, b: v2Version });
});

it("#782 锁表：改表给 review 节点加了 vendor_differs_from_worker——组 A 仍按 V1 节点（不查）放行同家审查，新组 B 按 V2 拒派", async () => {
  const { h, server, groupA } = await groupStartedBeforeTableChange();
  const groupB = (await startGroup(server)).groupId;
  spawnOk(await spawn(server, groupA, workerBody({ name: "wk-a" })), "worker → group A");
  spawnOk(await spawn(server, groupB, workerBody({ name: "wk-b" })), "worker → group B");
  spawnOk(await spawn(server, groupA, reviewerBody("rv-a")), "same-vendor reviewer → group A at V1 review node");
  expectRefused(await spawn(server, groupB, reviewerBody("rv-b")), "same-vendor reviewer → group B at V2 review node", /vendor_differs_from_worker/u);
  expect(h.spawn.started()).toHaveLength(3);
});
