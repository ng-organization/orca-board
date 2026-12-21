// 验收测试：#1139（#1103 子单 1）标准 2、标准 3——验收临时目录里 git worktree 登记的清理、多单工作组按单立即回收与
// 成员隔离会话跟随停止；另有一条经合入终态（POST /work-groups/{groupId}/merge 回 merged）触发的按单收。
// 黑盒：真后台 + 假 herdr-core + 真 git 仓库 + 假 GitHub，只经 HTTP 调用；约定见 work-groups-reap-test-fixture.ts 开头。
import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SETTLE, call, okJson, runCleanups } from "./work-groups-805-test-fixture.ts";
import {
  FIRST, SECOND, bootReapGroup, createReapHarness, expectWorktreeKept, expectWorktreeReaped, leadDoneFirst, memberRecord,
  rosterLists, seedRoster, stopRequests, worktreeRecord,
} from "./work-groups-reap-test-fixture.ts";

afterEach(runCleanups);

const DONE_BRANCH = "feat/101-done";
const WIP_BRANCH = "feat/102-wip";
const EXITED = "m1:t7";
const LIVE = "m1:t8";
const SESSION_FIRST = "orca-iso-101-verifier";
const SESSION_SECOND = "orca-iso-102-worker";

describe("#1139 标准2：验收临时目录里的 git worktree 登记一并摘除", () => {
  it("标准2：第 101 张单的验收临时目录里用 git worktree add 建过额外工作目录，报 done #101 后主仓库 git worktree list --porcelain 不再有该临时目录下的登记，临时目录也删了、移出 owg.scratchDirs", async () => {
    const rh = await createReapHarness([{ branch: DONE_BRANCH, kind: "merged" }]);
    const { server, groupId } = await bootReapGroup(rh);
    const scratch = rh.world.makeDir("scratch-verifier-101");
    const nested = rh.world.addNestedWorktree(scratch);
    expect(rh.world.worktreeList(), "前提：主仓库登记了验收目录里的 worktree").toContain(nested);
    seedRoster(rh, groupId, { scratchDirs: [{ machineCode: "m1", path: scratch, repoPath: rh.world.repoPath, issueNumber: FIRST }] });

    okJson(await leadDoneFirst(server, rh, groupId, DONE_BRANCH), "lead done #101");

    await vi.waitFor(() => {
      expect(existsSync(scratch), "验收临时目录应删掉").toBe(false);
      expect(rosterLists(rh, groupId).scratchPaths, "应移出 owg.scratchDirs").not.toContain(scratch);
      expect(rh.world.worktreeList(), "主仓库不应留下验收临时目录下的 worktree 登记").not.toContain(scratch);
    }, SETTLE);
  });
});

