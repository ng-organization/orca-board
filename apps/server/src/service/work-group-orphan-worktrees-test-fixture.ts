// #1227 单测夹具：内存里的一台机器，一个仓库、若干工作目录和普通目录，不起真 git。
import { WORK_GROUPS_INDEX_DOC_NAME, WorkGroupRosterDocSchema } from "@orca-board/contract";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createWorktreeReapGate, runGcSweep } from "./work-group-gc-sweep.ts";
import type { WorkGroupReapDeps } from "./work-group-reap.ts";
import { runInRepoQueue } from "./work-group-repo-queue.ts";

export const GROUP_ID = "wg-101-abc001";
const NOW_ISO = "2026-12-22T00:00:00.000Z";
export const GAP_SECONDS = 300;
const SHA = "a".repeat(40);
const IDLE_ROUNDS = 50;
let worldCount = 0;

export interface Tree { branch?: string; locked?: boolean; dirty?: boolean; head?: string; ignoredEnv?: string; nestedGit?: boolean }
/** `path` 是要看它删没删的那个目录。 */
export interface Case { readonly when: string; readonly change: (world: World, path: string) => unknown }
type RosterPatch = Readonly<Record<string, unknown>> & { readonly worktrees?: readonly unknown[] };

const nextLoop = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
const idle = async (): Promise<void> => { for (let i = 0; i < IDLE_ROUNDS; i += 1) await nextLoop(); };

/** 内存里的一台机器：一个仓库、若干工作目录和普通目录，默认分支叫 trunk。 */
export class World {
  readonly core = new FakeWorkGroupCore("/srv/elsewhere");
  readonly trees = new Map<string, Tree>();
  readonly links = new Map<string, string>();
  readonly dirs = new Set<string>();
  readonly calls: string[] = [];
  readonly root: string;
  readonly repoPath: string;
  readonly closedIssues = new Set<number>();
  /** 登记的这个路径，realpath 每次都被杀掉。 */
  killedRealpath: string | null = null;
  origin = "git@github.com:Acme/Widgets.git";
  /** 每条命令答完以后跑一次，用来模拟两步之间别人动了手。 */
  afterCall: ((call: string) => unknown) | null = null;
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
      execOnMachine: async (params) => {
        const res = this.exec(params);
        await this.afterCall?.(params.argv.join(" "));
        return res;
      },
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
    if (argv[0] === "gh") {
      const number = Number(argv[3]);
      return fakeHcExecResult({ stdout: JSON.stringify({ number, state: this.closedIssues.has(number) ? "CLOSED" : "OPEN" }) });
    }
    if (argv[0] === "find") return fakeHcExecResult({ stdout: `${argv[1] ?? ""}/.git\n${this.trees.get(argv[1] ?? "")?.nestedGit === true ? `${argv[1] ?? ""}/dist/clone/.git\n` : ""}` });
    return argv[0] === "git" ? this.git(argv, last) : fakeHcExecResult();
  }

  private realpath(path: string): HerdrExecResult {
    if (path === this.killedRealpath) return fakeHcExecResult({ code: 137 });
    const link = [...this.links].find(([from]) => path === from || path.startsWith(`${from}/`));
    return fakeHcExecResult({ stdout: `${link === undefined ? path : link[1] + path.slice(link[0].length)}\n` });
  }

  private git(argv: readonly string[], last: string): HerdrExecResult {
    if (argv.includes("merge-base")) return fakeHcExecResult({ code: last === "refs/remotes/origin/HEAD" ? 0 : 128 });
    if (argv.includes("status")) return fakeHcExecResult({ stdout: this.trees.get(argv[2] ?? "")?.dirty === true ? "?? new.md\n" : "" });
    if (argv.includes("ls-files")) return fakeHcExecResult({ stdout: this.trees.get(argv[2] ?? "")?.ignoredEnv ?? "" });
    if (argv.includes("get-url")) return fakeHcExecResult({ stdout: `${this.origin}\n` });
    if (argv.includes("remove")) this.trees.delete(last);
    if (!argv.includes("list")) return fakeHcExecResult();
    if (argv[2] !== this.repoPath) return fakeHcExecResult({ stdout: `worktree ${String(argv[2])}\nHEAD ${SHA}\n\n` });
    if (this.listFails) return fakeHcExecResult({ code: 128, stderr: "fatal: not a git repository\n" });
    const blocks = [...this.trees].map(([path, tree]) =>
      [`worktree ${path}`, `HEAD ${tree.head ?? SHA}`, tree.branch !== undefined ? `branch refs/heads/${tree.branch}` : "detached", ...(tree.locked === true ? ["locked busy"] : [])].join("\n"));
    return fakeHcExecResult({ stdout: `${[`worktree ${this.repoPath}\nHEAD ${SHA}\nbranch refs/heads/trunk`, ...blocks].join("\n\n")}\n\n` });
  }
}
