import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ESLint, type Linter } from "eslint";
import {
  RepoRelativePathSchema,
  compareCodeUnitOrder,
  formatUnknownError,
  isEnoentError,
  runCommandBuffer,
} from "../check-shared.ts";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const ORIGIN_MAIN_REF = "refs/remotes/origin/main";

export type PushGitScopeResult =
  | {
      readonly ok: true;
      readonly mergeBase: string;
      readonly hasUncommittedChanges: boolean;
      readonly changedExistingFiles: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: "missing_origin_main" | "no_merge_base";
      readonly message: string;
    };

function parseNulPaths(buffer: Buffer): readonly string[] {
  const decoded = UTF8_DECODER.decode(buffer);
  return decoded
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => RepoRelativePathSchema.parse(entry));
}

async function isExistingRegularFile(fullPath: string): Promise<boolean> {
  try {
    const stats = await lstat(fullPath);
    return stats.isFile();
  } catch (err: unknown) {
    if (isEnoentError(err)) {
      return false;
    }
    throw err;
  }
}

async function verifyOriginMainCommit(
  repoRoot: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: "missing_origin_main"; readonly detail: string }> {
  try {
    await runCommandBuffer(
      "git",
      ["--no-optional-locks", "rev-parse", "--verify", "--quiet", `${ORIGIN_MAIN_REF}^{commit}`],
      repoRoot,
    );
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, reason: "missing_origin_main", detail: formatUnknownError(err) };
  }
}

async function resolveOriginMainMergeBase(
  repoRoot: string,
): Promise<{ readonly ok: true; readonly sha: string } | { readonly ok: false; readonly reason: "no_merge_base"; readonly detail: string }> {
  try {
    const out = await runCommandBuffer(
      "git",
      ["--no-optional-locks", "merge-base", "HEAD", ORIGIN_MAIN_REF],
      repoRoot,
    );
    const sha = UTF8_DECODER.decode(out).trim();
    if (sha.length === 0) {
      return { ok: false, reason: "no_merge_base", detail: "merge-base 返回空提交号" };
    }
    return { ok: true, sha };
  } catch (err: unknown) {
    return { ok: false, reason: "no_merge_base", detail: formatUnknownError(err) };
  }
}

async function collectGitScopeFiles(
  repoRoot: string,
  mergeBase: string,
): Promise<{ readonly hasUncommittedChanges: boolean; readonly changedExistingFiles: readonly string[] }> {
  const [statusBuf, worktreeDiffBuf, committedDiffBuf, stagedDiffBuf, untrackedBuf] = await Promise.all([
    runCommandBuffer(
      "git",
      ["--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=normal"],
      repoRoot,
    ),
    runCommandBuffer("git", ["--no-optional-locks", "diff", "--name-only", "-z", mergeBase], repoRoot),
    runCommandBuffer("git", ["--no-optional-locks", "diff", "--name-only", "-z", mergeBase, "HEAD"], repoRoot),
    runCommandBuffer("git", ["--no-optional-locks", "diff", "--name-only", "--cached", "-z", mergeBase], repoRoot),
    runCommandBuffer("git", ["--no-optional-locks", "ls-files", "--others", "--exclude-standard", "-z"], repoRoot),
  ]);

  const candidates = [
    ...new Set([
      ...parseNulPaths(worktreeDiffBuf),
      ...parseNulPaths(committedDiffBuf),
      ...parseNulPaths(stagedDiffBuf),
      ...parseNulPaths(untrackedBuf),
    ]),
  ].sort(compareCodeUnitOrder);

  const existenceFlags = await Promise.all(
    candidates.map((relPath) => isExistingRegularFile(join(repoRoot, relPath))),
  );
  const changedExistingFiles: string[] = [];
  for (let idx = 0; idx < candidates.length; idx += 1) {
    const relPath = candidates[idx];
    if (relPath !== undefined && existenceFlags[idx] === true) {
      changedExistingFiles.push(relPath);
    }
  }
  return {
    hasUncommittedChanges: statusBuf.length > 0,
    changedExistingFiles,
  };
}

export async function inspectPushGitScope(repoRoot: string): Promise<PushGitScopeResult> {
  const originCheck = await verifyOriginMainCommit(repoRoot);
  if (!originCheck.ok) {
    return {
      ok: false,
      reason: originCheck.reason,
      message: `[check-push] 拿不到远端基准 origin/main（${ORIGIN_MAIN_REF} 不存在或不可解析：${originCheck.detail}）。请先拉取远端 origin/main 引用后再运行。`,
    };
  }

  const baseCheck = await resolveOriginMainMergeBase(repoRoot);
  if (!baseCheck.ok) {
    return {
      ok: false,
      reason: baseCheck.reason,
      message: `[check-push] 无法算出当前 HEAD 与 origin/main 的共同分叉点（merge-base 失败：${baseCheck.detail}）。请确认当前分支从 origin/main 分叉后再运行。`,
    };
  }

  const { hasUncommittedChanges, changedExistingFiles } = await collectGitScopeFiles(repoRoot, baseCheck.sha);
  return {
    ok: true,
    mergeBase: baseCheck.sha,
    hasUncommittedChanges,
    changedExistingFiles,
  };
}

function isFlatConfigArray(value: unknown): value is Linter.Config[] {
  return Array.isArray(value) && value.every((item) => typeof item === "object" && item !== null);
}

async function loadRepoFlatEslintConfig(repoRoot: string): Promise<Linter.Config[]> {
  const configHref = pathToFileURL(join(repoRoot, "eslint.config.ts")).href;
  const loaded: unknown = await import(configHref);
  const candidate: unknown =
    typeof loaded === "object" && loaded !== null && "default" in loaded ? loaded.default : loaded;
  if (!isFlatConfigArray(candidate)) {
    throw new Error("eslint.config.ts 默认导出不是 Flat Config 数组");
  }
  return candidate;
}

export async function filterLintableChangedFiles(
  repoRoot: string,
  changedExistingFiles: readonly string[],
): Promise<readonly string[]> {
  if (changedExistingFiles.length === 0) {
    return [];
  }
  // 显式开启 overrideConfigFile: true + baseConfig，仅计算文件匹配规则，不冷启动全仓类型服务。
  const baseConfig = await loadRepoFlatEslintConfig(repoRoot);
  const eslint = new ESLint({ cwd: repoRoot, overrideConfigFile: true, baseConfig });
  const lintable: string[] = [];
  for (const relPath of changedExistingFiles) {
    const config: unknown = await eslint.calculateConfigForFile(join(repoRoot, relPath));
    if (config !== undefined) {
      lintable.push(relPath);
    }
  }
  return lintable;
}
