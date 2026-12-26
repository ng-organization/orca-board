import { WorkGroupRosterDocSchema } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { cleanupDisbandedRosterAssets, removeDisbandedWorktree } from "./work-group-disband-cleanup.ts";

const LOGGER: ServerLogger = {
  debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined,
  operation: () => undefined, usage: () => undefined, registerRemoteMachines: () => undefined, getDroppedCount: () => 0,
};

function rosterWithScratch(path: string) {
  return WorkGroupRosterDocSchema.parse({
    groupId: "wg-1-abc123", projectId: "repo:0123456789abcdef", issueNumber: 1, issueQueue: [], completedIssues: [], leadTerminalId: "m1:t1",
    configVersion: "0".repeat(64), createdAt: "2026-12-21T00:00:00.000Z", members: [],
    scratchDirs: [{ machineCode: "m1", path, repoPath: "/srv/repo", issueNumber: 1 }],
  });
}

describe("组解散清理：验收临时目录路径防线", () => {
  it.each(["/", "/a/../b", "rel"])("带 repoPath 的非法 scratchDir %j 不触发 git worktree 也不 rm", async (path) => {
    const calls: RemoteExecParams[] = [];
    const herdrClient = { execOnMachine: (p: RemoteExecParams) => { calls.push(p); return Promise.resolve(fakeHcExecResult()); } } satisfies Pick<HerdrClientPort, "execOnMachine">;
    await cleanupDisbandedRosterAssets({ herdrClient, logger: LOGGER }, rosterWithScratch(path), { byCode: new Map(), byName: new Map() });
    expect(calls).toEqual([]);
  });
});

const SHA = "a".repeat(40);
const TREE = { groupId: "wg-1-abc123", machine: "m1", repoPath: "/srv/repo-disband", worktreePath: "/srv/wt/one", branch: "feat/1" };

/** 分支没换、PR 头提交就是本地头提交、干净；`answers` 按子命令改其中几样。 */
function fakeMachine(answers: Readonly<Record<string, HerdrExecResult>>, movesAfterCheck = false) {
  let headLooks = 0;
  const steps: string[] = [];
  const defaults: Readonly<Record<string, HerdrExecResult>> = {
    gh: fakeHcExecResult({ stdout: JSON.stringify([{ number: 1, state: "MERGED", headRefOid: SHA }]) }),
    "symbolic-ref": fakeHcExecResult({ stdout: "refs/heads/feat/1\n" }), "rev-parse": fakeHcExecResult({ stdout: `${SHA}\n` }),
  };
  const herdrClient = {
    execOnMachine: ({ argv }: RemoteExecParams) => {
      const verb = argv[0] === "git" ? argv[3] ?? "" : argv[0] ?? "";
      if (verb === "worktree" || verb === "rm") steps.push(argv.slice(argv[0] === "git" ? 3 : 0).join(" "));
      if (verb === "rev-parse" && argv.at(-1) === "HEAD") headLooks += 1;
      if (verb === "rev-parse" && movesAfterCheck && headLooks > 1) return Promise.resolve(fakeHcExecResult({ stdout: `${"b".repeat(40)}\n` }));
      if (verb === "realpath") return Promise.resolve(fakeHcExecResult({ stdout: `${argv[1] ?? ""}\n` }));
      return Promise.resolve(answers[verb] ?? defaults[verb] ?? fakeHcExecResult());
    },
  } satisfies Pick<HerdrClientPort, "execOnMachine">;
  const logger: ServerLogger = { ...LOGGER, warn: (event, fields) => { steps.push(`warn ${event} ${JSON.stringify(fields)}`); } };
  return { steps, deps: { herdrClient, logger } };
}

