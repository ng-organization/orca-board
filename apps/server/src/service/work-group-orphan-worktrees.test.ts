// #1227：巡检删目录前的现判。前一个清理占着同一仓库的队，排队期间情况变了就不许删。
import { describe, expect, it } from "vitest";
import { GAP_SECONDS, GROUP_ID, World, type Case, type Tree } from "./work-group-orphan-worktrees-test-fixture.ts";

/** 一个已经看到过一次的孤儿；下一轮拨过间隔就该删。 */
async function seenOrphan(tree: Tree = {}): Promise<{ readonly world: World; readonly orphan: string }> {
  const world = new World();
  const orphan = world.wt("orphan");
  world.trees.set(orphan, tree);
  await world.sweep();
  return { world, orphan };
}

describe("孤儿工作目录：排队轮到时现判", () => {
  it("排队期间什么都没变：轮到就删，不带 --force", async () => {
    const { world, orphan } = await seenOrphan();
    await world.sweepWhileQueued(GAP_SECONDS, () => { expect(world.removals(), "没轮到不许动手").toEqual([]); });
    expect(world.removals()).toEqual([`git -C ${world.repoPath} worktree remove -- ${orphan}`]);
  });

  it.each<Case>([
    { when: "登记进了组文档", change: (world, orphan) => { world.patch({ worktrees: [world.record(orphan, "feat/late")] }); } },
    { when: "进了活终端", change: (world, orphan) => world.core.addTerminal("m1:t9", {}, `${orphan}/src`) },
    { when: "有了未提交改动", change: (world, orphan) => { world.trees.set(orphan, { dirty: true }); } },
    { when: "被锁上了", change: (world, orphan) => { world.trees.set(orphan, { locked: true }); } },
    { when: "终端名单取不到了", change: (world) => { world.terminalsFail = true; } },
    { when: "组文档读不出来了", change: (world) => { world.core.writeDocDirect(`owg-${GROUP_ID}`, { broken: true }); } },
    { when: "另一个组的组文档读不出来了", change: (world) => {
      world.core.writeDocDirect("owg-index", { groups: [GROUP_ID, "wg-102-abc002"] });
      world.core.writeDocDirect("owg-wg-102-abc002", { broken: true });
    } },
    { when: "放进了验收临时目录登记", change: (world, orphan) => { world.patch({ scratchDirs: [{ machineCode: "m1", path: orphan, issueNumber: 101 }] }); } },
  ])("排队期间$when：不删", async ({ change }) => {
    const { world, orphan } = await seenOrphan();
    await world.sweepWhileQueued(GAP_SECONDS, () => change(world, orphan));
    expect(world.calls.some((call) => call.includes("merge-base")) || world.trees.get(orphan)?.locked, "应已轮到并现查过").toBe(true);
    expect(world.removals()).toEqual([]);
    expect(world.trees.has(orphan)).toBe(true);
  });
});

const REBUILT_SHA = "b".repeat(40);

describe("孤儿工作目录：真删前最后再核一遍", () => {
  it("最后一遍不再解真实路径：查完改动以后，到删之前没有一条 realpath", async () => {
    const { world, orphan } = await seenOrphan();
    await world.core.addTerminal("m1:t9", {}, `${world.root}/somewhere`);
    await world.sweep(GAP_SECONDS);
    const removeAt = world.calls.indexOf(`git -C ${world.repoPath} worktree remove -- ${orphan}`);
    expect(removeAt).toBeGreaterThan(0);
    const statusAt = world.calls.findLastIndex((call) => call.includes(" status "));
    expect(world.calls.slice(statusAt, removeAt).filter((call) => call.startsWith("realpath "))).toEqual([]);
    expect(world.calls.slice(0, statusAt).some((call) => call.startsWith("realpath ")), "真实路径应在前面解好").toBe(true);
  });

  it.each<Case>([
    { when: "进了活终端", change: (world, orphan) => world.core.addTerminal("m1:t9", {}, orphan) },
    { when: "登记进了组文档", change: (world, orphan) => { world.patch({ worktrees: [world.record(orphan, "feat/late")] }); } },
    { when: "有了新提交", change: (world, orphan) => { world.trees.set(orphan, { head: REBUILT_SHA }); } },
    { when: "被锁上了", change: (world, orphan) => { world.trees.set(orphan, { locked: true }); } },
  ])("看完改动之后$when：不删", async ({ change }) => {
    const { world, orphan } = await seenOrphan();
    let changed = false;
    world.afterCall = async (call) => {
      if (changed || !call.startsWith(`git -C ${orphan} status`)) return;
      changed = true;
      await change(world, orphan);
    };
    await world.sweep(GAP_SECONDS);
    expect(changed, "应已走到看改动这一步").toBe(true);
    expect(world.removals()).toEqual([]);
  });
});

