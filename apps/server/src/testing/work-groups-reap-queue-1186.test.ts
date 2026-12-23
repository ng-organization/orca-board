// 验收测试：#1186、#1188——同一台机器、同一个仓库的工作目录清理排队做，轮到时再判一次能不能收。
// 纯内存，约定见 work-groups-reap-queue-1186-test-fixture.ts。每条都把第一处清理的 worktree remove 卡住，
// 趁它没做完时发起第二处，再看第二处发了什么命令：不靠时间差，也不靠重复跑。
import { afterEach, describe, expect, it } from "vitest";
import { CleanupWorld, type FakeTree, type MachineCode } from "./work-groups-reap-queue-1186-test-fixture.ts";

const worlds: CleanupWorld[] = [];
function newWorld(): CleanupWorld {
  const world = new CleanupWorld();
  worlds.push(world);
  return world;
}

afterEach(async () => {
  for (const world of worlds.splice(0)) {
    world.releaseAll();
    await world.idle();
  }
});

const GONE = { directory: false, branch: false, record: false };
const KEPT = { directory: true, branch: true, record: true };

describe("#1186 标准3：两处同时收同一个工作目录，后到的等前一个做完", () => {
  it.each([
    { label: "巡检先、按单收后", first: "sweep", second: "reapIssue", suffix: "" },
    { label: "按单收先、巡检后", first: "reapIssue", second: "sweep", suffix: "" },
    { label: "两处登记的仓库路径只差结尾斜杠", first: "sweep", second: "reapIssue", suffix: "/" },
  ] as const)("标准3：$label → 第一处没做完时第二处一条 git 命令都没发；放行后目录、分支、登记都没了", async ({ first, second, suffix }) => {
    const world = newWorld();
    const tree = world.tree("same");
    const groupId = world.group(tree);
    const otherId = suffix === "" ? groupId : world.group(tree, `${tree.repoPath}${suffix}`);
    const hold = world.hold("first");

    const firstRun = world[first]("first", groupId);
    await hold.reached;
    const all = Promise.allSettled([firstRun, world[second]("second", otherId)]);
    await world.idle();
    expect(world.gitCalls("second"), "第一处还没做完，第二处不该发 git 命令").toEqual([]);

    hold.release();
    expect((await all).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(world.overlaps(), "改动类命令不许重叠").toEqual([]);
    expect(world.state(tree, groupId)).toEqual(GONE);
  });
});

interface QueuedCase {
  readonly label: string;
  readonly run: "sweep" | "reapIssue";
  readonly inScratch: boolean;
}

const QUEUED_CASES: readonly QueuedCase[] = [
  { label: "按单收工作目录", run: "reapIssue", inScratch: false },
  { label: "巡检收工作目录", run: "sweep", inScratch: false },
  { label: "按单收验收临时目录", run: "reapIssue", inScratch: true },
];

/** 让 `item` 排在同仓库另一处清理后面；排队期间执行 `meanwhile`，再放行并等两处都结束。 */
async function runQueued(item: QueuedCase, machineCode: MachineCode, meanwhile: (world: CleanupWorld, tree: FakeTree) => Promise<void> | void) {
  const world = newWorld();
  const ahead = world.tree("ahead", { machineCode });
  const tree = world.tree("queued", { machineCode, inScratch: item.inScratch });
  const groupId = world.group(tree);
  const hold = world.hold("first");

  const firstRun = world.reapIssue("first", world.group(ahead));
  await hold.reached;
  const all = Promise.allSettled([firstRun, world[item.run]("second", groupId)]);
  await world.idle();
  await meanwhile(world, tree);
  hold.release();
  const [, second] = await all;
  return { state: world.state(tree, groupId), mutations: world.mutations("second"), second };
}

describe("#1186 标准4：排队期间有活终端进了目录，轮到后不删", () => {
  it.each(QUEUED_CASES)("标准4：$label → 目录、分支、登记都留着，没发过改动类命令", async (item) => {
    const result = await runQueued(item, "m1", (world, tree) => world.core.addTerminal("m1:t9", {}, `${tree.path}/src`));

    expect(result.state, "活终端在目录里，不能删").toEqual(KEPT);
    expect(result.mutations).toEqual([]);
    expect(result.second).toMatchObject({ status: "fulfilled" });
  });
});

describe("#1186 标准5：轮到后拿不到新的终端名单就跳过不删", () => {
  it.each(QUEUED_CASES)("标准5：$label，排队后取终端名单失败 → 目录、分支、登记都留着", async (item) => {
    const result = await runQueued(item, "m1", (world) => { world.listingFails = true; });

    expect(result.state, "名单取不到，不能删").toEqual(KEPT);
    expect(result.mutations).toEqual([]);
    expect(result.second).toMatchObject({ status: "fulfilled" });
  });

  it.each(QUEUED_CASES)("标准5：$label，排队后目标机器掉线 → 目录、分支、登记都留着", async (item) => {
    const result = await runQueued(item, "m2", (world) => world.core.setRemoteState("unreachable"));

    expect(result.state, "机器已不在线，不能删").toEqual(KEPT);
    expect(result.mutations).toEqual([]);
    expect(result.second).toMatchObject({ status: "fulfilled" });
  });
});

const ENTRIES = ["reapMergedWorktree", "cleanupWorkGroupWorktree", "dropScratchWorktrees", "dropScratchWorktrees（解散）"] as const;
type Entry = (typeof ENTRIES)[number];

/** 在同一个仓库里建一个该收的目录，并从 `entry` 这个入口去收它。 */
function startEntry(world: CleanupWorld, entry: Entry, caller: string): { readonly tree: FakeTree; readonly done: Promise<unknown> } {
  const tree = world.tree(caller, { inScratch: entry.startsWith("dropScratchWorktrees") });
  switch (entry) {
    case "cleanupWorkGroupWorktree": return { tree, done: world.cleanup(caller, tree) };
    case "dropScratchWorktrees（解散）": return { tree, done: world.disband(caller, world.group(tree)) };
    case "reapMergedWorktree":
    case "dropScratchWorktrees": return { tree, done: world.reapIssue(caller, world.group(tree)) };
  }
}

const PAIRS = ENTRIES.flatMap((first) => ENTRIES.map((second) => ({ first, second })));

describe("#1186 标准6：所有删除入口共用一条队", () => {
  it.each(PAIRS)("标准6：$first 没做完时，同仓库的 $second 不动手；放行后两处都收掉", async ({ first, second }) => {
    const world = newWorld();
    const hold = world.hold("first");
    const a = startEntry(world, first, "first");
    await hold.reached;
    const b = startEntry(world, second, "second");
    const all = Promise.allSettled([a.done, b.done]);
    await world.idle();
    expect(world.mutations("second"), "第一处还没做完，第二处不该动手").toEqual([]);

    hold.release();
    expect((await all).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(world.overlaps(), "改动类命令不许重叠").toEqual([]);
    expect(world.mutations("first").join("\n")).toContain(a.tree.path);
    expect(world.mutations("second").join("\n")).toContain(b.tree.path);
  });

  it("标准6：按单收正在删同一个工作目录时，后到的 cleanupWorkGroupWorktree 等它做完，看到目录没了，返回 already_absent", async () => {
    const world = newWorld();
    const tree = world.tree("same");
    const hold = world.hold("first");
    const firstRun = world.reapIssue("first", world.group(tree));
    await hold.reached;
    const all = Promise.allSettled([firstRun, world.cleanup("second", tree)]);
    await world.idle();
    hold.release();

    expect((await all)[1]).toEqual({ status: "fulfilled", value: { status: "already_absent", worktreePath: tree.path } });
    expect(world.mutations("second")).toEqual([]);
  });
});

describe("#1186 标准7：只排同机器同仓库；前一个失败也放行后一个", () => {
  it.each([
    { label: "同机器的另一个仓库", other: { machineCode: "m1", repo: "other-repo" } },
    { label: "另一台机器上同路径的仓库", other: { machineCode: "m2", repo: "repo" } },
  ] as const)("标准7：$label 不用等，照常收完；同机器同仓库的那处还在等", async ({ other }) => {
    const world = newWorld();
    const hold = world.hold("first");
    const first = startEntry(world, "reapMergedWorktree", "first");
    await hold.reached;
    const otherTree = world.tree("elsewhere", other);
    const otherId = world.group(otherTree);
    const waiting = startEntry(world, "reapMergedWorktree", "waiting");
    const all = Promise.allSettled([first.done, waiting.done]);

    await world.reapIssue("elsewhere", otherId);
    expect(world.state(otherTree, otherId), "不同仓库或机器不该被卡住").toEqual(GONE);
    await world.idle();
    expect(world.gitCalls("waiting"), "同机器同仓库的要等").toEqual([]);

    hold.release();
    await all;
    expect(world.mutations("waiting").join("\n")).toContain(waiting.tree.path);
  });

  it.each([
    { entry: "cleanupWorkGroupWorktree", outcome: "reject", status: "rejected", label: "抛错" },
    { entry: "cleanupWorkGroupWorktree", outcome: "time_out", status: "rejected", label: "超时" },
    { entry: "reapMergedWorktree", outcome: "reject", status: "fulfilled", label: "抛错" },
    { entry: "reapMergedWorktree", outcome: "time_out", status: "fulfilled", label: "超时" },
  ] as const)("标准7：前一个 $entry 的 worktree remove $label → 排在后面的两处依次照常收完，彼此不重叠", async ({ entry, outcome, status }) => {
    const world = newWorld();
    const hold = world.hold("first");
    const first = startEntry(world, entry, "first");
    await hold.reached;
    const second = startEntry(world, "reapMergedWorktree", "second");
    const third = startEntry(world, "cleanupWorkGroupWorktree", "third");
    const all = Promise.allSettled([first.done, second.done, third.done]);
    await world.idle();
    expect([...world.gitCalls("second"), ...world.gitCalls("third")], "前一个还没结束，后面的都要等").toEqual([]);

    hold.release(outcome);
    expect((await all).map((r) => r.status), "前一个的返回 / 抛错方式不变，后两个照常").toEqual([status, "fulfilled", "fulfilled"]);
    expect(world.overlaps(), "改动类命令不许重叠").toEqual([]);
    expect(world.mutations("second").join("\n")).toContain(second.tree.path);
    expect(world.mutations("third").join("\n")).toContain(third.tree.path);
  });
});
