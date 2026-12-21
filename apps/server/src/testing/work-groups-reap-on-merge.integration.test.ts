// 验收测试：#1139（#1103 子单 1）标准 1、标准 4——共享合入判定与误删防护、清理清单持久化进组文档。
// 黑盒：真后台 + 假 herdr-core + 真 git 仓库（本地 bare 远端，不联网、不 push）+ 假 GitHub，只经 HTTP 调用；
// 看工作目录在不在、本地分支在不在、owg-<groupId> 里的登记。触发：两张单 [101, 102] 的组，负责人报 done #101 推进到 102。
// 每条「保留」用例都带一条该收的对照工作目录（排在后面），等对照收掉以后再看被保护的那条，证明按单收确实跑过。
// 接口与字段约定写在 work-groups-reap-test-fixture.ts 与 work-groups-reap-github-test-fixture.ts 开头。
import { join } from "node:path";
import { WorkGroupRosterDocSchema } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { PROJECT_ID, addMember, boot, call, createHarness, okJson, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import type { BranchSpec } from "./work-groups-reap-git-test-fixture.ts";
import {
  FIRST, bootReapGroup, createReapHarness, expectWorktreeKept, expectWorktreeReaped, leadDoneFirst, rosterLists, seedRoster,
  worktreeRecord, type ReapHarness,
} from "./work-groups-reap-test-fixture.ts";

afterEach(runCleanups);

const CONTROL = "feat/101-control";

describe("#1139 标准1：三项共享判定（已合入正证据、干净、无活终端）", () => {
  it("标准1：本地头提交就是已合入 PR 的头提交（①），或有已合入 PR 且 git cherry 全是 -（②，rebase / squash 合入），干净、无活终端 → 报 done #101 后删工作目录、删本地分支、移出 owg.worktrees", async () => {
    const rh = await createReapHarness([{ branch: "feat/101-merged", kind: "merged" }, { branch: "feat/101-rebased", kind: "rebased" }]);
    const { server, groupId } = await bootReapGroup(rh);
    seedRoster(rh, groupId, { worktrees: [worktreeRecord(rh, "feat/101-merged", FIRST), worktreeRecord(rh, "feat/101-rebased", FIRST)] });

    okJson(await leadDoneFirst(server, rh, groupId, "feat/101-merged"), "lead done #101");

    await expectWorktreeReaped(rh, groupId, "feat/101-merged");
    await expectWorktreeReaped(rh, groupId, "feat/101-rebased");
    expect(rh.world.worktreeList(), "主仓库不应留下已收工作目录的登记").not.toContain(rh.world.worktreePath("feat/101-merged"));
  });

  interface KeepCase {
    readonly label: string;
    readonly subject: BranchSpec;
    readonly prepare: (rh: ReapHarness, groupId: string) => Promise<void> | void;
  }

  const KEEP_CASES: readonly KeepCase[] = [
    {
      label: "刚从 origin/main 新建的 0 提交分支（没有已合入 PR）",
      subject: { branch: "feat/101-fresh", kind: "fresh" },
      prepare: () => undefined,
    },
    {
      label: "PR 合入后本地又补了新提交（头提交不在已合入 PR 里，git cherry 有 +）",
      subject: { branch: "feat/101-followup", kind: "merged" },
      prepare: (rh) => { rh.world.commitLocally("feat/101-followup"); },
    },
    {
      label: "已合入但工作区有未提交改动（git status --porcelain 非空）",
      subject: { branch: "feat/101-dirty", kind: "merged" },
      prepare: (rh) => { rh.world.makeDirty("feat/101-dirty"); },
    },
    {
      label: "已合入、干净，但还有活终端的 cwd 在它的子目录里",
      subject: { branch: "feat/101-busy", kind: "merged" },
      prepare: (rh) => rh.core.addTerminal("m1:t9", {}, join(rh.world.worktreePath("feat/101-busy"), "src")),
    },
  ];

  it.each(KEEP_CASES)("标准1：$label → 一律保留，不删工作目录也不删本地分支（同组已合入的对照照常收掉）", async ({ label, subject, prepare }) => {
    const rh = await createReapHarness([subject, { branch: CONTROL, kind: "merged" }]);
    const { server, groupId } = await bootReapGroup(rh);
    seedRoster(rh, groupId, { worktrees: [worktreeRecord(rh, subject.branch, FIRST), worktreeRecord(rh, CONTROL, FIRST)] });
    await prepare(rh, groupId);

    okJson(await leadDoneFirst(server, rh, groupId, CONTROL), "lead done #101");

    await expectWorktreeReaped(rh, groupId, CONTROL);
    expectWorktreeKept(rh, groupId, subject.branch, label);
    expect(rosterLists(rh, groupId).worktreeBranches, "组文档里只剩被保护的这一条").toEqual([subject.branch]);
  });
});

const ISSUE = 123456;
const LIVE_MEMBER = "m1:t5";
const BASE_DOC = {
  groupId: "wg-1139-a1b2c3", projectId: PROJECT_ID, issueNumber: ISSUE, leadTerminalId: "m1:t1",
  configVersion: "c".repeat(64), createdAt: "2026-12-21T00:00:00.000Z", members: [],
} as const;
const CLEANUP_LISTS = {
  worktrees: [{ machineCode: "m1", branch: "feat/123456-worker", repoPath: "/srv/orca-data/repos/widgets", worktreePath: "/srv/orca-data/wt/wg-1139/worker", issueNumber: ISSUE }],
  scratchDirs: [{ machineCode: "m1", path: "/srv/orca-data/scratch/verifier-123456", repoPath: "/srv/orca-data/repos/widgets", issueNumber: ISSUE }],
  pendingCleanupDirs: [{ machineCode: "m1", dirPath: "/tmp/orca-role.A1b2C3d4E5", agentId: LIVE_MEMBER, issueNumber: ISSUE }],
  isolatedSessions: [{ machineCode: "m1", sessionName: "orca-iso-123456", agentId: LIVE_MEMBER, issueNumber: ISSUE }],
} as const;

describe("#1139 标准4：成员角色临时目录、验收临时目录与隔离会话的登记持久化在 owg-<groupId>", () => {
  it("标准4：WorkGroupRosterDocSchema 认 worktrees[].issueNumber、scratchDirs、pendingCleanupDirs、isolatedSessions 并原样保留；老文档缺这几项时按空数组读", () => {
    const legacy = WorkGroupRosterDocSchema.safeParse(BASE_DOC);
    expect(legacy.success, legacy.error?.message).toBe(true);
    expect(legacy.data).toMatchObject({ worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [] });

    const extended = WorkGroupRosterDocSchema.safeParse({ ...BASE_DOC, ...CLEANUP_LISTS });
    expect(extended.success, extended.error?.message).toBe(true);
    expect(extended.data).toMatchObject(CLEANUP_LISTS);
  });

  it("标准4：写进 owg-<groupId> 的清理清单经 GET /work-groups/{groupId} 完整读回；换一个全新数据目录的后台再读，清单原样还在", async () => {
    const h = await createHarness();
    const first = await boot(h);
    const { groupId } = await startGroup(first.server);
    await addMember(h, LIVE_MEMBER, groupId);
    const current: unknown = h.core.readDoc(`owg-${groupId}`).value;
    h.core.writeDocDirect(`owg-${groupId}`, { ...(typeof current === "object" ? current : {}), ...CLEANUP_LISTS });

    const fromFirst = okJson(await call(first.server, "GET", `/work-groups/${groupId}`), "workGroups.get (first server)");
    expect(fromFirst).toMatchObject({ workGroup: CLEANUP_LISTS });

    const second = await boot(h);
    const fromSecond = okJson(await call(second.server, "GET", `/work-groups/${groupId}`), "workGroups.get (fresh server)");
    expect(fromSecond).toMatchObject({ workGroup: CLEANUP_LISTS });
  });
});
