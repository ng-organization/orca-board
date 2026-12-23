// 起人失败以后撤干净的单测（不起后台；整条路的验收在 testing/work-groups-spawn-delivery.test.ts）：
// 这次新建的分支也要撤，不然照报错提示重试会撞上「分支已存在」；撤不掉的要说出来，名册里的记录留给后面的清扫。
import { WorkGroupRosterDocSchema, workGroupRosterDocName } from "@orca-board/contract";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { emptyRollbackState, rollbackFailedSpawn } from "./work-group-spawn-rollback.ts";

const NEW_BRANCH = {
  originUrl: "https://example.com/org/repo.git", repoPath: "/srv/repo",
  worktreePath: "/srv/trees/wk", branch: "feat/wk", baseRef: "origin/main",
};
const REMOTE_BRANCH = {
  originUrl: NEW_BRANCH.originUrl, repoPath: NEW_BRANCH.repoPath,
  worktreePath: NEW_BRANCH.worktreePath, branch: NEW_BRANCH.branch,
};

const BEFORE = WorkGroupRosterDocSchema.parse({
  groupId: "wg-1254-abc123", projectId: `local:m1:${"a".repeat(16)}`, issueNumber: 1254, leadTerminalId: "m1:t1",
  configVersion: "a".repeat(64), createdAt: "2026-12-22T00:00:00.000Z",
  members: [{ terminalId: "m1:t2", address: "t2", role: "reviewer", deliveredReportSeq: 0 }],
});

/** 起到一半（已建工作目录、已写名册）时撤掉；argv 里同时含 `failing` 每一项的命令回失败。 */
async function rollback(worktree: typeof REMOTE_BRANCH & { readonly baseRef?: string }, failing: readonly string[] = []) {
  const core = new FakeWorkGroupCore("/srv");
  const argvs: string[] = [];
  const herdrClient = {
    ...core.client,
    execOnMachine: (params: RemoteExecParams) => {
      argvs.push(params.argv.join(" "));
      const fails = failing.length > 0 && failing.every((part) => params.argv.includes(part));
      return Promise.resolve(fakeHcExecResult(fails ? { code: 1, stderr: "refused\n" } : {}));
    },
  };
  await core.addTerminal("t9");
  const docName = workGroupRosterDocName(BEFORE.groupId);
  core.writeDocDirect(docName, {
    ...BEFORE,
    members: [...BEFORE.members, { terminalId: "m1:t9", address: "t9", role: "worker", deliveredReportSeq: 0 }],
    worktrees: [{ machineCode: "m1", branch: worktree.branch, repoPath: worktree.repoPath, worktreePath: worktree.worktreePath, issueNumber: 1254 }],
  });
  const logger = createNoopLogger();
  const leftovers = await rollbackFailedSpawn({
    deps: { herdrClient, herdrDispatch: core.dispatch, logger, cleanupTracker: new WorkGroupCleanupTracker({ herdrClient, logger }) },
    validated: { target: { isLocal: true, machineCode: "m1", hcMachineName: "m1", hcMachineId: null } },
    rosterBefore: BEFORE,
    worktree,
    state: { ...emptyRollbackState(true), terminalAddress: "t9", terminalId: "m1:t9", rosterTouched: true },
    slotSpecs: [],
    pendingHolder: "m1:t_pending_x",
    machineCtx: { byCode: new Map(), byName: new Map() },
  });
  return { leftovers, argvs, roster: WorkGroupRosterDocSchema.parse(core.readDoc(docName).value) };
}

const REMOVE_TREE = "git -C /srv/repo worktree remove --force -- /srv/trees/wk";
const DELETE_BRANCH = "git -C /srv/repo branch -D -- feat/wk";

it("新建的工作目录和分支一起撤掉，名册回到起之前", async () => {
  const { leftovers, argvs, roster } = await rollback(NEW_BRANCH);
  expect(leftovers).toEqual([]);
  expect(argvs.filter((argv) => argv === REMOVE_TREE || argv === DELETE_BRANCH)).toEqual([REMOVE_TREE, DELETE_BRANCH]);
  expect(roster).toEqual(BEFORE);
});

it("从远端检出的分支不删", async () => {
  const { leftovers, argvs } = await rollback(REMOTE_BRANCH);
  expect(leftovers).toEqual([]);
  expect(argvs).toContain(REMOVE_TREE);
  expect(argvs).not.toContain(DELETE_BRANCH);
});

it("新分支上已经有自己的提交就留着，并报出来", async () => {
  const { leftovers, argvs, roster } = await rollback(NEW_BRANCH, ["merge-base"]);
  expect(leftovers).toEqual(["branch feat/wk"]);
  expect(argvs).not.toContain(DELETE_BRANCH);
  expect(roster).toEqual(BEFORE);
});

it("工作目录删不掉：报出来，名册里留着它的登记，人照样撤掉", async () => {
  const { leftovers, argvs, roster } = await rollback(NEW_BRANCH, ["worktree", "remove"]);
  expect(leftovers).toEqual(["worktree /srv/trees/wk"]);
  expect(argvs).not.toContain(DELETE_BRANCH);
  expect(roster.members).toEqual(BEFORE.members);
  expect(roster.worktrees).toMatchObject([{ worktreePath: "/srv/trees/wk" }]);
});
