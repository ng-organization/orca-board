// 验收测试：#1140（#1103 子单 2）标准 1 与标准 2——两张单工作组按单收 + 中途重启看板后台不残留，以及定期清扫兜底。
// 黑盒：真后台（startServer + 临时 ORCA_HOME）+ 假 herdr-core + 真实临时 git 仓库（不联网），只经公开 HTTP 接口触发与核验。
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunningServer } from "../index.ts";
import { SETTLE, call, okJson, runCleanups } from "./work-groups-805-test-fixture.ts";
import { startQueueGroup } from "./work-groups-queue-1098-test-fixture.ts";
import {
  FIRST, SECOND, expectWorktreeKept, expectWorktreeReaped, leadDoneFirst, rosterLists, stopRequests, worktreeRecord,
  type ReapHarness,
} from "./work-groups-reap-test-fixture.ts";
import {
  appendRoster, bootGcServer, createGcSweepHarness, spawnLocalWorker, triggerPatrol,
} from "./work-groups-gc-sweep-test-fixture.ts";

afterEach(runCleanups);

const DONE_BRANCH = "feat/101-done";
const WIP_BRANCH = "feat/102-wip";
const EXITED_HELPER = "m1:t77";
const LIVE_HELPER = "m1:t88";
const SESSION_EXITED = "orca-iso-102-exited";
const SESSION_DISBAND = "orca-iso-102-disband";

interface SecondIssueAssets {
  readonly workerAddress: string;
  readonly workerStagedDir: string;
  readonly orphanPendingDir: string;
  readonly disbandPendingDir: string;
  readonly scratch102: string;
}

async function runFirstIssueAndAdvance(server: RunningServer, rh: ReapHarness, groupId: string): Promise<string> {
  const worker101 = await spawnLocalWorker(server, rh, groupId, { name: "wk-101", ticket: FIRST });
  expect(existsSync(worker101.stagedDir), "第 101 单角色临时目录应已落盘").toBe(true);
  expect(rosterLists(rh, groupId).cleanupDirs, "spawn 落盘时应同步登记到 owg.pendingCleanupDirs").toContain(worker101.stagedDir);

  const scratch101 = rh.world.makeDir("scratch-verifier-101");
  const nested101 = rh.world.addNestedWorktree(scratch101);
  expect(rh.world.worktreeList(), "前提：主仓库登记了 101 验收目录里的 worktree").toContain(nested101);
  appendRoster(rh, groupId, {
    worktrees: [worktreeRecord(rh, DONE_BRANCH, FIRST), worktreeRecord(rh, WIP_BRANCH, SECOND)],
    scratchDirs: [{ machineCode: "m1", path: scratch101, repoPath: rh.world.repoPath, issueNumber: FIRST }],
  });

  await rh.core.finish(worker101.address);
  okJson(await leadDoneFirst(server, rh, groupId, DONE_BRANCH), "lead done #101");

  await expectWorktreeReaped(rh, groupId, DONE_BRANCH);
  await vi.waitFor(() => {
    expect(existsSync(scratch101), "101 验收临时目录应立刻收掉").toBe(false);
    expect(existsSync(worker101.stagedDir), "101 角色临时目录应已清除").toBe(false);
    expect(rh.world.worktreeList(), "主仓库不应残留 101 验收目录与已收工作目录登记").not.toContain(scratch101);
    expect(rosterLists(rh, groupId).cleanupDirs, "101 角色目录应移出 pendingCleanupDirs").not.toContain(worker101.stagedDir);
  }, SETTLE);
  expectWorktreeKept(rh, groupId, WIP_BRANCH, "第 102 单未合入，不应受第一张单回收影响");
  return worker101.stagedDir;
}