describe("解散收登记的工作目录", () => {
  it("三样都过、干净 → 不带 --force 删", async () => {
    const { steps, deps } = fakeMachine({});
    expect(await removeDisbandedWorktree(deps, { ...TREE, force: false })).toEqual({ status: "removed" });
    expect(steps).toEqual(["worktree remove -- /srv/wt/one"]);
  });

  it.each([
    { status: "dirty_preserved", answers: { status: fakeHcExecResult({ stdout: "?? new.md\n" }) } },
    { status: "branch_changed_preserved", answers: { "symbolic-ref": fakeHcExecResult({ stdout: "refs/heads/feat/2\n" }) } },
    { status: "unmerged_preserved", answers: { gh: fakeHcExecResult({ stdout: "[]" }), "merge-base": fakeHcExecResult({ code: 1 }) } },
    { status: "check_failed_preserved", answers: { gh: fakeHcExecResult({ code: 1, stderr: "offline" }) } },
  ])("不带 force：$status，一条删除命令都不发", async ({ status, answers }) => {
    const { steps, deps } = fakeMachine(answers);
    expect(await removeDisbandedWorktree(deps, { ...TREE, force: false })).toMatchObject({ status });
    expect(steps).toEqual([]);
  });

  it("三样都过以后、动手之前又多了一个提交 → 不删", async () => {
    const { steps, deps } = fakeMachine({}, true);
    const outcome = await removeDisbandedWorktree(deps, { ...TREE, force: false });
    expect(outcome.status).toBe("check_failed_preserved");
    expect(outcome.detail).toContain("head_changed");
    expect(steps).toEqual([]);
  });

  it("目录已经没了 → already_absent", async () => {
    const { steps, deps } = fakeMachine({ test: fakeHcExecResult({ code: 1 }) });
    expect(await removeDisbandedWorktree(deps, { ...TREE, force: false })).toEqual({ status: "already_absent" });
    expect(steps).toEqual([]);
  });

  it("带 force：先记一条 warn 再强删；三样都过的不记", async () => {
    const moved = fakeMachine({ "symbolic-ref": fakeHcExecResult({ stdout: "refs/heads/feat/2\n" }) });
    expect(await removeDisbandedWorktree(moved.deps, { ...TREE, force: true })).toEqual({ status: "removed" });
    expect(moved.steps).toEqual([expect.stringMatching(/^warn work_group_disband_worktree_forced .*feat\/2.*a{40}/u), "worktree remove --force -- /srv/wt/one"]);
    const fine = fakeMachine({});
    await removeDisbandedWorktree(fine.deps, { ...TREE, force: true });
    expect(fine.steps).toEqual(["worktree remove --force -- /srv/wt/one"]);
  });

  it("带 force、提交在主干里但处于游离状态：也记一条", async () => {
    const { steps, deps } = fakeMachine({ "symbolic-ref": fakeHcExecResult({ code: 1 }) });
    await removeDisbandedWorktree(deps, { ...TREE, force: true });
    expect(steps[0]).toMatch(/^warn .*"reason":"detached"/u);
  });

  it("删不掉就抛错，让解散停下", async () => {
    const { deps } = fakeMachine({ worktree: fakeHcExecResult({ code: 128, stderr: "locked" }) });
    await expect(removeDisbandedWorktree(deps, { ...TREE, force: false })).rejects.toThrow(/git worktree remove failed .*exit code 128/u);
  });
});

