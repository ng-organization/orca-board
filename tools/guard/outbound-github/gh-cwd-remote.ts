import { existsSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import {
  parseGitRemoteVerboseAndGhResolved,
  verifyCwdGitRemotesAgainstBoundRepo,
  type BoundRepoAliasesInput,
  type CwdRemoteCheckResult,
} from "@orca-board/outbound-args";
import { GIT_WRAPPER_MARKERS, resolvePinnedRealBinary } from "../git-push/shim-config.ts";
import { findRealBinary } from "../scan/fs-binary.ts";
import { captureCommand, formatUnknownError } from "../scan/types.ts";

const GH_RESOLVED_REGEXP = "^remote\\..*\\.gh-resolved$";

function hasGitEnvOverride(env: Readonly<Record<string, string | undefined>>): boolean {
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) {
    const val = env[key]?.trim();
    if (val !== undefined && val.length > 0) return true;
  }
  return false;
}

function hasAncestorGitEntry(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const ceilings = new Set(
    (env["GIT_CEILING_DIRECTORIES"] ?? "")
      .split(delimiter)
      .filter((p) => p.length > 0)
      .map((p) => resolve(p)),
  );
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return true;
    const parent = dirname(dir);
    if (parent === dir || ceilings.has(parent)) return false;
    dir = parent;
  }
}

