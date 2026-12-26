// #1227：巡检收已完结单的验收临时目录前的现判。
import { describe, expect, it } from "vitest";
import { GROUP_ID, World, type Case } from "./work-group-orphan-worktrees-test-fixture.ts";

/** 登记一个第 90 号单的验收临时目录，里面嵌着一个工作目录。 */
const seed = (world: World, completedIssues: readonly number[] = [90]): string => {
  const scratch = `${world.root}/scratch-90`;
  world.dirs.add(scratch);
  world.trees.set(`${scratch}/pretests`, {});
  world.patch({ completedIssues, scratchDirs: [{ machineCode: "m1", path: scratch, repoPath: world.repoPath, issueNumber: 90 }] });
  return scratch;
};

describe("验收临时目录：排队轮到时现判", () => {
  it("排队期间什么都没变：摘登记、删目录、移出组文档", async () => {
    const world = new World();
    const scratch = seed(world);
    await world.sweepWhileQueued(0, () => { expect(world.removals()).toEqual([]); });
    expect(world.dirs.has(scratch)).toBe(false);
    expect(world.trees.has(`${scratch}/pretests`)).toBe(false);
    expect(world.core.readDoc(`owg-${GROUP_ID}`).value).toMatchObject({ scratchDirs: [] });
  });

  it.each<Case>([
    { when: "这张单又排进了队", change: (world, scratch) => { world.patch({ issueQueue: [90], completedIssues: [90], scratchDirs: [{ machineCode: "m1", path: scratch, repoPath: world.repoPath, issueNumber: 90 }] }); } },
    { when: "登记撤掉了", change: (world) => { world.patch({ completedIssues: [90] }); } },
    { when: "另一个组的组文档读不出来了", change: (world) => {
      world.core.writeDocDirect("owg-index", { groups: [GROUP_ID, "wg-102-abc002"] });
      world.core.writeDocDirect("owg-wg-102-abc002", { broken: true });
    } },
    { when: "进了活终端", change: (world, scratch) => world.core.addTerminal("m1:t9", {}, scratch) },
    { when: "里面登记了一个工作目录", change: (world, scratch) => {
      world.patch({
        completedIssues: [90], scratchDirs: [{ machineCode: "m1", path: scratch, repoPath: world.repoPath, issueNumber: 90 }],
        worktrees: [world.record(`${scratch}/pretests`, "feat/inside")],
      });
    } },
  ])("排队期间$when：一条删除命令都不发", async ({ change }) => {
    const world = new World();
    const scratch = seed(world);
    await world.sweepWhileQueued(0, () => change(world, scratch));
    expect(world.removals()).toEqual([]);
    expect(world.dirs.has(scratch)).toBe(true);
  });
});

describe("验收临时目录：每次动手前再判", () => {
  it.each<Case>([
    { when: "进了活终端", change: (world, scratch) => world.core.addTerminal("m1:t9", {}, scratch) },
    { when: "登记撤掉了", change: (world) => { world.patch({ completedIssues: [90] }); } },
  ])("里面没有嵌套登记、排队期间$when：连 prune 也不发", async ({ change }) => {
    const world = new World();
    const scratch = seed(world);
    world.trees.delete(`${scratch}/pretests`);
    await world.sweepWhileQueued(0, () => change(world, scratch));
    expect(world.calls.filter((call) => call.includes("worktree prune"))).toEqual([]);
    expect(world.removals()).toEqual([]);
    expect(world.dirs.has(scratch)).toBe(true);
  });

  it.each<Case>([
    { when: "进了活终端", change: (world, scratch) => world.core.addTerminal("m1:t9", {}, scratch) },
    { when: "登记撤掉了", change: (world) => { world.patch({ completedIssues: [90] }); } },
  ])("列完要摘的登记、动手摘之前$when：一条删除命令都不发", async ({ change }) => {
    const world = new World();
    const scratch = seed(world);
    let changed = false;
    world.afterCall = async (call) => {
      if (changed || !call.endsWith("worktree list --porcelain")) return;
      changed = true;
      await change(world, scratch);
    };
    await world.sweep();
    expect(changed, "应已走到列登记这一步").toBe(true);
    expect(world.removals()).toEqual([]);
    expect(world.trees.has(`${scratch}/pretests`)).toBe(true);
  });

  it.each<Case>([
    { when: "进了活终端", change: (world, scratch) => world.core.addTerminal("m1:t9", {}, scratch) },
    { when: "登记撤掉了", change: (world) => { world.patch({ completedIssues: [90] }); } },
  ])("摘完嵌套登记、删目录之前$when：不删目录", async ({ change }) => {
    const world = new World();
    const scratch = seed(world);
    world.afterCall = async (call) => { if (call.includes("worktree remove --force")) await change(world, scratch); };
    await world.sweep();
    expect(world.trees.has(`${scratch}/pretests`), "应已走到摘登记这一步").toBe(false);
    expect(world.removals().filter((call) => call.startsWith("rm "))).toEqual([]);
  });
});

describe("验收临时目录：问 GitHub 单关没关", () => {
  it("GitHub 上已关闭：按 origin 明确指定仓库去问，收掉", async () => {
    const world = new World();
    const scratch = seed(world, []);
    world.closedIssues.add(90);
    await world.sweep();
    expect(world.calls.filter((call) => call.startsWith("gh "))).toEqual(["gh issue view 90 --json number,state --repo acme/widgets"]);
    expect(world.dirs.has(scratch)).toBe(false);
  });

  it.each(["/srv/mirror/widgets.git", "git@gitlab.example.com:acme/widgets.git", ""])("origin 是 %j，得不出 GitHub 仓库：不问也不删", async (origin) => {
    const world = new World();
    const scratch = seed(world, []);
    world.closedIssues.add(90);
    world.origin = origin;
    await world.sweep();
    expect(world.calls.filter((call) => call.startsWith("gh "))).toEqual([]);
    expect(world.dirs.has(scratch)).toBe(true);
  });
});