async function prepareSecondIssueAssets(server: RunningServer, rh: ReapHarness, groupId: string): Promise<SecondIssueAssets> {
  const worker102 = await spawnLocalWorker(server, rh, groupId, { name: "wk-102", ticket: SECOND });
  expect(existsSync(worker102.stagedDir), "第 102 单角色临时目录应已落盘").toBe(true);
  expect(rosterLists(rh, groupId).cleanupDirs, "102 spawn 落盘也应同步写入 owg.pendingCleanupDirs").toContain(worker102.stagedDir);

  await rh.core.addTerminal(LIVE_HELPER, { group: groupId, "orca.role": "worker" });
  const orphanPendingDir = rh.world.makeDir("orca-role-orphan-102");
  const disbandPendingDir = rh.world.makeDir("orca-role-disband-102");
  const scratch102 = rh.world.makeDir("scratch-verifier-102");
  const nested102 = rh.world.addNestedWorktree(scratch102);
  expect(rh.world.worktreeList(), "前提：主仓库登记了 102 验收目录里的 worktree").toContain(nested102);
  appendRoster(rh, groupId, {
    scratchDirs: [{ machineCode: "m1", path: scratch102, repoPath: rh.world.repoPath, issueNumber: SECOND }],
    pendingCleanupDirs: [
      { machineCode: "m1", dirPath: orphanPendingDir, agentId: EXITED_HELPER, issueNumber: SECOND },
      { machineCode: "m1", dirPath: disbandPendingDir, agentId: LIVE_HELPER, issueNumber: SECOND },
    ],
    isolatedSessions: [
      { machineCode: "m1", sessionName: SESSION_EXITED, agentId: EXITED_HELPER, issueNumber: SECOND },
      { machineCode: "m1", sessionName: SESSION_DISBAND, agentId: LIVE_HELPER, issueNumber: SECOND },
    ],
  });
  return {
    workerAddress: worker102.address,
    workerStagedDir: worker102.stagedDir,
    orphanPendingDir,
    disbandPendingDir,
    scratch102,
  };
}

describe("#1140 标准1：两张单工作组按单收 + 中途重启看板后台不残留", () => {
  it("标准1：第一张单报 done 推进后立即收掉工作目录、分支与验收临时目录；中途关闭并重启看板后台后，重启前建的角色临时目录及组解散时的 scratchDirs / pendingCleanupDirs / isolatedSessions 全部清干净", async () => {
    const gh = await createGcSweepHarness([
      { branch: DONE_BRANCH, kind: "merged" },
      { branch: WIP_BRANCH, kind: "open" },
    ]);
    const { rh } = gh;
    const server1 = await bootGcServer(gh);
    const groupId = await startQueueGroup(server1, [FIRST, SECOND]);

    const roleDir101 = await runFirstIssueAndAdvance(server1, rh, groupId);
    const assets102 = await prepareSecondIssueAssets(server1, rh, groupId);

    await server1.stop();
    rh.core.detach();
    await rh.core.finish(assets102.workerAddress);

    const server2 = await bootGcServer(gh);
    await triggerPatrol(server2);
    await vi.waitFor(() => {
      expect(existsSync(assets102.workerStagedDir), "重启后新后台应从持久化清单清掉重启前建的 102 角色目录").toBe(false);
      expect(existsSync(assets102.orphanPendingDir), "重启后新后台应清掉持久化 pendingCleanupDirs 中已退出成员目录").toBe(false);
      expect(stopRequests(rh, SESSION_EXITED).length, "重启后应补停已退出成员的隔离会话").toBeGreaterThan(0);
    }, SETTLE);

    okJson(await call(server2, "POST", `/work-groups/${groupId}/disband`, {}), "workGroups.disband");

    expect(existsSync(roleDir101), "结束后磁盘不得残留 101 角色临时目录").toBe(false);
    expect(existsSync(assets102.workerStagedDir), "结束后磁盘不得残留 102 角色临时目录").toBe(false);
    expect(existsSync(assets102.orphanPendingDir), "结束后磁盘不得残留已退出成员临时目录").toBe(false);
    expect(existsSync(assets102.disbandPendingDir), "解散时应同步清掉 owg.pendingCleanupDirs 登记目录").toBe(false);
    expect(existsSync(assets102.scratch102), "解散时应同步清掉 owg.scratchDirs 验收临时目录").toBe(false);
    expect(rh.world.worktreeList(), "解散时应先摘除 scratchDirs 里的 git worktree 登记").not.toContain(assets102.scratch102);
    expect(stopRequests(rh, SESSION_DISBAND).length, "解散时应同步停止 owg.isolatedSessions 登记的隔离会话").toBeGreaterThan(0);
    expect(rh.core.readDoc(`owg-${groupId}`).value, "解散后组文档应已清除").toBeNull();
  });
});