async function resolveRealGitForCwdCheck(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<
  | { readonly ok: true; readonly gitBin: string | null }
  | { readonly ok: false; readonly reason: string }
> {
  const rawPinned = env["ORCA_BOARD_REAL_GIT"]?.trim();
  if (rawPinned !== undefined && rawPinned.length > 0) {
    const pinned = await resolvePinnedRealBinary({
      env,
      envVar: "ORCA_BOARD_REAL_GIT",
      shimEnvVar: "ORCA_BOARD_GIT_SHIM",
      label: "真 git",
      selfPaths: [],
      wrapperMarkers: GIT_WRAPPER_MARKERS,
    });
    return pinned.ok ? { ok: true, gitBin: pinned.path } : pinned;
  }

  const found = await findRealBinary({
    binaryName: "git",
    env,
    shimEnvVar: "ORCA_BOARD_GIT_SHIM",
    realEnvVar: "ORCA_BOARD_REAL_GIT",
    selfPaths: [],
    wrapperMarkers: GIT_WRAPPER_MARKERS,
  });
  if (found !== null) return { ok: true, gitBin: found };
  if (hasGitEnvOverride(env) || hasAncestorGitEntry(cwd, env)) {
    return {
      ok: false,
      reason: "找不到可用的真 git（ORCA_BOARD_REAL_GIT 未设置，且 PATH 中无非替身 git）",
    };
  }
  return { ok: true, gitBin: null };
}

function formatCwdRemoteFailure(
  summary: string,
  boundRepo: string,
  result: Extract<CwdRemoteCheckResult, { readonly ok: false }>,
): string {
  const prefix = summary.length > 0 ? `已拦下 ${summary}` : "已拦下 gh 命令";
  if (result.code === "invalid_target_repo") {
    return `${prefix}：绑定仓库格式非法（${result.detail}），已拒绝。`;
  }
  const expected = result.expected ?? boundRepo;
  if (result.actual !== undefined) {
    return `${prefix}：当前目录的 git 远端（${result.actual}）与当前绑定仓库（${expected}）不一致，拒绝跨仓操作。请显式传 -R ${boundRepo} 或在绑定仓库目录执行。`;
  }
  return `${prefix}：当前目录的 git 远端与当前绑定仓库（${expected}）不一致（${result.detail}），拒绝操作。请显式传 -R ${boundRepo} 或在绑定仓库目录执行。`;
}

function formatCwdCheckError(summary: string, boundRepo: string, detail: string): string {
  const prefix = summary.length > 0 ? `已拦下 ${summary}` : "已拦下 gh 命令";
  return `${prefix}：无法核对当前目录的 git 远端是否与绑定仓库（${boundRepo}）一致（${detail}），拒绝放行。`;
}

async function readGitRemoteVerboseAndGhResolved(
  gitBin: string,
  cwd: string,
  gitEnv: Readonly<Record<string, string | undefined>>,
): Promise<
  | { readonly ok: true; readonly remoteVerbose: string; readonly ghResolved: string }
  | { readonly ok: false; readonly detail: string }
> {
  let remoteRes: Awaited<ReturnType<typeof captureCommand>>;
  try {
    remoteRes = await captureCommand(gitBin, ["remote", "-v"], cwd, gitEnv);
  } catch (err: unknown) {
    return { ok: false, detail: formatUnknownError(err) };
  }
  if (remoteRes.exitCode !== 0) {
    const trimmed = remoteRes.stderr.trim();
    return {
      ok: false,
      detail: trimmed.length > 0 ? trimmed : `git remote -v 退出码 ${String(remoteRes.exitCode)}`,
    };
  }

  let cfgRes: Awaited<ReturnType<typeof captureCommand>>;
  try {
    cfgRes = await captureCommand(
      gitBin,
      ["config", "--get-regexp", "--null", GH_RESOLVED_REGEXP],
      cwd,
      gitEnv,
    );
  } catch (err: unknown) {
    return { ok: false, detail: formatUnknownError(err) };
  }
  if (cfgRes.exitCode === 1) {
    return { ok: true, remoteVerbose: remoteRes.stdout, ghResolved: "" };
  }
  if (cfgRes.exitCode !== 0) {
    const trimmed = cfgRes.stderr.trim();
    return {
      ok: false,
      detail: trimmed.length > 0 ? trimmed : `git config 退出码 ${String(cfgRes.exitCode)}`,
    };
  }
  return { ok: true, remoteVerbose: remoteRes.stdout, ghResolved: cfgRes.stdout };
}

/**
 * Checks whether the current directory's git remote configuration matches
 * `boundRepo`. Reads remote URLs via `git remote -v` so `url.*.insteadOf` /
 * `url.*.pushInsteadOf` rewrites are evaluated identically to real `gh`, sets
 * `LC_ALL=C` for stable English diagnostics/labels, and intentionally preserves
 * `GIT_DIR`, `GIT_WORK_TREE`, and `GIT_COMMON_DIR`.
 *
 * Returns a Chinese deny reason string if blocked, or `null` if allowed.
 */
export async function checkCwdGitRemoteAgainstBoundRepo(params: {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly boundRepo: string;
  readonly boundRepoAliases?: BoundRepoAliasesInput;
  readonly summary: string;
}): Promise<string | null> {
  const gitRes = await resolveRealGitForCwdCheck(params.cwd, params.env);
  if (!gitRes.ok) {
    return formatCwdCheckError(params.summary, params.boundRepo, gitRes.reason);
  }
  if (gitRes.gitBin === null) return null;

  const gitEnv: Record<string, string | undefined> = { ...params.env, LC_ALL: "C" };

  let revParse: Awaited<ReturnType<typeof captureCommand>>;
  try {
    revParse = await captureCommand(gitRes.gitBin, ["rev-parse", "--git-dir"], params.cwd, gitEnv);
  } catch (err: unknown) {
    return formatCwdCheckError(params.summary, params.boundRepo, formatUnknownError(err));
  }
  if (revParse.exitCode !== 0) {
    if (
      revParse.exitCode === 128 &&
      /not a git repository/iu.test(revParse.stderr) &&
      !hasGitEnvOverride(params.env)
    ) {
      return null;
    }
    const trimmed = revParse.stderr.trim();
    const detail = trimmed.length > 0 ? trimmed : `git rev-parse 退出码 ${String(revParse.exitCode)}`;
    return formatCwdCheckError(params.summary, params.boundRepo, detail);
  }

  const readRes = await readGitRemoteVerboseAndGhResolved(gitRes.gitBin, params.cwd, gitEnv);
  if (!readRes.ok) {
    return formatCwdCheckError(params.summary, params.boundRepo, readRes.detail);
  }

  const parsed = parseGitRemoteVerboseAndGhResolved(readRes.remoteVerbose, readRes.ghResolved);
  if (!parsed.ok) {
    return formatCwdCheckError(params.summary, params.boundRepo, parsed.detail);
  }
  const verdict = verifyCwdGitRemotesAgainstBoundRepo({
    boundRepo: params.boundRepo,
    ...(params.boundRepoAliases !== undefined ? { boundRepoAliases: params.boundRepoAliases } : {}),
    remotes: parsed.remotes,
  });
  return verdict.ok ? null : formatCwdRemoteFailure(params.summary, params.boundRepo, verdict);
}
