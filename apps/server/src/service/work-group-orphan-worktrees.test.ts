// #1227：巡检删目录前的现判。前一个清理占着同一仓库的队，排队期间情况变了就不许删。
import { WORK_GROUPS_INDEX_DOC_NAME, WorkGroupRosterDocSchema } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createWorktreeReapGate, runGcSweep } from "./work-group-gc-sweep.ts";
import type { WorkGroupReapDeps } from "./work-group-reap.ts";
import { runInRepoQueue } from "./work-group-repo-queue.ts";

const GROUP_ID = "wg-101-abc001";
const NOW_ISO = "2026-12-22T00:00:00.000Z";
const GAP_SECONDS = 300;
const SHA = "a".repeat(40);
const IDLE_ROUNDS = 50;
let worldCount = 0;

interface Tree { branch?: string; locked?: boolean; dirty?: boolean; merged?: boolean }
/** `path` 是要看它删没删的那个目录。 */
interface Case { readonly when: string; readonly change: (world: World, path: string) => unknown }
type RosterPatch = Readonly<Record<string, unknown>> & { readonly worktrees?: readonly unknown[] };

const nextLoop = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
const idle = async (): Promise<void> => { for (let i = 0; i < IDLE_ROUNDS; i += 1) await nextLoop(); };

/** 内存里的一台机器：一个仓库、若干工作目录和普通目录，默认分支叫 trunk。 */
class World {
  readonly core = new FakeWorkGroupCore("/srv/elsewhere");
  readonly trees = new Map<string, Tree>();
  readonly links = new Map<string, string>();
  readonly dirs = new Set<string>();
  readonly calls: string[] = [];
  readonly root: string;
  readonly repoPath: string;
  listFails = false;
  terminalsFail = false;
  private nowMs = 1_000_000;
  readonly logs: { readonly event: string; readonly fields: unknown }[] = [];
  private readonly gate: ReturnType<typeof createWorktreeReapGate>;

