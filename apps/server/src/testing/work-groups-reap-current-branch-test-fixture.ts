// 回收前核对目录「现在」状态的验收夹具：目录后来换了分支、游离、有没推的提交、查不出来。
// 在 work-groups-reap-test-fixture.ts（真后台 + 假 herdr-core + 真 git 仓库 + 假 GitHub）外面包一层，补上：
// - 三条回收路各一个触发：按单（负责人报 done）、定时巡检、解散整组；
// - 在工作目录里换分支、提交、合并，删远端分支（不用 git push）；
// - 命令故障：probes_* 只让「今天的回收就在用」的 git 命令照常跑，其余 git 命令一律失败或超时，
//   这样不管实现用哪条命令去问目录现在的分支、提交和推没推，都是查不出来；gh_fails 让机器上的 gh 失败；
// - 没收的原因看三处：后台日志（字段 worktreePath、reason）、本组收件箱里来源为 orca:reap 的条目、发给负责人终端的话；
// - 起在内存里的一条便宜路：只要真 git 仓库和工作组服务，不起后台，用来看解散带不带 force 时删了什么、留没留 warn。
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { WorkGroupDocGroupIdSchema, parseJson } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult } from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { ProjectResolverPort, RunningServer } from "../index.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createWorkGroupService } from "../service/work-group-service.ts";
import type { FakeWorkGroupCore } from "./work-groups-805-core-test-fixture.ts";
import { LEAD, PROJECT_ID, SETTLE, boot, call, createHarness, inboxEntries, okJson } from "./work-groups-805-test-fixture.ts";
import { GC_SWEEP_TOML, createGcSweepHarness, runLocalCommand, triggerPatrol } from "./work-groups-gc-sweep-test-fixture.ts";
import { startQueueGroup } from "./work-groups-queue-1098-test-fixture.ts";
import { createReapWorld, type BranchSpec, type ReapWorld } from "./work-groups-reap-git-test-fixture.ts";
import { createFakeGithub } from "./work-groups-reap-github-test-fixture.ts";
import { FIRST, SECOND, createReapHarness, leadDoneFirst, seedRoster, worktreeRecord, type ReapHarness } from "./work-groups-reap-test-fixture.ts";
import { isolatedGitEnv } from "./work-groups-supervisor-git-test-fixture.ts";

type LogFields = Readonly<Record<string, unknown>>;
type Fault = "none" | "probes_fail" | "probes_time_out" | "gh_fails";

/** 有真 git 仓库的场景：起了后台的和只在内存里的都算。 */
interface Trees {
  readonly rh: { readonly world: ReapWorld };
}

export interface Scene extends Trees {
  readonly rh: ReapHarness;
  readonly server: RunningServer;
  readonly groupId: string;
  readonly logs: readonly LogFields[];
  /** 停掉后台再起一个（全新的数据目录），返回新后台。 */
  restart(): Promise<RunningServer>;
}

interface TreeState {
  readonly directory: boolean;
  /** 目录现在的提交；目录没了就是 null。 */
  readonly head: string | null;
}

/** 今天的回收已经在用的 git 命令：读登记的分支、git cherry、看改动、删目录和分支。 */
const USED_TODAY = [
  /^rev-parse --verify refs\/heads\//u,
  /^cherry \S+ refs\/heads\//u,
  /^status --porcelain(?: --untracked-files=\w+)?$/u,
  /^worktree (?:remove|prune)\b/u,
  /^branch -D\b/u,
];

function faultAnswer(fault: Fault, argv: readonly string[]): HerdrExecResult | null {
  const bin = basename(argv[0] ?? "");
  if (fault === "gh_fails") return bin === "gh" ? fakeHcExecResult({ code: 1, stderr: "error connecting to api.github.com\n" }) : null;
  if (fault === "none" || bin !== "git") return null;
  const command = argv.slice(argv[1] === "-C" ? 3 : 1).join(" ");
  if (USED_TODAY.some((pattern) => pattern.test(command))) return null;
  return fault === "probes_time_out" ? fakeHcExecResult({ code: null, timedOut: true }) : fakeHcExecResult({ code: 128, stderr: "fatal: unable to read HEAD\n" });
}

function recordingLogger(logs: LogFields[]): ServerLogger {
  const push = (event: string, fields: LogFields = {}): void => { logs.push({ ...fields, event }); };
  return { ...createNoopLogger(), operation: push, info: push, warn: push };
}