describe("孤儿工作目录：计时与范围", () => {
  it("有人在里面待过：人走以后要重新满一个间隔才收", async () => {
    const { world, orphan } = await seenOrphan();
    await world.core.addTerminal("m1:t9", {}, orphan);
    await world.sweep(GAP_SECONDS / 2);
    await world.core.finish("m1:t9");
    await world.sweep(GAP_SECONDS / 2);
    expect(world.trees.has(orphan), "人刚走，不许收").toBe(true);
    await world.sweep(GAP_SECONDS - 1);
    expect(world.trees.has(orphan)).toBe(true);
    await world.sweep(1);
    expect(world.trees.has(orphan)).toBe(false);
  });

  it.each<{ readonly what: string; readonly tree: Tree }>([
    { what: "HEAD", tree: { head: REBUILT_SHA } },
    { what: "分支", tree: { branch: "feat/rebuilt" } },
  ])("同一路径删了重建、$what 不一样了：从头计时", async ({ tree }) => {
    const { world, orphan } = await seenOrphan();
    world.trees.set(orphan, tree);
    await world.sweep(GAP_SECONDS);
    expect(world.trees.has(orphan), "新目录才第一次看到").toBe(true);
    await world.sweep(GAP_SECONDS);
    expect(world.trees.has(orphan)).toBe(false);
  });
});

describe("孤儿工作目录：不收的情形", () => {
  it.each<{ readonly what: string; readonly tree: Tree; readonly reason: string }>([
    { what: "被忽略的 .env", tree: { ignoredEnv: "config/.env.local\n" }, reason: "ignored_env_file" },
    { what: "嵌套的 git 目录", tree: { nestedGit: true }, reason: "nested_git" },
  ])("里面有$what：不收，记日志说明原因", async ({ tree, reason }) => {
    const { world, orphan } = await seenOrphan(tree);
    await world.sweep(GAP_SECONDS);
    expect(world.removals()).toEqual([]);
    expect(world.logs).toContainEqual({ event: "work_group_orphan_worktree_skipped", fields: { machine: "m1", repoPath: world.repoPath, worktreePath: orphan, reason } });
  });

  it("受管根目录以外的：歇一个间隔再查，中间不再解任何真实路径", async () => {
    const world = new World();
    world.trees.set(`${world.root}/elsewhere/left`, {});
    const realpaths = (): number => world.calls.filter((call) => call.startsWith("realpath ")).length;
    await world.sweep();
    const first = realpaths();
    expect(first).toBeGreaterThan(0);
    await world.sweep(GAP_SECONDS - 1);
    expect(realpaths()).toBe(first);
    await world.sweep(1);
    expect(realpaths()).toBeGreaterThan(first);
  });

  it("中间有一轮没查成，就重新计时", async () => {
    const { world, orphan } = await seenOrphan();
    world.listFails = true;
    await world.sweep(GAP_SECONDS / 2);
    world.listFails = false;
    await world.sweep(GAP_SECONDS / 2);
    expect(world.trees.has(orphan)).toBe(true);
    await world.sweep(GAP_SECONDS);
    expect(world.trees.has(orphan)).toBe(false);
  });
});

describe("孤儿工作目录：对不上登记就不删", () => {
  it.each<Case>([
    { when: "里面还放着另一个工作目录", change: (world, orphan) => { world.trees.set(`${orphan}/.worktrees/inner`, { branch: "feat/inner" }); } },
    { when: "登记的分支挪到了这个目录", change: (world) => { world.patch({ worktrees: [world.record(world.wt("moved-away"), "feat/moved")] }); } },
    { when: "有一条登记的路径不是绝对路径，对不上是哪个目录", change: (world) => { world.patch({ worktrees: [world.record("../wt/orphan", "feat/relative")] }); } },
    { when: "登记的路径这次没解出来（realpath 被杀），它可能就是这个目录", change: (world) => {
      world.killedRealpath = `${world.root}/alias`;
      world.patch({ worktrees: [world.record(world.killedRealpath, "feat/alias")] });
    } },
    { when: "登记的路径经过符号链接", change: (world) => {
      world.links.set(`${world.root}/link`, `${world.root}/wt`);
      world.patch({ worktrees: [world.record(`${world.root}/link/orphan`, "feat/via-link")] });
    } },
  ])("$when：不删", async ({ change }) => {
    const { world, orphan } = await seenOrphan({ branch: "feat/moved" });
    await change(world, orphan);
    await world.sweep(GAP_SECONDS);
    await world.sweep(GAP_SECONDS + 1);
    expect(world.trees.has(orphan)).toBe(true);
  });

  it("间隔填 0：过多久都不收孤儿，每轮记一条日志说明原因", async () => {
    const world = new World(0);
    const orphan = world.wt("orphan");
    world.trees.set(orphan, {});
    await world.sweep();
    await world.sweep(GAP_SECONDS);
    expect(world.trees.has(orphan)).toBe(true);
    expect(world.removals()).toEqual([]);
    const disabled = { event: "work_group_orphan_worktree_sweep_disabled", fields: { reason: "gc_sweep_gap_seconds_not_positive", gapSeconds: 0 } };
    expect(world.logs.filter((log) => log.event === disabled.event)).toEqual([disabled, disabled]);
  });

  it("只认受管根目录的直接下一级，更深的不删", async () => {
    const world = new World();
    const deep = world.wt("someone/else");
    world.trees.set(deep, {});
    await world.sweep();
    await world.sweep(GAP_SECONDS);
    expect(world.trees.has(deep)).toBe(true);
  });
});
