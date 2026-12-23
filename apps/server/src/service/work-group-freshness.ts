// 开工前的检查：某个提交落后远端默认分支几个。只读远端、只更新 refs/remotes，不动工作目录和本地分支。
import { posix } from "node:path";
import { HOME_ENV } from "@orca-board/host-runtime";
import { ORIGIN_REMOTE_NAME, type RoleEntry, type SpawnWorkGroupWorktreeInput, type StartSideTaskInput, type WorkflowNode } from "@orca-board/contract";
import { failureCode } from "../adapters/failure-code.ts";
import type { HerdrClientPort, HerdrExecResult } from "../adapters/herdr-types.ts";
import type { WorkGroupServiceError } from "./work-group-access.ts";
import {
  FETCH_TIMEOUT_SECONDS,
  SHORT_GIT_TIMEOUT_SECONDS,
  buildExecParams,
  formatExecFailure,
  shownPath,
} from "./work-group-worktree-helpers.ts";

const ACCEPTANCE_TESTS_OUTPUT = "acceptance_tests";
const PROTOTYPER_ROLE_ID = "prototyper";
const HEADS_PREFIX = "refs/heads/";
const REMOTES_PREFIX = `refs/remotes/${ORIGIN_REMOTE_NAME}/`;

/** 工作组里起的角色要不要查：worker 类一律查；verifier 类默认查，只有明确在做不产出验收测试的那一步（判单）才不查。 */
export function spawnNeedsFreshWorktree(
  role: Pick<RoleEntry, "toolPolicy">,
  workflowNode: Pick<WorkflowNode, "outputs"> | undefined,
): boolean {
  if (role.toolPolicy === "worker") return true;
  if (role.toolPolicy !== "verifier") return false;
  return workflowNode === undefined || workflowNode.outputs.includes(ACCEPTANCE_TESTS_OUTPUT);
}

/** 旁活要不要查：只有带了 cwd 的 prototyper 查；不带 cwd 的用自己的隔离目录。 */
export function sideNeedsFreshWorktree(input: Pick<StartSideTaskInput, "role" | "cwd">): boolean {
  return input.role === PROTOTYPER_ROLE_ID && input.cwd !== undefined;
}

type WorktreePlace = Pick<SpawnWorkGroupWorktreeInput, "repoPath" | "worktreePath" | "branch">;

export type FreshnessTarget =
  /** 现成目录的 HEAD；不带 dir 时是 machine.exec 不带 cwd 会落到的目录。 */
  | { readonly kind: "existing_dir"; readonly dir?: string }
  | ({ readonly kind: "new_branch"; readonly baseRef: string } & WorktreePlace)
  | ({ readonly kind: "resume_branch" } & WorktreePlace);

export type FreshnessResult =
  | { readonly state: "fresh" }
  | { readonly state: "behind"; readonly behind: number; readonly message: string }
  | { readonly state: "unverified"; readonly message: string };

export interface FreshnessDeps {
  readonly client: Pick<HerdrClientPort, "execOnMachine">;
}

type Step<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly detail: string };

interface Comparison {
  readonly machine: string;
  /** 跑 git 的目录：现成目录的顶层，或仓库底子。 */
  readonly gitDir: string;
  readonly defaultBranch: string;
  readonly commit: string;
  readonly ahead: number;
  readonly behind: number;
}

