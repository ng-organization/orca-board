// 验收测试：同一个仓库经符号链接写成两种路径时，仓库操作仍排进同一条队、严格互斥；不同仓库或不同机器互不阻塞。
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { checkTreeBeforeClosing } from "./work-group-close-tree-check.ts";
import { dropGroupBranch } from "./work-group-disband-branches.ts";
import { removeDisbandedWorktree } from "./work-group-disband-cleanup.ts";
import { dropScratchWorktrees, reapMergedWorktree, type LiveView } from "./work-group-gc-rules.ts";
import { cleanupWorkGroupWorktree, type WorktreeDeps } from "./work-group-worktree.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const nextTurn = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
async function settleQueue(): Promise<void> {
  for (let i = 0; i < 25; i += 1) await nextTurn();
}

function isRealpathProbe(argv: readonly string[]): boolean {
  const [bin = "", first = "", second = ""] = argv;
  if (bin === "realpath") return true;
  if (bin === "readlink" && first === "-f") return true;
  return (bin === "sh" || bin === "bash") && first === "-c" && second.includes("pwd -P");
}

function createRepoPaths() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-repo-queue-")));
  roots.push(root);
  const realRepo = join(root, "real", "widgets");
  const otherRepo = join(root, "real", "other");
  const linksDir = join(root, "links");
  mkdirSync(realRepo, { recursive: true });
  mkdirSync(otherRepo, { recursive: true });
  mkdirSync(linksDir, { recursive: true });
  const aliasRepo = join(linksDir, "widgets-alias");
  symlinkSync(realRepo, aliasRepo);
  const wtFirst = join(root, "wt", "first");
  const wtSecond = join(root, "wt", "second");
  const scratchDir = join(root, "scratch", "issue-101");
  return { root, realRepo, aliasRepo, otherRepo, wtFirst, wtSecond, scratchDir };
}

function buildWorktreeDeps(execOnMachine: (params: RemoteExecParams) => Promise<HerdrExecResult>): WorktreeDeps {
  const unused = () => Promise.reject(new Error("no terminal call expected"));
  return {
    client: { execOnMachine, waitTerminal: unused },
    dispatch: { runTerminal: unused, removeTerminal: unused, killTerminal: unused },
  };
}

function resolveInRoot(root: string, target: string): HerdrExecResult {
  if (!target.startsWith(`${root}/`) && target !== root) return fakeHcExecResult({ code: 1, stderr: "outside root\n" });
  if (!existsSync(target)) return fakeHcExecResult({ code: 1, stderr: "No such file or directory\n" });
  return fakeHcExecResult({ stdout: `${realpathSync(target)}\n` });
}

const OFFLINE_LIVE_VIEW: LiveView = {
  terminals: [],
  machineCtx: { byCode: new Map(), byName: new Map() },
};

type QueuedCallerName =
  | "cleanupWorkGroupWorktree"
  | "removeDisbandedWorktree"
  | "dropGroupBranch"
  | "checkTreeBeforeClosing"
  | "reapMergedWorktree"
  | "dropScratchWorktrees";

function invokeSecondCaller(
  caller: QueuedCallerName,
  deps: WorktreeDeps,
  target: { readonly machine: string; readonly repoPath: string; readonly worktreePath: string; readonly scratchDir: string },
  onEnter: () => void,
): Promise<unknown> {
  const gitDeps = { client: deps.client };
  const common = { machine: target.machine, repoPath: target.repoPath, worktreePath: target.worktreePath, branch: "feat/101-alias" };
  switch (caller) {
    case "cleanupWorkGroupWorktree":
      return cleanupWorkGroupWorktree(deps, common);
    case "removeDisbandedWorktree":
      return removeDisbandedWorktree({ herdrClient: deps.client, logger: createNoopLogger() }, { ...common, groupId: "wg-101-abc123", force: false });
    case "dropGroupBranch":
      return dropGroupBranch(gitDeps, common);
    case "checkTreeBeforeClosing":
      return checkTreeBeforeClosing(gitDeps, common);
    case "reapMergedWorktree":
      return reapMergedWorktree(gitDeps, {
        ...common,
        machineCode: target.machine === LOCAL_MACHINE_CODE ? LOCAL_MACHINE_CODE : "m2",
        readLiveView: () => {
          onEnter();
          return Promise.resolve(OFFLINE_LIVE_VIEW);
        },
      });
    case "dropScratchWorktrees":
      return dropScratchWorktrees(gitDeps, {
        machine: target.machine, repoPath: target.repoPath, scratchDir: target.scratchDir, discardUnpushed: true,
      });
  }
}