/** 每轮巡检都重判一遍：判过「不能收」的不歇。 */
const REJUDGE_TOML = "[limits]\ngc_sweep_gap_seconds = 0\n";

/** 起后台并开一个 [101, 102] 的组；`sweeping` 时把巡检间隔调到 1 秒。 */
export async function openScene(specs: readonly BranchSpec[], options: { readonly sweeping?: boolean; readonly fault?: Fault } = {}): Promise<Scene> {
  const sweep = options.sweeping === true ? await createGcSweepHarness(specs) : null;
  const rh = sweep?.rh ?? await createReapHarness(specs);
  const base = sweep?.ports ?? rh.ports;
  const client: HerdrClientPort = {
    ...base.client,
    execOnMachine: (params) => {
      const broken = faultAnswer(options.fault ?? "none", params.argv);
      return broken !== null ? Promise.resolve(broken) : base.client.execOnMachine(params);
    },
  };
  const logs: LogFields[] = [];
  const extra = { ...rh.github.serverOptions, logger: recordingLogger(logs) };
  const start = async (): Promise<RunningServer> =>
    (await boot(rh, sweep !== null ? GC_SWEEP_TOML : REJUDGE_TOML, { client, dispatch: base.dispatch }, extra)).server;
  const server = await start();
  const restart = async (): Promise<RunningServer> => {
    await server.stop();
    rh.core.detach();
    return start();
  };
  return { rh, server, groupId: await startQueueGroup(server, [FIRST, SECOND]), logs, restart };
}