  constructor(gapSeconds = GAP_SECONDS) {
    this.gate = createWorktreeReapGate({ gapSeconds, nowMs: () => this.nowMs });
    worldCount += 1;
    this.root = `/srv/orphans${String(worldCount)}`;
    this.repoPath = `${this.root}/repo`;
    this.core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [GROUP_ID] });
    this.patch({});
  }

  wt(name: string): string { return `${this.root}/wt/${name}`; }

  /**
   * 让 wt/ 成为受管根目录、让这个仓库进巡检名单；两条都不会在这个仓库的队里排按单回收，
   * 这样 sweepWhileQueued 卡住的就是要测的那条删除本身。
   */
  private anchors(): readonly RosterPatch[] {
    return [
      { ...this.record(this.wt("anchor"), "feat/anchor"), repoPath: `${this.root}/other-repo` },
      { machineCode: "m1", branch: "feat/no-path", repoPath: this.repoPath, issueNumber: 101 },
    ];
  }

  record(worktreePath: string, branch: string): RosterPatch {
    return { machineCode: "m1", branch, repoPath: this.repoPath, worktreePath, issueNumber: 101 };
  }

  patch(patch: RosterPatch): void {
    const base = {
      groupId: GROUP_ID, projectId: "repo:0123456789abcdef", issueNumber: 101, issueQueue: [], completedIssues: [], leadTerminalId: "m1:t1",
      configVersion: "0".repeat(64), createdAt: NOW_ISO, members: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
    };
    const { worktrees = [], ...rest } = patch;
    this.core.writeDocDirect(`owg-${GROUP_ID}`, { ...base, ...rest, worktrees: [...this.anchors(), ...worktrees] });
  }

  async sweep(advanceSeconds = 0): Promise<void> {
    this.nowMs += advanceSeconds * 1_000;
    const client: HerdrClientPort = {
      ...this.core.client,
      listTerminals: (all) => (this.terminalsFail ? Promise.reject(new Error("connection lost")) : this.core.client.listTerminals(all)),
      execOnMachine: (params) => Promise.resolve(this.exec(params)),
    };
    const deps: WorkGroupReapDeps = {
      herdrClient: client, herdrDispatch: this.core.dispatch, logger: { ...createNoopLogger(), info: (event, fields) => { this.logs.push({ event, fields }); } }, nowIso: NOW_ISO,
      boardService: { listMachineStates: () => [] }, store: { ensureMachineCode: () => "m2" },
    };
    const roster = WorkGroupRosterDocSchema.parse(this.core.readDoc(`owg-${GROUP_ID}`).value);
    const { terminals } = await client.listTerminals(true);
    await runGcSweep(deps, { rosters: [roster], terminals, machineCtx: { byCode: new Map(), byName: new Map() }, worktrees: true, gate: this.gate });
  }

  /** 占住这个仓库的队，触发一轮巡检；等它排上队以后跑 `change`，再放行。 */
  async sweepWhileQueued(advanceSeconds: number, change: () => unknown): Promise<void> {
    const held = Promise.withResolvers<undefined>();
    const holder = runInRepoQueue({ machine: "m1", repoPath: this.repoPath }, () => held.promise);
    const sweep = this.sweep(advanceSeconds);
    try {
      await idle();
      await change();
    } finally {
      held.resolve(undefined);
      await Promise.all([holder, sweep]);
    }
  }

  removals(): readonly string[] { return this.calls.filter((call) => / worktree remove |^rm /u.test(call)); }

  private exec(params: RemoteExecParams): HerdrExecResult {
    const { argv } = params;
    const last = argv.at(-1) ?? "";
    this.calls.push(argv.join(" "));
    if (argv[0] === "realpath") return this.realpath(last);
    if (argv[0] === "test") return fakeHcExecResult({ code: this.trees.has(last) ? 0 : 1 });
    if (argv[0] === "rm") this.dirs.delete(last);
    if (argv[0] === "gh") return fakeHcExecResult({ code: 1, stderr: "offline" });
    return argv[0] === "git" ? this.git(argv, last) : fakeHcExecResult();
  }

  private realpath(path: string): HerdrExecResult {
    const link = [...this.links].find(([from]) => path === from || path.startsWith(`${from}/`));
    return fakeHcExecResult({ stdout: `${link === undefined ? path : link[1] + path.slice(link[0].length)}\n` });
  }

  private git(argv: readonly string[], last: string): HerdrExecResult {
    if (argv.includes("symbolic-ref")) return fakeHcExecResult({ stdout: "refs/remotes/origin/trunk\n" });
    if (argv.includes("merge-base")) return fakeHcExecResult({ code: last === "refs/remotes/origin/trunk" ? 0 : 1 });
    if (argv.includes("status")) return fakeHcExecResult({ stdout: this.trees.get(argv[2] ?? "")?.dirty === true ? "?? new.md\n" : "" });
    if (argv.includes("remove")) this.trees.delete(last);
    if (!argv.includes("list")) return fakeHcExecResult();
    if (argv[2] !== this.repoPath) return fakeHcExecResult({ stdout: `worktree ${String(argv[2])}\nHEAD ${SHA}\n\n` });
    if (this.listFails) return fakeHcExecResult({ code: 128, stderr: "fatal: not a git repository\n" });
    const blocks = [...this.trees].map(([path, tree]) =>
      [`worktree ${path}`, `HEAD ${SHA}`, tree.branch !== undefined ? `branch refs/heads/${tree.branch}` : "detached", ...(tree.locked === true ? ["locked busy"] : [])].join("\n"));
    return fakeHcExecResult({ stdout: `${[`worktree ${this.repoPath}\nHEAD ${SHA}\nbranch refs/heads/trunk`, ...blocks].join("\n\n")}\n\n` });
  }
}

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
    { when: "放进了验收临时目录登记", change: (world, orphan) => { world.patch({ scratchDirs: [{ machineCode: "m1", path: orphan, issueNumber: 101 }] }); } },
  ])("排队期间$when：不删", async ({ change }) => {
    const { world, orphan } = await seenOrphan();
    await world.sweepWhileQueued(GAP_SECONDS, () => change(world, orphan));
    expect(world.calls.some((call) => call.includes("merge-base")) || world.trees.get(orphan)?.locked, "应已轮到并现查过").toBe(true);
    expect(world.removals()).toEqual([]);
    expect(world.trees.has(orphan)).toBe(true);
  });
});

describe("孤儿工作目录：计时与范围", () => {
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

  it.each<Case>([
    { when: "里面还放着另一个工作目录", change: (world, orphan) => { world.trees.set(`${orphan}/.worktrees/inner`, { branch: "feat/inner" }); } },
    { when: "登记的分支挪到了这个目录", change: (world) => { world.patch({ worktrees: [world.record(world.wt("moved-away"), "feat/moved")] }); } },
    { when: "有一条登记的路径不是绝对路径，对不上是哪个目录", change: (world) => { world.patch({ worktrees: [world.record("../wt/orphan", "feat/relative")] }); } },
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

describe("验收临时目录：排队轮到时现判", () => {
  const seed = (world: World): string => {
    const scratch = `${world.root}/scratch-90`;
    world.dirs.add(scratch);
    world.trees.set(`${scratch}/pretests`, {});
    world.patch({ completedIssues: [90], scratchDirs: [{ machineCode: "m1", path: scratch, repoPath: world.repoPath, issueNumber: 90 }] });
    return scratch;
  };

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