describe("仓库队列按真实路径分队互斥", () => {
  it.each(["m1", "box2"] as const)("机器 %s 上同一仓库的真实路径与符号链接路径排进同一条队，前一个做完才放行后一个", async (machine) => {
    const { root, realRepo, aliasRepo, wtFirst, wtSecond } = createRepoPaths();
    const events: string[] = [];
    const gate = Promise.withResolvers<undefined>();
    const deps = buildWorktreeDeps(async (params) => {
      if (isRealpathProbe(params.argv)) return resolveInRoot(root, params.argv.at(-1) ?? "");
      const target = params.argv.at(-1) ?? "";
      if (params.argv[0] === "test" && target === wtFirst) {
        events.push("first:enter");
        await gate.promise;
        events.push("first:leave");
        return fakeHcExecResult({ code: 1 });
      }
      if (params.argv[0] === "test" && target === wtSecond) {
        events.push("second:enter");
        return fakeHcExecResult({ code: 1 });
      }
      return fakeHcExecResult();
    });

    const first = cleanupWorkGroupWorktree(deps, { machine, repoPath: realRepo, worktreePath: wtFirst });
    await settleQueue();
    const second = cleanupWorkGroupWorktree(deps, { machine, repoPath: `${aliasRepo}/`, worktreePath: wtSecond })
      .then((res) => { events.push("second:done"); return res; });
    try {
      await settleQueue();
      expect(events, "第一条还没结束时，经符号链接进来的第二条必须排队等待").toEqual(["first:enter"]);
    } finally {
      gate.resolve(undefined);
      await Promise.allSettled([first, second]);
    }
    expect(events).toEqual(["first:enter", "first:leave", "second:enter", "second:done"]);
  });

  it.each<QueuedCallerName>([
    "removeDisbandedWorktree",
    "dropGroupBranch",
    "checkTreeBeforeClosing",
    "reapMergedWorktree",
    "dropScratchWorktrees",
  ])("真实路径占队时，经符号链接调 %s 也排在同一条队后面", async (caller) => {
    const { root, realRepo, aliasRepo, wtFirst, wtSecond, scratchDir } = createRepoPaths();
    const events: string[] = [];
    const gate = Promise.withResolvers<undefined>();
    const deps = buildWorktreeDeps(async (params) => {
      if (isRealpathProbe(params.argv)) return resolveInRoot(root, params.argv.at(-1) ?? "");
      if (params.argv[0] === "test" && params.argv.at(-1) === wtFirst) {
        events.push("holder:enter");
        await gate.promise;
        events.push("holder:leave");
        return fakeHcExecResult({ code: 1 });
      }
      events.push(`${caller}:exec`);
      if (params.argv[0] === "test" || params.argv.includes("show-ref")) return fakeHcExecResult({ code: 1 });
      return fakeHcExecResult();
    });

    const holder = cleanupWorkGroupWorktree(deps, { machine: "m1", repoPath: realRepo, worktreePath: wtFirst });
    await settleQueue();
    const follower = invokeSecondCaller(
      caller,
      deps,
      { machine: "m1", repoPath: aliasRepo, worktreePath: wtSecond, scratchDir },
      () => { events.push(`${caller}:liveView`); },
    ).then(() => { events.push(`${caller}:done`); });
    try {
      await settleQueue();
      expect(events, `${caller} 经符号链接访问同一仓库时不应抢跑`).toEqual(["holder:enter"]);
    } finally {
      gate.resolve(undefined);
      await Promise.allSettled([holder, follower]);
    }
    expect(events.indexOf("holder:leave")).toBeLessThan(events.indexOf(`${caller}:done`));
  });

  it("不同真实路径的仓库或不同机器上的同名路径互不阻塞", async () => {
    const { root, realRepo, otherRepo, wtFirst, wtSecond } = createRepoPaths();
    const gate = Promise.withResolvers<undefined>();
    const finished: string[] = [];
    const deps = buildWorktreeDeps(async (params) => {
      if (isRealpathProbe(params.argv)) return resolveInRoot(root, params.argv.at(-1) ?? "");
      const machine = params.onLocalCore === true ? LOCAL_MACHINE_CODE : params.machineName;
      if (machine === "m1" && params.argv[0] === "test" && params.argv.at(-1) === wtFirst) {
        await gate.promise;
      }
      return fakeHcExecResult({ code: 1 });
    });

    const held = cleanupWorkGroupWorktree(deps, { machine: "m1", repoPath: realRepo, worktreePath: wtFirst });
    await settleQueue();
    const otherRepoTask = cleanupWorkGroupWorktree(deps, { machine: "m1", repoPath: otherRepo, worktreePath: wtSecond })
      .then(() => { finished.push("other-repo"); });
    const otherMachineTask = cleanupWorkGroupWorktree(deps, { machine: "box2", repoPath: realRepo, worktreePath: wtFirst })
      .then(() => { finished.push("other-machine"); });
    try {
      await Promise.all([otherRepoTask, otherMachineTask]);
      expect(finished.sort()).toEqual(["other-machine", "other-repo"]);
    } finally {
      gate.resolve(undefined);
      await Promise.allSettled([held]);
    }
  });
});