const STRAY_MERGED = "feat/101-stray-merged";
const STALE_PRUNABLE = "feat/101-stale-prunable";
const CTRL_OPEN = "feat/101-ctrl-open";
const CTRL_DIRTY = "feat/101-ctrl-dirty";
const CTRL_BUSY = "feat/101-ctrl-busy";

describe("#1140 标准2：定期清扫兜底", () => {
  it("标准2：巡检清扫触发后，遗漏未收的已合入干净工作目录与分支被兜底收掉、目录已删的失效 worktree 登记被 prune；未合入、脏目录与有活终端的工作目录原样保留", async () => {
    const gh = await createGcSweepHarness([
      { branch: STRAY_MERGED, kind: "merged" },
      { branch: STALE_PRUNABLE, kind: "merged" },
      { branch: CTRL_OPEN, kind: "open" },
      { branch: CTRL_DIRTY, kind: "merged" },
      { branch: CTRL_BUSY, kind: "merged" },
    ]);
    const { rh } = gh;
    const server = await bootGcServer(gh);
    const groupId = await startQueueGroup(server, [FIRST, SECOND]);

    const stalePath = rh.world.worktreePath(STALE_PRUNABLE);
    rmSync(stalePath, { recursive: true, force: true });
    expect(existsSync(stalePath), "前提：失效 worktree 目录本身已被删除").toBe(false);
    expect(rh.world.worktreeList(), "前提：主仓库仍留着失效 worktree 的 git 登记").toContain(stalePath);

    rh.world.makeDirty(CTRL_DIRTY);
    await rh.core.addTerminal("m1:t9", {}, join(rh.world.worktreePath(CTRL_BUSY), "src"));

    appendRoster(rh, groupId, {
      worktrees: [
        worktreeRecord(rh, STRAY_MERGED, FIRST),
        worktreeRecord(rh, STALE_PRUNABLE, FIRST),
        worktreeRecord(rh, CTRL_OPEN, FIRST),
        worktreeRecord(rh, CTRL_DIRTY, FIRST),
        worktreeRecord(rh, CTRL_BUSY, FIRST),
      ],
    });

    await triggerPatrol(server);

    await expectWorktreeReaped(rh, groupId, STRAY_MERGED);
    await vi.waitFor(() => {
      expect(rh.world.worktreeList(), "失效 worktree 登记应已被 git worktree prune 清除").not.toContain(stalePath);
      expect(rosterLists(rh, groupId).worktreeBranches, "失效记录应移出 owg.worktrees").not.toContain(STALE_PRUNABLE);
      expect(rh.world.branchExists(STALE_PRUNABLE), "已合入失效 worktree 的本地分支应被清理").toBe(false);
    }, SETTLE);
    expect(rh.world.worktreeList(), "已收工作目录不应留在主仓库 git worktree 列表").not.toContain(rh.world.worktreePath(STRAY_MERGED));

    expectWorktreeKept(rh, groupId, CTRL_OPEN, "未合入 PR");
    expectWorktreeKept(rh, groupId, CTRL_DIRTY, "工作区有未提交改动");
    expectWorktreeKept(rh, groupId, CTRL_BUSY, "活终端 cwd 在工作目录内");
    expect([...rosterLists(rh, groupId).worktreeBranches].sort(), "组文档只应保留三条对照组工作目录").toEqual([
      CTRL_BUSY, CTRL_DIRTY, CTRL_OPEN,
    ]);
  });
});
