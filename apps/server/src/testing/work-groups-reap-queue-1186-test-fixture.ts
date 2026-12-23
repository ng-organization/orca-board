// #1186 / #1188 验收夹具：纯内存的一台假机器群（主控机 m1、远端 box2 = m2），上面有几个假 git 仓库。
// - 组文档、终端列表、机器在线状态用 #805 的 FakeWorkGroupCore；machine.exec 由这里应答：
//   git worktree list / remove / prune、git branch -D、git rev-parse / status、gh pr list、test -e、realpath、rm -rf；
// - 每条命令记下是哪一处清理（caller）发的、第几步开始、第几步结束；会改仓库的三种（worktree remove / prune、branch -D）
//   开始与结束之间至少隔一个事件循环，两处一起动手就一定看得出重叠；
// - 正在删的工作目录又被删一次时，像真 git 那样报 contains modified or untracked files；
// - hold(caller)：把这一处的第一条 worktree remove 卡住，由测试决定何时放行、以什么结果放行。
// 四种清理都从现有的对外函数进去，不绑实现新加的模块名、函数名和参数。
import { WorkGroupRosterDocSchema } from "@orca-board/contract";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { cleanupDisbandedRosterAssets } from "../service/work-group-disband-cleanup.ts";
import { runGcSweep } from "../service/work-group-gc-sweep.ts";
import { reapMergedIssueResources, type WorkGroupReapDeps } from "../service/work-group-reap.ts";
import { buildMachineLookupFromViews, buildStrictMachineLookupFromViews } from "../service/work-group-terminal-address.ts";
import { cleanupWorkGroupWorktree, type CleanupWorkGroupWorktreeResult } from "../service/work-group-worktree.ts";
import { FakeWorkGroupCore } from "./work-groups-805-core-test-fixture.ts";

const ISSUE = 101;
const NOW_ISO = "2026-12-22T00:00:00.000Z";
const HEAD_SHA = "a".repeat(40);
const MACHINE_NAMES = { m1: "m1", m2: "box2" } as const;
const IDLE_ROUNDS = 5;

export type MachineCode = keyof typeof MACHINE_NAMES;

/** 一个已合入、干净的工作目录；`scratchDir` 有值时它建在这个验收临时目录里。 */
export interface FakeTree {
  readonly machineCode: MachineCode;
  readonly repoPath: string;
  readonly path: string;
  readonly branch: string;
  readonly scratchDir?: string;
}

export interface ExecCall {
  readonly caller: string;
  readonly machine: string;
  readonly argv: readonly string[];
  readonly startedAt: number;
  endedAt: number | null;
}

type HeldOutcome = "run" | "reject" | "time_out";

export interface Hold {
  /** 被卡的那条命令已经发出。 */
  readonly reached: Promise<void>;
  release(outcome?: HeldOutcome): void;
}

interface PendingHold {
  readonly caller: string;
  readonly markReached: () => void;
  readonly outcome: Promise<HeldOutcome>;
}

