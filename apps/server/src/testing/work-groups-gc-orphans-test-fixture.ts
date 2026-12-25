// 巡检补收（已完结单的验收临时目录、没登记的孤儿工作目录）的验收夹具。
// 在 work-groups-gc-sweep-test-fixture.ts（真后台 + 假 herdr-core + 真 git 仓库）外面包一层，补上：
// - 可拨的时钟：「连续 gcSweepGapSeconds 以上」靠拨钟，不真等；定时巡检间隔拉到最长，巡检只由测试触发；
// - 单的状态：在机器上跑 `gh issue view|list`、`gh api repos/<slug>/issues/<号>`，或经后台的 GithubCliAdapter（readJson / readApi）问，
//   答案都来自同一张表，问哪条都行，但在机器上跑 gh 时必须写明仓库；查询次数记在 asks 里；
// - 仓库的 origin 地址：`git … remote get-url origin` 一律答 github.com 上的假仓库（真的 origin 是临时目录里的 remote.git）；
// - 命令中间件：给某条 machine.exec 命令注入失败、把它卡住、或在它前后插一次别人的写入；
// - 日志记录：每条带当时的时钟。
// machine.exec 的约定沿用原夹具：git / rm / test / realpath 等在测试根目录里真跑，sh -c 之类不真跑。
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { RunningServer, StartServerOptions } from "../index.ts";
import { PROJECT_ID, boot, call, findString, okJson } from "./work-groups-805-test-fixture.ts";
import { createGcSweepHarness, type GcSweepHarness } from "./work-groups-gc-sweep-test-fixture.ts";
import { startQueueGroup } from "./work-groups-queue-1098-test-fixture.ts";
import type { BranchSpec } from "./work-groups-reap-git-test-fixture.ts";
import { FIRST, SECOND, type ReapHarness } from "./work-groups-reap-test-fixture.ts";
import { createFakeClock } from "./work-groups-supervisor-core-test-fixture.ts";
import { isolatedGitEnv } from "./work-groups-supervisor-git-test-fixture.ts";

export const GAP_SECONDS = 300;
/** 等结果的上限：删之前要现查七条左右 git，机器忙时 1 秒不够。 */
export const SOON = { timeout: 3_000, interval: 20 } as const;
const SECONDS_PER_MINUTE = 60;
const PATROL_TOML = ["[limits]", "supervisor_interval_seconds = 600", `gc_sweep_gap_seconds = ${String(GAP_SECONDS)}`, ""].join("\n");
const REPO_SLUG = "acme/widgets";
const ORIGIN_URL = `https://github.com/${REPO_SLUG}.git`;

type NextExec = () => Promise<HerdrExecResult>;
type ExecMiddleware = (params: RemoteExecParams, next: NextExec) => Promise<HerdrExecResult>;
/** unreadable：gh 退出 1；garbled：gh 退出 0 但输出不是 JSON。 */
type IssueState = "OPEN" | "CLOSED" | "unreadable" | "garbled";