describe("解散收登记的工作目录：没有自己 PR 的分支也按内容比主干 (#1957)", () => {
  const OTHER = "b".repeat(40);
  const NO_PR = {
    gh: fakeHcExecResult({ stdout: "[]" }),
    "merge-base": fakeHcExecResult({ code: 1 }),
  };

  it("没有 PR、提交已变基进主干（git cherry 全是 -）→ 工作目录收掉", async () => {
    const { steps, deps } = fakeMachine({ ...NO_PR, cherry: fakeHcExecResult({ stdout: `- ${OTHER}\n- ${SHA}\n` }) });
    expect(await removeDisbandedWorktree(deps, { ...TREE, force: false })).toEqual({ status: "removed" });
    expect(steps).toEqual(["worktree remove -- /srv/wt/one"]);
  });

  it("没有 PR、多一个主干里没有的提交（git cherry 有一行 +）→ 不收，说明原因", async () => {
    const { steps, deps } = fakeMachine({ ...NO_PR, cherry: fakeHcExecResult({ stdout: `- ${OTHER}\n+ ${SHA}\n` }) });
    const outcome = await removeDisbandedWorktree(deps, { ...TREE, force: false });
    expect(outcome.status).toBe("unmerged_preserved");
    expect(outcome.detail).toContain("the registered branch is not merged");
    expect(outcome.detail).toContain("feat/1");
    expect(steps).toEqual([]);
  });

  it("没有 PR、git cherry 失败 → 不收", async () => {
    const { steps, deps } = fakeMachine({ ...NO_PR, cherry: fakeHcExecResult({ code: 128, stderr: "unknown revision" }) });
    const outcome = await removeDisbandedWorktree(deps, { ...TREE, force: false });
    expect(outcome.status).not.toBe("removed");
    expect(steps).toEqual([]);
  });

  it.each([
    { when: "目录里有没提交的改动", extra: { status: fakeHcExecResult({ stdout: "?? new.md\n" }) }, status: "dirty_preserved" },
    { when: "查 PR 出错", extra: { gh: fakeHcExecResult({ code: 1, stderr: "offline" }) }, status: "check_failed_preserved" },
  ])("没有 PR、内容全在主干，但$when → 不收", async ({ extra, status }) => {
    const { steps, deps } = fakeMachine({ ...NO_PR, cherry: fakeHcExecResult({ stdout: `- ${SHA}\n` }), ...extra });
    expect(await removeDisbandedWorktree(deps, { ...TREE, force: false })).toMatchObject({ status });
    expect(steps).toEqual([]);
  });

  it.each([
    { when: "里面还有活着的终端 → 不收，说明原因", occupied: true, status: "check_failed_preserved", detail: "a terminal is still running inside", removes: 0 },
    { when: "里面没有活着的终端 → 收掉", occupied: false, status: "removed", detail: "", removes: 1 },
  ])("没有 PR、内容全在主干，$when", async ({ occupied, status, detail, removes }) => {
    const { steps, deps } = fakeMachine({ ...NO_PR, cherry: fakeHcExecResult({ stdout: `- ${SHA}\n` }) });
    const outcome = await removeDisbandedWorktree(deps, { ...TREE, force: false, occupied: () => Promise.resolve(occupied) });
    expect(outcome.status).toBe(status);
    expect(outcome.detail ?? "").toContain(detail);
    expect(steps).toHaveLength(removes);
  });
});

describe("解散收验收临时目录", () => {
  const clean = async (answers: Readonly<Record<string, HerdrExecResult>>, options?: { readonly force: boolean }) => {
    const { steps, deps } = fakeMachine({ find: fakeHcExecResult({ stdout: "/srv/scratch/app/.git\n" }), "rev-parse": fakeHcExecResult({ stdout: "\n.git\n" }), ...answers });
    return { steps, items: await cleanupDisbandedRosterAssets(deps, rosterWithScratch("/srv/scratch"), { byCode: new Map(), byName: new Map() }, options) };
  };
  const UNPUSHED = { "rev-list": fakeHcExecResult({ stdout: `${SHA}\n` }) };

  it("里面有没推的提交：不带 force 一样都不动，返回值写明；带 force 先记再删", async () => {
    const kept = await clean(UNPUSHED);
    expect(kept.items).toMatchObject([{ machineCode: "m1", path: "/srv/scratch", status: "unpushed_preserved" }]);
    expect(kept.items[0]?.detail).toContain("/srv/scratch/app: never pushed aaaaaaaaaaaa");
    expect(kept.steps).toEqual([]);
    const forced = await clean(UNPUSHED, { force: true });
    expect(forced.items).toEqual([{ machineCode: "m1", path: "/srv/scratch", status: "removed" }]);
    expect(forced.steps[0]).toMatch(/^warn work_group_disband_scratch_forced .*a{40}/u);
    expect(forced.steps.at(-1)).toBe("rm -rf -- /srv/scratch");
  });

  it("查不出来 → check_failed_preserved；删不掉 → remove_failed", async () => {
    expect((await clean({ find: fakeHcExecResult({ code: 1, stderr: "denied" }) })).items).toMatchObject([{ status: "check_failed_preserved" }]);
    const [stuck] = (await clean({ rm: fakeHcExecResult({ code: 1, stderr: "busy" }) })).items;
    expect(stuck?.status).toBe("remove_failed");
    expect(stuck?.detail).toMatch(/rm -rf failed .*exit code 1$/u);
  });
});