describe("#1139 标准3：多单工作组第一张单推进后立即按单回收", () => {
  it("标准3：[101,102] 组报 done #101 推进到 102 后，101 的已合入干净工作目录、本地分支、验收临时目录、已退出成员的角色临时目录立刻收掉，101 登记的隔离会话收到停止命令；102 未合入的工作目录、分支、活成员及其登记原样不动", async () => {
    const rh = await createReapHarness([{ branch: DONE_BRANCH, kind: "merged" }, { branch: WIP_BRANCH, kind: "open" }]);
    const { server, groupId } = await bootReapGroup(rh);
    await rh.core.addTerminal(EXITED, { group: groupId, "orca.role": "worker" }, rh.world.worktreePath(DONE_BRANCH));
    await rh.core.finish(EXITED);
    await rh.core.addTerminal(LIVE, { group: groupId, "orca.role": "worker" }, rh.world.worktreePath(WIP_BRANCH));
    const scratch = rh.world.makeDir("scratch-verifier-101");
    const roleFirst = rh.world.makeDir("orca-role.first101");
    const roleSecond = rh.world.makeDir("orca-role.second102");
    seedRoster(rh, groupId, {
      members: [memberRecord(EXITED), memberRecord(LIVE)],
      worktrees: [worktreeRecord(rh, DONE_BRANCH, FIRST), worktreeRecord(rh, WIP_BRANCH, SECOND)],
      scratchDirs: [{ machineCode: "m1", path: scratch, repoPath: rh.world.repoPath, issueNumber: FIRST }],
      pendingCleanupDirs: [
        { machineCode: "m1", dirPath: roleFirst, agentId: EXITED, issueNumber: FIRST },
        { machineCode: "m1", dirPath: roleSecond, agentId: LIVE, issueNumber: SECOND },
      ],
      isolatedSessions: [
        { machineCode: "m1", sessionName: SESSION_FIRST, agentId: EXITED, issueNumber: FIRST },
        { machineCode: "m1", sessionName: SESSION_SECOND, agentId: LIVE, issueNumber: SECOND },
      ],
    });

    okJson(await leadDoneFirst(server, rh, groupId, DONE_BRANCH), "lead done #101");

    await expectWorktreeReaped(rh, groupId, DONE_BRANCH);
    await vi.waitFor(() => {
      const lists = rosterLists(rh, groupId);
      expect({ scratch: existsSync(scratch), role: existsSync(roleFirst) }, "101 的验收临时目录与角色临时目录应删掉").toEqual({ scratch: false, role: false });
      expect(lists.scratchPaths, "101 的验收临时目录应移出 owg.scratchDirs").not.toContain(scratch);
      expect(lists.cleanupDirs, "101 的角色临时目录应移出 owg.pendingCleanupDirs").not.toContain(roleFirst);
      expect(lists.sessions, "101 的隔离会话应移出 owg.isolatedSessions").not.toContain(SESSION_FIRST);
      expect(stopRequests(rh, SESSION_FIRST).length, `101 的隔离会话应收到停止命令；machine.exec: ${JSON.stringify(rh.execs.map((e) => e.argv))}`).toBeGreaterThan(0);
    }, SETTLE);

    expectWorktreeKept(rh, groupId, WIP_BRANCH, "102 还没合入");
    const lists = rosterLists(rh, groupId);
    expect(existsSync(roleSecond), "102 活成员的角色临时目录不能删").toBe(true);
    expect(lists.cleanupDirs, "102 活成员的角色临时目录登记要留着").toContain(roleSecond);
    expect(lists.sessions, "102 活成员的隔离会话登记要留着").toContain(SESSION_SECOND);
    expect(stopRequests(rh, SESSION_SECOND), "102 活成员的隔离会话不能停").toEqual([]);
    expect(lists.memberIds, "102 的活成员仍在花名册里").toContain(LIVE);
    expect([...rh.core.kills, ...rh.core.removes], "102 的活成员终端不能被停或删").not.toContain("t8");
  });
});

describe("#1139 合入终态触发按单收", () => {
  it("标准1 / 标准3：POST /work-groups/{groupId}/merge 回 merged（PR 头提交 = 本地分支头提交）后立即收当前单 101 的已合入干净工作目录与本地分支；同单刚从 origin/main 新建、没有 PR 的分支保留", async () => {
    const rh = await createReapHarness([{ branch: "feat/101-fresh", kind: "fresh" }, { branch: DONE_BRANCH, kind: "merged" }]);
    const { server, groupId } = await bootReapGroup(rh);
    seedRoster(rh, groupId, { worktrees: [worktreeRecord(rh, "feat/101-fresh", FIRST), worktreeRecord(rh, DONE_BRANCH, FIRST)] });
    const pr = rh.github.prOf(DONE_BRANCH);

    const merged = okJson(await call(server, "POST", `/work-groups/${groupId}/merge`, { pr: pr.number, headCommit: pr.headRefOid }), "workGroups.merge");
    expect(merged).toMatchObject({ status: "merged" });

    await expectWorktreeReaped(rh, groupId, DONE_BRANCH);
    expectWorktreeKept(rh, groupId, "feat/101-fresh", "0 提交新分支、没有已合入 PR");
  });
});