function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync("git", args, { cwd, env: isolatedGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** 在 `branch` 登记的那个工作目录里跑 git。 */
export function gitIn(scene: Trees, branch: string, ...args: readonly string[]): string {
  return git(scene.rh.world.worktreePath(branch), ...args);
}

/** 在 `branch` 登记的那个工作目录里写一个新文件并提交，不推；返回新提交。 */
export function commitIn(scene: Trees, branch: string): string {
  writeFileSync(join(scene.rh.world.worktreePath(branch), "NEXT.md"), "only in this worktree\n", "utf8");
  gitIn(scene, branch, "add", "-A");
  gitIn(scene, branch, "commit", "-q", "-m", "feat: work that was never pushed");
  return gitIn(scene, branch, "rev-parse", "HEAD");
}

/**
 * 在工作目录里补一个没推的合并提交，里面多一个文件；返回这个提交。
 * git cherry 不列合并提交，所以 rebase 合入的分支补上这一个之后，光看合入判断还是「已合入」。
 */
export function mergeLocally(scene: Trees, branch: string): string {
  writeFileSync(join(scene.rh.world.worktreePath(branch), "NEXT.md"), "only in this merge\n", "utf8");
  gitIn(scene, branch, "add", "-A");
  const merge = gitIn(scene, branch, "commit-tree", gitIn(scene, branch, "write-tree"), "-p", "HEAD", "-p", "HEAD~1", "-m", "merge: never pushed");
  gitIn(scene, branch, "reset", "-q", "--soft", merge);
  return merge;
}

/** 把工作目录现在的提交放到远端的另一条分支上（不用 git push），本地也 fetch 过。 */
export function publishElsewhere(scene: Scene, branch: string): void {
  const { world } = scene.rh;
  git(join(world.root, "remote.git"), "fetch", "-q", world.worktreePath(branch), "HEAD:refs/heads/feat/elsewhere");
  gitIn(scene, branch, "fetch", "-q", "origin");
}

/** 合入后远端把分支删了，本地也 fetch --prune 过。 */
export function dropRemoteBranch(scene: Scene, branch: string): void {
  const { root, repoPath } = scene.rh.world;
  git(join(root, "remote.git"), "update-ref", "-d", `refs/heads/${branch}`);
  git(repoPath, "fetch", "-q", "--prune", "origin");
}

function seedWorktrees(scene: Scene, branches: readonly string[]): void {
  seedRoster(scene.rh, scene.groupId, { worktrees: branches.map((branch) => worktreeRecord(scene.rh, branch, FIRST)) });
}

/** 登记 `branches`，再由负责人报 done 触发按单回收（最后一条分支须有已合入的 PR）。 */
export async function collectByIssue(scene: Scene, branches: readonly [string, ...string[]]): Promise<void> {
  seedWorktrees(scene, branches);
  okJson(await leadDoneFirst(scene.server, scene.rh, scene.groupId, branches.at(-1) ?? branches[0]), "lead done #101");
}

/** 登记 `branches`，再触发一轮定时巡检。 */
export async function collectBySweep(scene: Scene, branches: readonly string[]): Promise<void> {
  seedWorktrees(scene, branches);
  await triggerPatrol(scene.server);
}

/** 登记 `branches`，再解散整组（不带 force）。 */
export async function collectByDisband(scene: Scene, branches: readonly string[]): Promise<ApiResult> {
  seedWorktrees(scene, branches);
  return call(scene.server, "POST", `/work-groups/${scene.groupId}/disband`, {});
}

export function treeOf(scene: Trees, branch: string): TreeState {
  const directory = existsSync(scene.rh.world.worktreePath(branch));
  return { directory, head: directory ? gitIn(scene, branch, "rev-parse", "HEAD") : null };
}

/** 后台日志里写明的、`branch` 登记的那个工作目录没收的原因。 */
export function skipReasons(scene: Scene, branch: string): readonly string[] {
  const path = scene.rh.world.worktreePath(branch);
  return scene.logs.flatMap((fields) => {
    const reason = fields["reason"];
    return fields["worktreePath"] === path && typeof reason === "string" && reason.length > 0 ? [reason] : [];
  });
}

/** 等后台判完这个目录：要么写了没收的原因，要么已经删了。 */
export async function waitForVerdict(scene: Scene, branch: string): Promise<void> {
  await vi.waitFor(() => {
    expect(skipReasons(scene, branch).length > 0 || !treeOf(scene, branch).directory, `${branch}: the reaper should reach a verdict`).toBe(true);
  }, SETTLE);
}

interface ReapNotice {
  readonly kind: unknown;
  readonly summary: string;
}

/** 收件箱里来源为 orca:reap、提到 `branch` 登记的那个工作目录的条目。 */
export function reapNotices(scene: Scene, branch: string): readonly ReapNotice[] {
  const path = scene.rh.world.worktreePath(branch);
  return inboxEntries(scene.rh, scene.groupId).flatMap((entry) => {
    const summary = entry["summary"];
    return entry["from"] === "orca:reap" && typeof summary === "string" && summary.includes(path) ? [{ kind: entry["kind"], summary }] : [];
  });
}

/** 发给负责人终端、提到 `branch` 或它登记的工作目录的话。 */
export function leadWakes(scene: Scene, branch: string): readonly string[] {
  const path = scene.rh.world.worktreePath(branch);
  return scene.rh.core.sendsTo(LEAD).map((send) => send.text).filter((text) => text.includes(path) || text.includes(branch));
}

/** 等到收件箱里有这个目录的条目，也叫醒过负责人。 */
export async function waitForReapNotice(scene: Scene, branch: string): Promise<void> {
  await vi.waitFor(() => {
    expect(reapNotices(scene, branch).length, `${branch}: an orca:reap inbox entry should name the kept directory`).toBeGreaterThan(0);
    expect(leadWakes(scene, branch).length, `${branch}: the lead should be woken about the kept directory`).toBeGreaterThan(0);
  }, SETTLE);
}

/** 去掉路径、分支名和提交号后剩下的话：几种没收的情况说得一不一样，看这个。 */
export function plainWording(text: string, scene: Scene, names: readonly string[]): string {
  const paths = names.map((name) => scene.rh.world.worktreePath(name));
  return [...paths, ...names].reduce((rest, word) => rest.replaceAll(word, ""), text).replaceAll(/\b[0-9a-f]{7,40}\b/gu, "");
}

const DisbandBodySchema = z.looseObject({ worktrees: z.array(z.looseObject({ worktreePath: z.string(), status: z.string() })) });

interface DisbandAnswer {
  readonly status: string;
  /** 除路径以外的整条回答，分支名抹掉；用来比较几种没收的情况说得一不一样。 */
  readonly wording: string;
}

/** 解散的返回里对 `branch` 登记的那个工作目录怎么说。 */
export function disbandAnswer(scene: Scene, result: ApiResult, branch: string): DisbandAnswer {
  okJson(result, "workGroups.disband");
  const path = scene.rh.world.worktreePath(branch);
  const item = parseJson(result.text, DisbandBodySchema).worktrees.find((entry) => entry.worktreePath === path);
  if (item === undefined) throw new Error(`workGroups.disband said nothing about ${branch}: ${result.text.slice(0, 400)}`);
  return { status: item.status, wording: JSON.stringify({ ...item, worktreePath: "" }).replaceAll(path, "").replaceAll(branch, "") };
}

interface MemoryScene extends Trees {
  readonly core: FakeWorkGroupCore;
}

interface WarnRecord {
  readonly text: string;
  /** 记这条 warn 那一刻还在的目录（登记的工作目录和验收临时目录的路径）。 */
  readonly present: readonly string[];
}

interface MemoryDisband {
  readonly force: boolean;
  readonly branches?: readonly string[];
  readonly scratchDirs?: readonly string[];
}

const LOCAL_BINS = new Set(["git", "test", "realpath", "find", "ls"]);
const MEMORY_GROUP = WorkGroupDocGroupIdSchema.parse("wg-101-memory");

/** 只有假 herdr-core 和真 git 仓库，不起后台。 */
export async function openMemoryScene(specs: readonly BranchSpec[]): Promise<MemoryScene> {
  const { core, root } = await createHarness();
  return { core, rh: { world: createReapWorld(realpathSync(root), specs) } };
}

/** 登记这些工作目录和验收临时目录，直接叫工作组服务解散；返回这期间的全部 warn 和返回值原文。 */
export async function disbandInMemory(scene: MemoryScene, input: MemoryDisband): Promise<{ readonly warns: readonly WarnRecord[]; readonly answer: string }> {
  const { core, rh: { world } } = scene;
  const github = createFakeGithub(world.prs);
  const execOnMachine: HerdrClientPort["execOnMachine"] = (params) => {
    const bin = basename(params.argv[0] ?? "");
    if (bin === "gh") return Promise.resolve(fakeHcExecResult(github.answerGh(params.argv.slice(1))));
    const removesInside = bin === "rm" && params.argv.slice(1).every((arg) => arg.startsWith("-") || arg.startsWith(`${world.root}/`));
    return LOCAL_BINS.has(bin) || removesInside ? runLocalCommand(params.argv, params.cwd ?? world.root, params.timeoutSeconds) : Promise.resolve(fakeHcExecResult());
  };
  const record = { machineCode: "m1", repoPath: world.repoPath, issueNumber: FIRST };
  const worktrees = (input.branches ?? []).map((branch) => ({ ...record, branch, worktreePath: world.worktreePath(branch) }));
  const scratchDirs = (input.scratchDirs ?? []).map((path) => ({ ...record, path }));
  const paths = [...worktrees.map((item) => item.worktreePath), ...scratchDirs.map((item) => item.path)];
  core.writeDocDirect(`owg-${MEMORY_GROUP}`, {
    groupId: MEMORY_GROUP, projectId: PROJECT_ID, issueNumber: FIRST, leadTerminalId: LEAD, configVersion: "0".repeat(64), createdAt: "2026-12-23T00:00:00.000Z", members: [],
    worktrees, scratchDirs,
  });
  const warns: WarnRecord[] = [];
  const warn = (event: string, fields: LogFields = {}): void => {
    warns.push({ text: JSON.stringify({ ...fields, event }), present: paths.filter((path) => existsSync(path)) });
  };
  const common = { herdrClient: { ...core.client, execOnMachine }, store: createSqliteStore({ dbFile: ":memory:", backupsDir: "" }), logger: { ...createNoopLogger(), warn } };
  const projectResolver: ProjectResolverPort = {
    resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "other" }),
    lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined,
  };
  const eventBus = createBoardEventBus({ store: common.store, retentionMaxEvents: 10, retentionMaxHours: 1 });
  const boardService = createBoardService({ ...common, projectResolver, eventBus, activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000 });
  const service = createWorkGroupService({ ...common, boardService, herdrDispatch: core.dispatch, configVersion: "memory" });
  try {
    const result = await service.disbandWorkGroup({ kind: "owner" }, { groupId: MEMORY_GROUP, force: input.force });
    if (!result.ok) throw new Error(`disband failed: ${JSON.stringify(result)}`);
    return { warns, answer: JSON.stringify(result.output) };
  } finally {
    service.close();
    await boardService.stop();
    common.store.close();
  }
}