/** 查不到时的说明。整段压成一行：路径里可能带换行，不能让哪行看着像要人去跑的命令。 */
export function formatUnverifiedMessage(subject: string, detail: string): string {
  return `Refusing to start: could not verify that ${subject} is on the latest default branch of "${ORIGIN_REMOTE_NAME}": ${detail}`.replace(/\s+/gu, " ").trim();
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** 看着像某个账号主目录的前缀：路径里带着登录用户名。 */
const HOME_LIKE = /^(?:(?:\/[^/]+)*?\/(?:home|Users)\/[^/]+|\/root)(?=\/|$)/u;

/** 在那台机器的主目录下时，主目录之后的部分（主目录本身是空串）；不在是 null。 */
function belowHome(path: string, homes: readonly string[]): string | null {
  const home = homes.find((dir) => path === dir || path.startsWith(`${dir}/`));
  return home === undefined ? null : path.slice(home.length);
}

/** 命令里的路径：真的在那台机器的主目录下才写成 `"$HOME"`，不露登录用户名又照样能展开；不在就原样写。 */
function shellPath(path: string, homes: readonly string[]): string {
  const rest = belowHome(path, homes);
  if (rest === null) return shellQuote(path);
  return rest === "" ? '"$HOME"' : `"$HOME"/${shellQuote(rest.slice(1))}`;
}

/** 这个路径写进命令会不会带出登录用户名：不在问到的主目录下，看着却像主目录。 */
function namesAccount(path: string, homes: readonly string[]): boolean {
  return belowHome(path, homes) === null && HOME_LIKE.test(path);
}

/** 说明里的路径：主目录一律写成 ~。 */
function hideHome(path: string, homes: readonly string[]): string {
  const rest = belowHome(path, homes);
  return rest === null ? path.replace(HOME_LIKE, "~") : `~${rest}`;
}

/** 读 `git ls-remote --symref origin HEAD`；远端没说 HEAD 指向哪个分支时返回 null。 */
function parseDefaultBranch(stdout: string): string | null {
  for (const line of stdout.split("\n")) {
    const [target = "", name] = line.split("\t");
    const prefix = `ref: ${HEADS_PREFIX}`;
    if (name === "HEAD" && target.startsWith(prefix) && target.length > prefix.length) return target.slice(prefix.length);
  }
  return null;
}

/** 读 `git rev-list --left-right --count <提交>...<默认分支>`。 */
function parseCounts(stdout: string): { readonly ahead: number; readonly behind: number } | null {
  const match = /^(\d+)\t(\d+)\n?$/u.exec(stdout);
  return match === null ? null : { ahead: Number(match[1]), behind: Number(match[2]) };
}

function trackingRefspec(branch: string): string {
  return `+${HEADS_PREFIX}${branch}:${REMOTES_PREFIX}${branch}`;
}

/** 要比的引用也得一起拉：接着已有分支要远端的同名分支；baseRef 可能是任何远端分支或只在远端的提交，所以全拉。 */
function refspecsToCompare(target: FreshnessTarget, defaultBranch: string): readonly string[] {
  if (target.kind === "existing_dir") return [trackingRefspec(defaultBranch)];
  return target.kind === "new_branch" ? [trackingRefspec("*")] : [trackingRefspec(defaultBranch), trackingRefspec(target.branch)];
}

async function runOn(
  deps: FreshnessDeps, machine: string, action: string, argv: readonly string[], timeoutSeconds: number,
): Promise<Step<HerdrExecResult>> {
  try {
    return { ok: true, value: await deps.client.execOnMachine(buildExecParams(machine, argv, timeoutSeconds)) };
  } catch (err: unknown) {
    return { ok: false, detail: `${action} could not run on machine "${machine}": ${failureCode(err)}` };
  }
}

async function runGit(
  deps: FreshnessDeps, machine: string, args: readonly string[], timeoutSeconds: number,
): Promise<Step<string>> {
  const subcommand = args.find((arg, i) => !arg.startsWith("-") && args[i - 1] !== "-C") ?? "";
  const action = `git ${subcommand}`;
  const run = (): Promise<Step<HerdrExecResult>> => runOn(deps, machine, action, ["git", ...args], timeoutSeconds);
  let ran = await run();
  // 几个检查同时拉同一个仓库会抢同一个引用，输的那个直接失败；再拉一次就好。超时的不再等一轮。
  if (subcommand === "fetch" && ran.ok && !ran.value.timed_out && ran.value.code !== 0) ran = await run();
  if (!ran.ok) return ran;
  if (ran.value.timed_out || ran.value.code !== 0) return { ok: false, detail: formatExecFailure(action, machine, ran.value) };
  return { ok: true, value: ran.value.stdout.toString("utf8") };
}

/** 那台机器登录用户的主目录：环境里写的和它的真实位置（git 给的路径是后者）。问不到的不算。 */
async function readHomes(deps: FreshnessDeps, machine: string): Promise<readonly string[]> {
  const homes: string[] = [];
  for (const argv of [["printenv", HOME_ENV], ["sh", "-c", "cd && pwd -P"]]) {
    const ran = await runOn(deps, machine, argv[0] ?? "", argv, SHORT_GIT_TIMEOUT_SECONDS);
    if (!ran.ok || ran.value.timed_out || ran.value.code !== 0) continue;
    const home = ran.value.stdout.toString("utf8").replace(/\r?\n$/u, "").replace(/\/+$/u, "");
    if (home.startsWith("/")) homes.push(home);
  }
  return homes;
}

/** 变基停在半路时 HEAD 已经在新主干上，光数提交会当成最新，所以要另查。null 表示没有做到一半的变基。 */
async function findUnfinishedRebase(deps: FreshnessDeps, machine: string, gitDir: string): Promise<string | null> {
  for (const name of ["rebase-merge", "rebase-apply"]) {
    const located = await runGit(deps, machine, ["-C", gitDir, "rev-parse", "--git-path", name], SHORT_GIT_TIMEOUT_SECONDS);
    if (!located.ok) return located.detail;
    const statePath = posix.resolve(gitDir, located.value.replace(/\r?\n$/u, ""));
    const exists = await runOn(deps, machine, "test -e", ["test", "-e", statePath], SHORT_GIT_TIMEOUT_SECONDS);
    if (!exists.ok) return exists.detail;
    if (!exists.value.timed_out && exists.value.code === 0) return "a rebase there is not finished. Run git rebase --continue or git rebase --abort in it first";
    if (exists.value.timed_out || exists.value.code !== 1) return formatExecFailure("test -e", machine, exists.value);
  }
  return null;
}

async function resolveGitDir(deps: FreshnessDeps, machine: string, target: FreshnessTarget): Promise<Step<string>> {
  if (target.kind !== "existing_dir") return { ok: true, value: target.repoPath };
  const at = target.dir === undefined ? [] : ["-C", target.dir];
  const top = await runGit(deps, machine, [...at, "rev-parse", "--show-toplevel"], SHORT_GIT_TIMEOUT_SECONDS);
  if (!top.ok) {
    const hint = target.dir === undefined ? ". Pass worktree to name the directory to work in" : "";
    return { ok: false, detail: `${top.detail}${hint}` };
  }
  return { ok: true, value: top.value.replace(/\r?\n$/u, "") };
}

function targetRef(target: FreshnessTarget): string {
  if (target.kind === "existing_dir") return "HEAD";
  return target.kind === "new_branch" ? target.baseRef : `${REMOTES_PREFIX}${target.branch}`;
}

/** 先问远端默认分支，再把默认分支和要比的远端分支一起拉到最新，最后才解析提交、数个数：两边都不用本地的旧记录。 */
async function compareWithDefaultBranch(
  deps: FreshnessDeps, machine: string, gitDir: string, target: FreshnessTarget,
): Promise<Step<Comparison>> {
  const at = ["-C", gitDir];
  const ref = targetRef(target);
  const head = await runGit(deps, machine, [...at, "ls-remote", "--symref", ORIGIN_REMOTE_NAME, "HEAD"], SHORT_GIT_TIMEOUT_SECONDS);
  if (!head.ok) return head;
  const defaultBranch = parseDefaultBranch(head.value);
  if (defaultBranch === null) return { ok: false, detail: `remote "${ORIGIN_REMOTE_NAME}" does not report a default branch` };
  const fetched = await runGit(deps, machine, [...at, "fetch", ORIGIN_REMOTE_NAME, ...refspecsToCompare(target, defaultBranch)], FETCH_TIMEOUT_SECONDS);
  if (!fetched.ok) return fetched;
  const resolved = await runGit(deps, machine, [...at, "rev-parse", "--verify", `${ref}^{commit}`], SHORT_GIT_TIMEOUT_SECONDS);
  if (!resolved.ok) return { ok: false, detail: `"${ref}" is not a known commit (${resolved.detail})` };
  const commit = resolved.value.trim();
  const range = `${commit}...${REMOTES_PREFIX}${defaultBranch}`;
  const counted = await runGit(deps, machine, [...at, "rev-list", "--left-right", "--count", range], SHORT_GIT_TIMEOUT_SECONDS);
  if (!counted.ok) return counted;
  const counts = parseCounts(counted.value);
  if (counts === null) return { ok: false, detail: "git rev-list returned an unreadable commit count" };
  return { ok: true, value: { machine, gitDir, defaultBranch, commit, ...counts } };
}

const rebaseDirOf = (target: WorktreePlace): string => `${target.worktreePath.replace(/\/+$/u, "")}.rebase`;

/**
 * 在 `sh` 里原样能跑的一行变基命令。
 * - 现成目录：就地变基。
 * - 接着已有分支：先把本地分支快进到远端（不带 `+`，有没推的提交就停下，不会丢），再在临时目录里变基、推回去、收掉临时目录；
 *   推送的 lease 写死这次查到的提交：变基停下时别人推了新提交，哪怕本地又拉取过，也会被拒，不会盖掉
 *   （`--force-if-includes` 不行：它要翻远端引用的 reflog，刚克隆的仓库没有，正常推送也会被拒）；
 *   变基动的就是本地分支，所以跑完本地、远端一致，原样的请求能直接起。
 * - 新建分支：从 baseRef 建出这个分支再变基；空的 lease 表示远端已有同名分支时不推。
 */
function buildRebaseCommand(target: FreshnessTarget, found: Comparison, homes: readonly string[]): string {
  const { gitDir, defaultBranch, commit } = found;
  const gitCommand = (dir: string, ...args: readonly string[]): string => ["git", "-C", shellPath(dir, homes), ...args].join(" ");
  const refspec = shellQuote(trackingRefspec(defaultBranch));
  const upstream = shellQuote(`${REMOTES_PREFIX}${defaultBranch}`);
  const fetchDefault = gitCommand(gitDir, "fetch", ORIGIN_REMOTE_NAME, refspec);
  if (target.kind === "existing_dir") return [fetchDefault, gitCommand(gitDir, "rebase", upstream)].join(" && ");
  const localRef = `${HEADS_PREFIX}${target.branch}`;
  const branch = shellQuote(target.branch);
  const tempDir = rebaseDirOf(target);
  const isNew = target.kind === "new_branch";
  const lease = shellQuote(`--force-with-lease=${localRef}:${isNew ? "" : commit}`);
  return [
    isNew ? fetchDefault : `${fetchDefault} ${shellQuote(`${localRef}:${localRef}`)}`,
    isNew
      ? gitCommand(gitDir, "worktree", "add", "--no-track", "-b", branch, "--", shellPath(tempDir, homes), commit)
      : gitCommand(gitDir, "worktree", "add", "--", shellPath(tempDir, homes), branch),
    gitCommand(tempDir, "rebase", upstream),
    gitCommand(tempDir, "push", "-u", lease, ORIGIN_REMOTE_NAME, shellQuote(localRef)),
    gitCommand(gitDir, "worktree", "remove", "--", shellPath(tempDir, homes)),
  ].join(" && ");
}

function describeSubject(target: FreshnessTarget, machine: string, shown: (path: string) => string = shownPath): string {
  const on = `on machine "${machine}"`;
  if (target.kind === "existing_dir") return target.dir === undefined ? `the default directory ${on}` : `directory "${shown(target.dir)}" ${on}`;
  const what = target.kind === "new_branch" ? `baseRef "${target.baseRef}"` : `branch "${ORIGIN_REMOTE_NAME}/${target.branch}"`;
  return `${what} for worktree "${shown(target.worktreePath)}" (repository "${shown(target.repoPath)}") ${on}`;
}

function nextStepLines(target: FreshnessTarget, found: Comparison, shown: (path: string) => string): readonly string[] {
  if (target.kind === "existing_dir") return ["If the rebase stops on conflicts, resolve them there and run git rebase --continue until it is done.", "Then send the same request again."];
  const conflict = `If the rebase stops on conflicts, finish it in "${shown(rebaseDirOf(target))}", then run the rest of the line.`;
  if (target.kind === "resume_branch") return [conflict, "Then send the same request again."];
  return [
    conflict,
    "Then send the request again without baseRef.",
    ...(found.ahead === 0
      ? [`This baseRef has no commits of its own, so instead of running the command you can set baseRef to "${ORIGIN_REMOTE_NAME}/${found.defaultBranch}".`]
      : []),
  ];
}

/** 给不出不带账号名的命令时，只说要做什么。 */
function byHandLines(target: FreshnessTarget, found: Comparison): readonly string[] {
  const onto = `"${ORIGIN_REMOTE_NAME}/${found.defaultBranch}"`;
  const what = target.kind === "existing_dir" ? "it" : target.kind === "new_branch" ? `baseRef "${target.baseRef}"` : `branch "${target.branch}"`;
  return [
    "No command is shown: it would carry the name of an account in a home directory path.",
    `Fetch "${ORIGIN_REMOTE_NAME}" there, rebase ${what} onto ${onto}${target.kind === "existing_dir" ? "" : " and push it"}, then send the same request again.`,
  ];
}

/** `command` 是 null：给不出能露给人看的命令。 */
function describeBehind(target: FreshnessTarget, found: Comparison, command: string | null, homes: readonly string[]): string {
  const shown = (path: string): string => hideHome(path, homes);
  const subject = target.kind === "existing_dir"
    ? `directory "${shown(found.gitDir)}" on machine "${found.machine}"`
    : describeSubject(target, found.machine, shown);
  const commits = `${String(found.behind)} ${found.behind === 1 ? "commit" : "commits"}`;
  return [
    `Refusing to start: ${subject} is ${commits} behind the default branch "${found.defaultBranch}". Rebase it on that machine first:`,
    ...(command === null ? byHandLines(target, found) : [command, ...nextStepLines(target, found, shown)]),
  ].join("\n");
}

/** 三种结果：在最新主干上、落后几个（带变基命令）、查不到（带原因）。后两种都不放行。 */
export async function checkFreshness(
  deps: FreshnessDeps, machine: string, target: FreshnessTarget,
): Promise<FreshnessResult> {
  const unverified = (detail: string): FreshnessResult => ({
    state: "unverified", message: formatUnverifiedMessage(describeSubject(target, machine), detail),
  });
  const gitDir = await resolveGitDir(deps, machine, target);
  if (!gitDir.ok) return unverified(gitDir.detail);
  const unfinished = target.kind === "existing_dir" ? await findUnfinishedRebase(deps, machine, gitDir.value) : null;
  if (unfinished !== null) return unverified(unfinished);
  const compared = await compareWithDefaultBranch(deps, machine, gitDir.value, target);
  if (!compared.ok) return unverified(compared.detail);
  const found = compared.value;
  if (found.behind === 0) return { state: "fresh" };
  const homes = await readHomes(deps, machine);
  const command = buildRebaseCommand(target, found, homes);
  // 命令必须是一行；路径里带换行就给不出来。
  if (/[\r\n]/u.test(command)) return unverified("its path contains a line break");
  const paths = target.kind === "existing_dir" ? [found.gitDir] : [found.gitDir, target.worktreePath];
  const shownCommand = paths.some((path) => namesAccount(path, homes)) ? null : command;
  return { state: "behind", behind: found.behind, message: describeBehind(target, found, shownCommand, homes) };
}

/** 不在最新主干上就给出拒绝用的错误；放行时是 null。 */
export async function refuseUnlessFresh(
  deps: FreshnessDeps, machine: string, target: FreshnessTarget,
): Promise<WorkGroupServiceError | null> {
  const result = await checkFreshness(deps, machine, target);
  return result.state === "fresh" ? null : { ok: false, code: "INVALID_INPUT", field: "worktree", message: result.message };
}
