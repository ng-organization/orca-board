// 验收：打回的测试（#1139 标准 3「多单工作组在第一张单合入/推进后，第一张单的干净已合入工作目录、本地分支……立刻被回收」）。
// 按单收（work-group-reap.ts reapIssueWorktrees）只收 owg-<groupId>.worktrees 里 issueNumber 等于完成单号的工作目录；
// 但后台自己经 POST /work-groups/{groupId}/spawn 带 worktree 起成员时，登记进组文档的工作目录不带 issueNumber，
// 于是真实流程里后台建的工作目录在本单合入 / 报 done 推进后永远不会被按单收。
// 黑盒：真后台 + 假 herdr-core / 假设备，只经 HTTP 调用，读主控机上的组文档。
import { WorkGroupRosterDocSchema } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { ORIGIN_URL } from "./work-groups-855-device-test-fixture.ts";
import { bootSpawn, createSpawnHarness, spawn, spawnOk, workerBody, type SpawnHarness } from "./work-groups-855-test-fixture.ts";

afterEach(runCleanups);

const GROUP_ISSUE = 123456;
const WORKTREE = {
  originUrl: ORIGIN_URL, repoPath: "/srv/orca/repos/repo",
  worktreePath: "/srv/orca/worktrees/wg-1139-a", branch: "feat/1139-a", baseRef: "origin/main",
};

async function spawnWithWorktree(h: SpawnHarness, body: Readonly<Record<string, unknown>>): Promise<string> {
  const booted = await bootSpawn(h, { roles: '[roles.worker]\naccount_alias = "agy-helium"\n' });
  const { groupId } = await startGroup(booted.server);
  spawnOk(await spawn(booted.server, groupId, body), "spawn worker with worktree");
  return groupId;
}

function registeredIssueOf(h: SpawnHarness, groupId: string): number | undefined {
  const roster = WorkGroupRosterDocSchema.parse(h.core.readDoc(`owg-${groupId}`).value);
  const entry = roster.worktrees.find((w) => w.worktreePath === WORKTREE.worktreePath);
  expect(entry, `owg-${groupId} 应登记工作目录 ${WORKTREE.worktreePath}：${JSON.stringify(roster.worktrees)}`).toBeDefined();
  return entry?.issueNumber;
}

it("验收打回 #1139 标准3：带 worktree 起成员并给了 ticket 时，登记进 owg-<groupId>.worktrees 的工作目录须带 issueNumber=ticket，按单收才认得这是哪张单的工作目录", async () => {
  const h = await createSpawnHarness();
  const groupId = await spawnWithWorktree(h, workerBody({ worktree: WORKTREE, ticket: 855 }));
  expect(registeredIssueOf(h, groupId), "按单收只收 issueNumber 等于完成单号的工作目录；不带单号就永远收不到").toBe(855);
});

it("验收打回 #1139 标准3：带 worktree 起成员没给 ticket 时，登记的工作目录须带本组当前单号作 issueNumber", async () => {
  const h = await createSpawnHarness();
  const body = Object.fromEntries(Object.entries(workerBody({ worktree: WORKTREE })).filter(([key]) => key !== "ticket"));
  const groupId = await spawnWithWorktree(h, body);
  expect(registeredIssueOf(h, groupId), "没给 ticket 时起成员用的是本组当前单号，登记也应一致").toBe(GROUP_ISSUE);
});
