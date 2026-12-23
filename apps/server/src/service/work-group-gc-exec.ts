import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { SHORT_GIT_TIMEOUT_SECONDS, buildExecParams, formatExecFailure } from "./work-group-worktree-helpers.ts";

export interface GcRulesDeps { readonly client: Pick<HerdrClientPort, "execOnMachine">; }
export interface CheckFailure { readonly ok: false; readonly detail: string; }

export const normalizePath = (raw: string): string => {
  const trimmed = raw.trim();
  return trimmed === "/" ? "/" : trimmed.replace(/\/+$/u, "");
};

export function isPathInside(candidate: string, root: string): boolean {
  const normCandidate = normalizePath(candidate);
  const normRoot = normalizePath(root);
  if (normCandidate.length === 0 || normRoot.length === 0) return false;
  return normRoot === "/" ? normCandidate.startsWith("/") : normCandidate === normRoot || normCandidate.startsWith(`${normRoot}/`);
}

export async function execSafe(
  deps: GcRulesDeps, machine: string, argv: readonly string[], cwd?: string,
): Promise<{ readonly ok: true; readonly res: HerdrExecResult } | CheckFailure> {
  try {
    const base = buildExecParams(machine, argv, SHORT_GIT_TIMEOUT_SECONDS);
    return { ok: true, res: await deps.client.execOnMachine(cwd !== undefined ? { ...base, cwd } : base) };
  } catch (err: unknown) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** 跑一条命令，要求退出 0 且输出完整；其余一律算查不出来。 */
export async function readStdout(deps: GcRulesDeps, machine: string, label: string, argv: readonly string[]): Promise<{ readonly ok: true; readonly stdout: string } | CheckFailure> {
  const exec = await execSafe(deps, machine, argv);
  if (!exec.ok) return exec;
  if (exec.res.timed_out || exec.res.code !== 0) return { ok: false, detail: formatExecFailure(label, machine, exec.res) };
  if (exec.res.truncated) return { ok: false, detail: `${label} output was truncated` };
  return { ok: true, stdout: exec.res.stdout.toString("utf8") };
}

export async function runCheckedGit(deps: GcRulesDeps, machine: string, label: string, argv: readonly string[]): Promise<string | null> {
  const exec = await execSafe(deps, machine, argv);
  if (exec.ok && !exec.res.timed_out && exec.res.code === 0) return null;
  return exec.ok ? formatExecFailure(label, machine, exec.res) : exec.detail;
}

const EXIT_NOT_FOUND = 1;
const isRealpathAnswer = (res: HerdrExecResult): boolean => !res.timed_out && (res.code === 0 || res.code === EXIT_NOT_FOUND);

/** 解开符号链接；`real` 为 null 表示路径不存在。只有退出码 1 算不存在，跑不起来、被杀、超时都算查不出来。 */
export async function readRealPath(deps: GcRulesDeps, machine: string, path: string): Promise<{ readonly ok: true; readonly real: string | null } | CheckFailure> {
  const exec = await execSafe(deps, machine, ["realpath", path]);
  if (!exec.ok) return exec;
  if (!isRealpathAnswer(exec.res)) return { ok: false, detail: formatExecFailure("realpath", machine, exec.res) };
  if (exec.res.code !== 0) return { ok: true, real: null };
  const real = normalizePath(exec.res.stdout.toString("utf8"));
  return real.startsWith("/") ? { ok: true, real } : { ok: false, detail: `realpath returned no absolute path for "${path}"` };
}

/**
 * 同一次清理里，解过的真实路径不再重解：第一遍查把慢的都解好，动手前那一遍只重读登记和终端名单，很快。
 * 查不出来的不记，下次照样重查。只在一次清理里用，不跨轮。
 */
export function withRealPathCache(deps: GcRulesDeps): GcRulesDeps {
  const answers = new Map<string, HerdrExecResult>();
  const execOnMachine = async (params: RemoteExecParams): Promise<HerdrExecResult> => {
    if (params.argv[0] !== "realpath") return deps.client.execOnMachine(params);
    const key = [params.machineName, ...params.argv].join("\0");
    const known = answers.get(key);
    if (known !== undefined) return known;
    const res = await deps.client.execOnMachine(params);
    if (isRealpathAnswer(res)) answers.set(key, res);
    return res;
  };
  return { client: { execOnMachine } };
}

export interface ListedWorktree {
  readonly path: string; readonly head: string | null; readonly branch: string | null; readonly locked: boolean; readonly prunable: boolean;
}

function parseWorktreeBlock(block: string): readonly ListedWorktree[] {
  const lines = block.split(/\r?\n/u);
  const value = (label: string): string | null => lines.find((line) => line.startsWith(`${label} `))?.slice(label.length + 1).trim() ?? null;
  const has = (label: string): boolean => lines.some((line) => line === label || line.startsWith(`${label} `));
  const path = value("worktree") ?? "";
  if (path.length === 0) return [];
  return [{ path, head: value("HEAD"), branch: value("branch")?.replace(/^refs\/heads\//u, "") ?? null, locked: has("locked"), prunable: has("prunable") }];
}

/** 列出仓库登记的全部工作目录；第一条总是主仓库自己。 */
export async function listWorktrees(
  deps: GcRulesDeps, machine: string, repoPath: string,
): Promise<{ readonly ok: true; readonly worktrees: readonly ListedWorktree[] } | CheckFailure> {
  const listed = await readStdout(deps, machine, "git worktree list", ["git", "-C", repoPath, "worktree", "list", "--porcelain"]);
  return listed.ok ? { ok: true, worktrees: listed.stdout.split(/\r?\n\r?\n/u).flatMap(parseWorktreeBlock) } : listed;
}

/**
 * `git status` 看不见、删了又找不回来的东西：被忽略的 `.env*`、嵌套的 git 目录。`node_modules` 里面的不算。
 * 返回不能删的原因，没有就返回 null。
 */
export async function refuseByHiddenFiles(deps: GcRulesDeps, machine: string, worktreePath: string): Promise<string | null> {
  const env = await readStdout(deps, machine, "git ls-files", [
    "git", "-C", worktreePath, "ls-files", "--others", "--ignored", "--exclude-standard", "--",
    ":(glob)**/.env*", ":(glob)**/.env*/**", ":(exclude,glob)**/node_modules/**",
  ]);
  if (!env.ok) return "ignored_env_check_failed";
  if (env.stdout.trim().length > 0) return "ignored_env_file";
  const found = await readStdout(deps, machine, "find", ["find", worktreePath, "-name", "node_modules", "-prune", "-o", "-name", ".git", "-print"]);
  if (!found.ok) return "nested_git_check_failed";
  const gitEntries = found.stdout.split(/\r?\n/u).filter((line) => line.length > 0);
  const own = `${worktreePath}/.git`;
  // 连它自己的 .git 都没找到，说明这一趟没查成。
  if (!gitEntries.includes(own)) return "nested_git_check_failed";
  return gitEntries.some((line) => line !== own) ? "nested_git" : null;
}