export interface LogRecord {
  readonly atMs: number;
  readonly event: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

type OrphanBootExtras = Omit<StartServerOptions, "configOptions" | "herdrClient" | "herdrDispatch">;

export interface OrphanHarness {
  readonly rh: ReapHarness;
  /** 问过的 GitHub 单状态，每次一条（命令行原文）。 */
  readonly asks: readonly string[];
  readonly logs: readonly LogRecord[];
  readonly issues: Map<number, IssueState>;
  use(middleware: ExecMiddleware): void;
  advanceSeconds(seconds: number): void;
  boot(extraOptions?: OrphanBootExtras): Promise<RunningServer>;
}

function flagValue(args: readonly string[], ...flags: readonly string[]): string | undefined {
  const at = args.findIndex((arg) => flags.includes(arg));
  return at === -1 ? undefined : args[at + 1];
}

interface GhReply { readonly stdout: string; readonly code: number }

function issueJson(number: number, state: "OPEN" | "CLOSED", rest: boolean): Readonly<Record<string, unknown>> {
  const closed = state === "CLOSED";
  const closedAt = closed ? "2026-12-21T08:00:00Z" : null;
  const reason = closed ? "COMPLETED" : "";
  return rest
    ? { number, title: `issue ${String(number)}`, state: state.toLowerCase(), state_reason: closed ? "completed" : null, closed_at: closedAt }
    : { number, title: `issue ${String(number)}`, state, stateReason: reason, closed, closedAt, url: `https://github.com/${REPO_SLUG}/issues/${String(number)}` };
}

function oneIssue(issues: ReadonlyMap<number, IssueState>, number: number, rest: boolean): GhReply {
  const state = issues.get(number) ?? "unreadable";
  if (state === "unreadable") return { stdout: "", code: 1 };
  if (state === "garbled") return { stdout: "<html>bad gateway</html>\n", code: 0 };
  return { stdout: `${JSON.stringify(issueJson(number, state, rest))}\n`, code: 0 };
}

function listIssues(issues: ReadonlyMap<number, IssueState>, wanted: string): GhReply {
  const rows = [...issues].flatMap(([number, state]) =>
    (state === "OPEN" || state === "CLOSED") && (wanted === "all" || state === wanted.toUpperCase()) ? [issueJson(number, state, false)] : []);
  return { stdout: `${JSON.stringify(rows)}\n`, code: 0 };
}

const lastNumber = (text: string): number => Number(/(\d+)$/u.exec(text)?.[1] ?? "0");

/** 不是问单状态的 gh 命令返回 null（交回原夹具答）。 */
function answerIssueQuery(issues: ReadonlyMap<number, IssueState>, args: readonly string[]): GhReply | null {
  if (args[0] === "issue" && args[1] === "list") return listIssues(issues, flagValue(args, "--state", "-s") ?? "open");
  const apiPath = args[0] === "api" ? args.find((arg) => /\/issues\/\d+$/u.test(arg)) : undefined;
  const target = args[0] === "issue" && args[1] === "view" ? args.slice(2).find((arg) => /(?:^|\/)\d+$/u.test(arg)) : apiPath;
  if (target === undefined) return null;
  const reply = oneIssue(issues, lastNumber(target), apiPath !== undefined);
  const jq = flagValue(args, "--jq", "-q");
  if (jq !== ".state" || reply.code !== 0) return reply;
  const state = issues.get(lastNumber(target)) ?? "";
  return { stdout: `${apiPath !== undefined ? state.toLowerCase() : state}\n`, code: 0 };
}

/** 问单必须写明是哪个仓库（从 origin 得出来的），只在仓库目录里跑不算。 */
const namesRepo = (params: RemoteExecParams): boolean => params.argv.some((arg) => arg.includes(REPO_SLUG));

const asksOriginUrl = ({ argv }: RemoteExecParams): boolean =>
  basename(argv[0] ?? "") === "git" && argv.slice(-3).join(" ") === "remote get-url origin";

function issueAwareGithub(base: ReapHarness["github"]["serverOptions"], issues: ReadonlyMap<number, IssueState>, asks: string[]): Pick<StartServerOptions, "createGithubCliAdapter"> {
  const create = base.createGithubCliAdapter;
  if (create === undefined) throw new Error("the reap fixture should provide a fake GithubCliAdapter");
  const read = (args: readonly string[]) => {
    const reply = answerIssueQuery(issues, args);
    if (reply === null) return null;
    asks.push(args.join(" "));
    if (reply.code !== 0 || reply.stdout.startsWith("<")) return { ok: false, reason: "failed" } as const;
    return { ok: true, data: parseJson(reply.stdout, z.unknown()) } as const;
  };
  return {
    createGithubCliAdapter: (options) => {
      const inner = create(options);
      return {
        readJson: (remote, args) => { const hit = read(args); return hit !== null ? Promise.resolve(hit) : inner.readJson(remote, args); },
        readApi: (remote, path) => { const hit = read(["api", path]); return hit !== null ? Promise.resolve(hit) : inner.readApi(remote, path); },
        dispose: () => { inner.dispose(); },
      };
    },
  };
}

function recordingLogger(logs: LogRecord[], nowMs: () => number): ServerLogger {
  const push = (event: string, fields: Readonly<Record<string, unknown>> = {}): void => { logs.push({ atMs: nowMs(), event, fields }); };
  return { operation: push, info: push, warn: push, error: push, debug: () => undefined, usage: () => undefined, registerRemoteMachines: () => undefined, getDroppedCount: () => 0 };
}

export async function createOrphanHarness(specs: readonly BranchSpec[]): Promise<OrphanHarness> {
  const gh: GcSweepHarness = await createGcSweepHarness(specs);
  const { rh } = gh;
  const clock = createFakeClock();
  const issues = new Map<number, IssueState>();
  const asks: string[] = [];
  const logs: LogRecord[] = [];
  const middlewares: ExecMiddleware[] = [];
  const answer = (params: RemoteExecParams): Promise<HerdrExecResult> => {
    if (asksOriginUrl(params)) return Promise.resolve(fakeHcExecResult({ stdout: `${ORIGIN_URL}\n` }));
    const reply = basename(params.argv[0] ?? "") === "gh" ? answerIssueQuery(issues, params.argv.slice(1)) : null;
    if (reply === null) return gh.ports.client.execOnMachine(params);
    asks.push(params.argv.join(" "));
    return Promise.resolve(fakeHcExecResult(namesRepo(params) ? reply : { code: 1, stderr: "the fixture only answers gh commands that name the repository\n" }));
  };
  const client: HerdrClientPort = {
    ...gh.ports.client,
    execOnMachine: (params) => middlewares.reduceRight<NextExec>((next, mw) => () => mw(params, next), () => answer(params))(),
  };
  return {
    rh, asks, logs, issues,
    use: (middleware) => { middlewares.push(middleware); },
    advanceSeconds: (seconds) => { clock.advanceMinutes(seconds / SECONDS_PER_MINUTE); },
    boot: async (extraOptions: OrphanBootExtras = {}) => {
      const extra = { ...rh.github.serverOptions, ...issueAwareGithub(rh.github.serverOptions, issues, asks), now: clock.now, logger: recordingLogger(logs, clock.nowMs), ...extraOptions };
      return (await boot(rh, PATROL_TOML, { client, dispatch: gh.ports.dispatch }, extra)).server;
    },
  };
}

/** 起后台并开一个 [101, 102] 的组。 */
export async function bootOrphanGroup(h: OrphanHarness, extraOptions?: OrphanBootExtras): Promise<{ readonly server: RunningServer; readonly groupId: string }> {
  const server = await h.boot(extraOptions);
  return { server, groupId: await startQueueGroup(server, [FIRST, SECOND]) };
}

/** 再开一个组，负责人终端是 `lead`。 */
export async function startOtherGroup(server: RunningServer, rh: ReapHarness, lead: string, issueNumber: number): Promise<string> {
  await rh.core.addTerminal(lead);
  const res = await call(server, "POST", "/work-groups", { projectId: PROJECT_ID, issueNumber, leadTerminalId: lead });
  const groupId = findString(okJson(res, "workGroups.start"), /^wg-\d+-[a-z0-9]{6}$/u);
  if (groupId === null) throw new Error(`workGroups.start returned no group id: ${res.text}`);
  return groupId;
}

/** 触发并等完一轮巡检。 */
export async function patrolOnce(server: RunningServer): Promise<void> {
  okJson(await call(server, "POST", "/work-groups/wait-all", { timeoutSeconds: 0.01 }), "workGroups.waitAll");
}

/** 从现在起连续巡检到刚好超过一个 gcSweepGapSeconds。 */
export async function patrolPastGap(h: OrphanHarness, server: RunningServer): Promise<void> {
  await patrolOnce(server);
  h.advanceSeconds(GAP_SECONDS / 2);
  await patrolOnce(server);
  h.advanceSeconds(GAP_SECONDS / 2 + 1);
  await patrolOnce(server);
}

export function patchRoster(rh: ReapHarness, groupId: string, patch: Readonly<Record<string, unknown>>): void {
  const name = `owg-${groupId}`;
  rh.core.writeDocDirect(name, { ...z.looseObject({}).parse(rh.core.readDoc(name).value), ...patch });
}

export function runGit(cwd: string, ...args: readonly string[]): string {
  return execFileSync("git", args, { cwd, env: isolatedGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** 在 `path` 建一个 detached HEAD 的工作目录，不登记进任何组文档。 */
export function addDetachedWorktree(repoPath: string, path: string, ref: string): string {
  mkdirSync(dirname(path), { recursive: true });
  runGit(repoPath, "worktree", "add", "-q", "--detach", path, ref);
  return path;
}

export const inWt = (rh: ReapHarness, name: string): string => join(rh.world.root, "wt", name);

export const isWorktreeChange = (params: RemoteExecParams): boolean =>
  basename(params.argv[0] ?? "") === "git" && params.argv.includes("worktree") && (params.argv.includes("remove") || params.argv.includes("prune"));

/** 会把 `path` 这个目录删掉的命令（git worktree remove 或 rm）。 */
export const isRemovalOf = (params: RemoteExecParams, path: string): boolean =>
  params.argv.includes(path) && (isWorktreeChange(params) || basename(params.argv[0] ?? "") === "rm");

/** 命令对着 `path` 跑（参数里有它，或 cwd 就是它）。 */
export const touches = (params: RemoteExecParams, path: string): boolean => params.cwd === path || params.argv.includes(path);

export const isWorktreeList = (params: RemoteExecParams): boolean => params.argv.includes("worktree") && params.argv.includes("list");
