// 验收测试：#855（#746 M1c-2）标准 6——起终端失败回滚、角色终端退出（finished / removed）与 workGroups.disband 的清理。
// 黑盒：真后台 + 假 herdr-core / 假设备。凭证是否吊销看用它调 GET /slots 的状态码（200 能用、401 已吊销）；
// 投放目录是否清掉看假设备内存文件系统；名额看 GET /slots；worktree 看 git worktree remove 是否在 box2 上跑过。
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { RunningServer } from "../index.ts";
import { SETTLE, call, okJson, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import { ORIGIN_URL } from "./work-groups-855-device-test-fixture.ts";
import {
  REMOTE, allSlotRefs, bootSpawn, createSpawnHarness, spawn, spawnOk, stagedAssets, startedRun, tokenStatus, workerBody,
  type SpawnHarness, type StagedAssets,
} from "./work-groups-855-test-fixture.ts";

afterEach(runCleanups);

const WORKER_LIMIT = "[roles.worker]\nmax_concurrent_per_project = 2\n";
const DisbandSummarySchema = z.looseObject({
  worktrees: z.array(z.looseObject({ worktreePath: z.string(), status: z.string() })),
});

function worktree(tag: string): { readonly originUrl: string; readonly repoPath: string; readonly worktreePath: string; readonly branch: string; readonly baseRef: string } {
  return { originUrl: ORIGIN_URL, repoPath: "/srv/orca/repos/repo", worktreePath: `/srv/orca/worktrees/wg-855-${tag}`, branch: `feat/855-${tag}`, baseRef: "origin/main" };
}

async function expectCleaned(h: SpawnHarness, server: RunningServer, assets: StagedAssets): Promise<void> {
  await vi.waitFor(async () => {
    expect(await tokenStatus(server, assets.token), "角色凭证应已吊销").toBe(401);
    expect(h.spawn.leftovers(assets.machine, assets.dir), "目标设备上的投放目录应已清掉").toEqual([]);
  }, SETTLE);
}

async function spawnWithWorktrees(h: SpawnHarness, tags: readonly string[]) {
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  for (const tag of tags) spawnOk(await spawn(server, groupId, workerBody({ name: `wk-${tag}`, worktree: worktree(tag) })), `spawn wk-${tag}`);
  const assets = h.spawn.started().map((run) => stagedAssets(h, run));
  expect(assets).toHaveLength(tags.length);
  for (const staged of assets) expect(await tokenStatus(server, staged.token)).toBe(200);
  return { server, groupId, assets };
}

function disbandSummary(body: unknown): Readonly<Record<string, string>> {
  return Object.fromEntries(DisbandSummarySchema.parse(body).worktrees.map((w) => [w.worktreePath, w.status]));
}

it("#855 标准6：terminal.run 失败时回滚——吊销已签凭证（401）、清掉已投放的目录、释放已占的名额", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h, { roles: WORKER_LIMIT });
  const { groupId } = await startGroup(server);
  h.spawn.failRuns = true;
  const res = await spawn(server, groupId, workerBody());
  expect([200, 401, 404], `起终端失败须报错：HTTP ${String(res.status)} ${res.text.slice(0, 300)}`).not.toContain(res.status);
  const [attempt] = h.spawn.runs;
  if (attempt === undefined) throw new Error("spawn never reached terminal.run, so the rollback path was not exercised");
  const assets = stagedAssets(h, attempt);
  expect(await tokenStatus(server, assets.token)).toBe(401);
  expect(h.spawn.leftovers(REMOTE, assets.dir)).toEqual([]);
  expect(await allSlotRefs(server), "名额与排队都应释放").toEqual([]);
});

it("#855 标准6：角色配了并发上限时起终端前占名额，起好后名额记在真实终端名下", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h, { roles: WORKER_LIMIT });
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody()), "spawn worker");
  const run = startedRun(h);
  await vi.waitFor(async () => {
    expect((await allSlotRefs(server)).map(toAddress)).toEqual([run.address]);
  }, SETTLE);
});

for (const exit of ["finished", "removed"] as const) {
  it(`#855 标准6：角色终端 ${exit} 后吊销它的凭证（401）并清掉目标设备上的投放目录`, async () => {
    const h = await createSpawnHarness();
    const { server } = await bootSpawn(h);
    const { groupId } = await startGroup(server);
    spawnOk(await spawn(server, groupId, workerBody()), "spawn worker");
    const run = startedRun(h);
    const assets = stagedAssets(h, run);
    expect(await tokenStatus(server, assets.token), "退出前凭证可用").toBe(200);
    await (exit === "finished" ? h.core.finish(run.address) : h.core.remove(run.address));
    await expectCleaned(h, server, assets);
  });
}

it("#855 标准6：disband 默认吊销成员凭证、清掉投放目录与本组登记的干净 worktree，保留有未提交改动的脏 worktree", async () => {
  const h = await createSpawnHarness();
  const { server, groupId, assets } = await spawnWithWorktrees(h, ["clean", "dirty"]);
  const clean = worktree("clean").worktreePath;
  const dirty = worktree("dirty").worktreePath;
  h.spawn.devices.dirtyWorktrees.add(dirty);
  const body = okJson(await call(server, "POST", `/work-groups/${groupId}/disband`, {}), "workGroups.disband");
  expect(disbandSummary(body)).toEqual({ [clean]: "removed", [dirty]: "dirty_preserved" });
  expect(h.spawn.devices.execsWith(REMOTE, "worktree", "remove", clean).length, "干净的 worktree 在 box2 上 git worktree remove").toBeGreaterThan(0);
  expect(h.spawn.devices.fs.get(REMOTE, clean)).toBeUndefined();
  expect(h.spawn.devices.fs.get(REMOTE, dirty), "脏 worktree 默认保留").toBeDefined();
  expect(h.spawn.devices.execsWith(REMOTE, "worktree", "remove", "--force"), "默认不强删").toEqual([]);
  for (const staged of assets) await expectCleaned(h, server, staged);
});

it("#855 标准6：disband 传 force: true 时连有未提交改动的 worktree 一起清掉", async () => {
  const h = await createSpawnHarness();
  const { server, groupId, assets } = await spawnWithWorktrees(h, ["forced"]);
  const forced = worktree("forced").worktreePath;
  h.spawn.devices.dirtyWorktrees.add(forced);
  const body = okJson(await call(server, "POST", `/work-groups/${groupId}/disband`, { force: true }), "workGroups.disband force");
  expect(disbandSummary(body)).toEqual({ [forced]: "removed" });
  expect(h.spawn.devices.fs.get(REMOTE, forced)).toBeUndefined();
  for (const staged of assets) await expectCleaned(h, server, staged);
});