const trimSlash = (path: string): string => path.replace(/\/+$/u, "");
const inside = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`);
const nextLoop = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
const ok = (stdout = ""): HerdrExecResult => fakeHcExecResult({ stdout });
const failed = (code: number, stderr: string): HerdrExecResult => fakeHcExecResult({ code, stderr });

/** `git -C <dir> <rest...>` 去掉前三段后的部分；不是这种写法就是 null。 */
function gitArgs(argv: readonly string[]): readonly string[] | null {
  return argv[0] === "git" && argv[1] === "-C" ? argv.slice(3) : null;
}

const isWorktreeRemove = (argv: readonly string[]): boolean => {
  const args = gitArgs(argv);
  return args?.[0] === "worktree" && args[1] === "remove";
};

/** 会改仓库的命令：worktree remove / prune、branch -D。 */
export function isMutating(argv: readonly string[]): boolean {
  const args = gitArgs(argv);
  if (args === null) return false;
  return (args[0] === "worktree" && (args[1] === "remove" || args[1] === "prune")) || (args[0] === "branch" && args.includes("-D"));
}

let worldCount = 0;

export class CleanupWorld {
  readonly core = new FakeWorkGroupCore("/srv/home");
  readonly calls: ExecCall[] = [];
  /** true 时后台再问终端名单一律失败。 */
  listingFails = false;
  private readonly root: string;
  private readonly trees = new Map<string, FakeTree>();
  private readonly branches = new Set<string>();
  private readonly scratchDirs = new Set<string>();
  private readonly removing = new Set<string>();
  private readonly holds: PendingHold[] = [];
  private readonly releases: (() => void)[] = [];
  private groups = 0;
  private step = 0;

  constructor() {
    // 排队是整个进程共用的：每个用例用自己的仓库路径，互不牵连。
    worldCount += 1;
    this.root = `/srv/w${String(worldCount)}`;
  }

  tree(name: string, options: { readonly machineCode?: MachineCode; readonly repo?: string; readonly inScratch?: boolean } = {}): FakeTree {
    const machineCode = options.machineCode ?? "m1";
    const scratchDir = `${this.root}/scratch-${name}`;
    const tree: FakeTree = {
      machineCode, repoPath: `${this.root}/${options.repo ?? "repo"}`, branch: `feat/${name}`,
      ...(options.inScratch === true ? { path: `${scratchDir}/pretests`, scratchDir } : { path: `${this.root}/wt/${name}` }),
    };
    this.trees.set(this.key(MACHINE_NAMES[machineCode], tree.path), tree);
    this.branches.add(this.key(MACHINE_NAMES[machineCode], tree.branch));
    if (tree.scratchDir !== undefined) this.scratchDirs.add(this.key(MACHINE_NAMES[machineCode], tree.scratchDir));
    return tree;
  }

  /** 建一个只登记了 `tree` 的组：普通工作目录登记进 worktrees，验收临时目录登记进 scratchDirs。 */
  group(tree: FakeTree, repoPath: string = tree.repoPath): string {
    this.groups += 1;
    const groupId = `wg-${String(ISSUE)}-abc${String(this.groups).padStart(3, "0")}`;
    const record = { machineCode: tree.machineCode, repoPath, issueNumber: ISSUE };
    this.core.writeDocDirect(`owg-${groupId}`, {
      groupId, projectId: "repo:0123456789abcdef", issueNumber: ISSUE, issueQueue: [], completedIssues: [], leadTerminalId: "m1:t1",
      configVersion: "0".repeat(64), createdAt: NOW_ISO, members: [], pendingCleanupDirs: [], isolatedSessions: [],
      worktrees: tree.scratchDir === undefined ? [{ ...record, branch: tree.branch, worktreePath: tree.path }] : [],
      scratchDirs: tree.scratchDir !== undefined ? [{ ...record, path: tree.scratchDir }] : [],
    });
    return groupId;
  }

  /** 按单收（报 done / 合入终态走的那条）。 */
  reapIssue(caller: string, groupId: string): Promise<void> {
    return reapMergedIssueResources(this.reapDeps(caller), { groupId, completedIssue: ISSUE });
  }

  /** 巡检清扫：像巡检那样先拍好终端快照和严格机器视图再传进去。 */
  async sweep(caller: string, groupId: string): Promise<void> {
    const deps = this.reapDeps(caller);
    const listed = await this.core.client.listTerminals(true);
    const machineCtx = buildStrictMachineLookupFromViews({ boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso: NOW_ISO });
    await runGcSweep(deps, { rosters: [this.roster(groupId)], terminals: listed.terminals, machineCtx, worktrees: true });
  }

  /** 组解散时收验收临时目录。 */
  async disband(caller: string, groupId: string): Promise<void> {
    const deps = this.reapDeps(caller);
    const machines = await this.core.client.listMachines();
    const machineCtx = buildMachineLookupFromViews({ boardService: deps.boardService, store: deps.store, machines, nowIso: NOW_ISO });
    await cleanupDisbandedRosterAssets({ herdrClient: deps.herdrClient, logger: deps.logger }, this.roster(groupId), machineCtx);
  }

  /** 解散工作目录 / 起成员失败回滚走的那条。 */
  cleanup(caller: string, tree: FakeTree): Promise<CleanupWorkGroupWorktreeResult> {
    return cleanupWorkGroupWorktree(
      { client: this.client(caller), dispatch: this.core.dispatch },
      { machine: MACHINE_NAMES[tree.machineCode], repoPath: tree.repoPath, worktreePath: tree.path },
    );
  }

  /** 卡住 `caller` 的第一条 worktree remove。 */
  hold(caller: string): Hold {
    const reached = Promise.withResolvers<undefined>();
    const outcome = Promise.withResolvers<HeldOutcome>();
    this.holds.push({ caller, markReached: () => { reached.resolve(undefined); }, outcome: outcome.promise });
    this.releases.push(() => { outcome.resolve("run"); });
    return { reached: reached.promise, release: (value = "run") => { outcome.resolve(value); } };
  }

  /** 用例收尾：放行所有还卡着的命令，别把整个进程共用的队堵死。 */
  releaseAll(): void {
    for (const release of this.releases) release();
  }

  /** 等到所有能往下走的都走完：这里没有定时器，几轮事件循环后还没发出的命令就是在等别人。 */
  async idle(): Promise<void> {
    for (let i = 0; i < IDLE_ROUNDS; i += 1) await nextLoop();
  }

  gitCalls(caller: string): readonly string[] {
    return this.calls.filter((c) => c.caller === caller && c.argv[0] === "git").map((c) => c.argv.join(" "));
  }

  mutations(caller: string): readonly string[] {
    return this.calls.filter((c) => c.caller === caller && isMutating(c.argv)).map((c) => c.argv.join(" "));
  }

  /** 起止有重叠的改动类命令，两条一组。 */
  overlaps(): readonly string[] {
    const mutating = this.calls.filter((c) => isMutating(c.argv));
    return mutating.flatMap((a, i) => mutating.slice(i + 1).filter((b) => a.endedAt === null || b.startedAt < a.endedAt)
      .map((b) => `[${a.caller}] ${a.argv.join(" ")} <> [${b.caller}] ${b.argv.join(" ")}`));
  }

  /** 工作目录（或验收临时目录）、它在主仓库和组文档里的登记、本地分支各自还在不在。 */
  state(tree: FakeTree, groupId: string): { readonly directory: boolean; readonly branch: boolean; readonly record: boolean } {
    const machine = MACHINE_NAMES[tree.machineCode];
    const roster = this.roster(groupId);
    return {
      directory: this.exists(machine, tree.path), branch: this.branches.has(this.key(machine, tree.branch)),
      record: roster.worktrees.length + roster.scratchDirs.length > 0,
    };
  }

  private roster(groupId: string): ReturnType<typeof WorkGroupRosterDocSchema.parse> {
    return WorkGroupRosterDocSchema.parse(this.core.readDoc(`owg-${groupId}`).value);
  }

  private reapDeps(caller: string): WorkGroupReapDeps {
    return {
      herdrClient: this.client(caller), herdrDispatch: this.core.dispatch, logger: createNoopLogger(), nowIso: NOW_ISO,
      boardService: { listMachineStates: () => [] }, store: { ensureMachineCode: () => "m2" },
    };
  }

  private client(caller: string): HerdrClientPort {
    return {
      ...this.core.client,
      listTerminals: (all) => this.listingFails ? Promise.reject(new Error("terminal.list failed: connection lost")) : this.core.client.listTerminals(all),
      execOnMachine: (params) => this.exec(caller, params),
    };
  }

  private key(machine: string, name: string): string {
    return `${machine}\0${name}`;
  }

  private exists(machine: string, path: string): boolean {
    return this.trees.has(this.key(machine, path)) || this.scratchDirs.has(this.key(machine, path));
  }

  private tick(): number {
    this.step += 1;
    return this.step;
  }

  private async exec(caller: string, params: RemoteExecParams): Promise<HerdrExecResult> {
    const call: ExecCall = { caller, machine: params.machineName, argv: [...params.argv], startedAt: this.tick(), endedAt: null };
    this.calls.push(call);
    try {
      return isMutating(params.argv) ? await this.mutate(call) : this.read(call);
    } finally {
      call.endedAt = this.tick();
    }
  }

  private async mutate(call: ExecCall): Promise<HerdrExecResult> {
    const target = call.argv.at(-1) ?? "";
    const key = this.key(call.machine, target);
    if (!isWorktreeRemove(call.argv)) {
      await nextLoop();
      if (call.argv.includes("prune")) return ok();
      return this.branches.delete(key) ? ok() : failed(1, `error: branch '${target}' not found`);
    }
    if (this.removing.has(key)) return failed(128, `fatal: '${target}' contains modified or untracked files, use --force to delete it`);
    if (!this.trees.has(key)) return failed(128, `fatal: '${target}' is not a working tree`);
    this.removing.add(key);
    try {
      const outcome = await this.waitHeld(call.caller);
      if (outcome === "reject") throw new Error("machine.exec failed: connection lost");
      if (outcome === "time_out") return fakeHcExecResult({ code: null, timedOut: true });
      this.trees.delete(key);
      return ok();
    } finally {
      this.removing.delete(key);
    }
  }

  private async waitHeld(caller: string): Promise<HeldOutcome> {
    const at = this.holds.findIndex((h) => h.caller === caller);
    const [held] = at === -1 ? [] : this.holds.splice(at, 1);
    if (held === undefined) {
      await nextLoop();
      return "run";
    }
    held.markReached();
    return held.outcome;
  }

  private read(call: ExecCall): HerdrExecResult {
    const { argv, machine } = call;
    const last = trimSlash(argv.at(-1) ?? "");
    switch (argv[0]) {
      case "git": return this.readGit(call, last);
      case "gh": return ok(JSON.stringify([{ number: 701, state: "MERGED", headRefName: argv[argv.indexOf("--head") + 1], headRefOid: HEAD_SHA }]));
      case "test": return this.exists(machine, last) ? ok() : failed(1, "");
      case "realpath": return ok(`${last}\n`);
      case "rm": return this.removeDir(machine, last);
      case undefined:
      default: return ok();
    }
  }

  private readGit(call: ExecCall, last: string): HerdrExecResult {
    const args = gitArgs(call.argv) ?? [];
    // 目录现在的分支和提交：都停在登记的那条上，提交就是已合入 PR 的头提交。
    const here = this.trees.get(this.key(call.machine, trimSlash(call.argv[2] ?? "")));
    if (here !== undefined && args[0] === "symbolic-ref") return ok(`refs/heads/${here.branch}\n`);
    if (here !== undefined && args[0] === "rev-parse" && last === "HEAD") return ok(`${HEAD_SHA}\n`);
    if (args[0] === "rev-parse") {
      return this.branches.has(this.key(call.machine, last.replace(/^refs\/heads\//u, ""))) ? ok(`${HEAD_SHA}\n`) : failed(128, "fatal: Needed a single revision");
    }
    if (args[0] !== "worktree") return ok();
    const repoPath = trimSlash(call.argv[2] ?? "");
    const paths = [...this.trees].filter(([key, tree]) => tree.repoPath === repoPath && key.startsWith(`${call.machine}\0`)).map(([, tree]) => tree.path);
    return ok([repoPath, ...paths].map((path) => `worktree ${path}\nHEAD ${HEAD_SHA}\n`).join("\n"));
  }

  private removeDir(machine: string, dir: string): HerdrExecResult {
    this.scratchDirs.delete(this.key(machine, dir));
    for (const [key, tree] of this.trees) {
      if (key.startsWith(`${machine}\0`) && inside(tree.path, dir)) this.trees.delete(key);
    }
    return ok();
  }
}
