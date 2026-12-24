import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import {
  formatUnknownError,
  isEnoentError,
  runCommandBuffer,
} from "../../quality/check-shared.ts";
import { buildCiCheckEnv } from "../ci-env/ci-env.ts";
import { listGitDiffChangedFiles } from "../pr-policy/base-config-sync.ts";
import {
  evaluateOldCodeTestRun,
  findChangedTestFiles,
  findChangedTestHelperFiles,
  formatBugRegressionReport,
  parseVitestJsonReport,
  type BugRegressionRunResult,
  type VitestJsonReport,
} from "./bug-regression-eval.ts";
import { isCodeFile, isTestCode } from "./replay-files.ts";
import type { ReplayContext } from "./replay-failures.ts";
import {
  checkoutHeadFiles,
  findChangedFixtureFiles,
  readHeadTree,
  readWorkspacePackageNames,
  type HeadTree,
} from "./replay-git.ts";
import {
  tryPrepareReusableWorktreeDeps,
  unlinkReusableWorktreeNodeModules,
} from "./worktree-deps.ts";

export { formatBugRegressionReport, type BugRegressionRunResult };

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

interface CapturedProcessOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCapturedCommand(params: {
  readonly bin: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
}): Promise<CapturedProcessOutput> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(params.bin, params.args, {
      cwd: params.cwd,
      env: params.env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      resolvePromise({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

async function installOldWorktreeDependencies(
  worktreeDir: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  const baseFlags = ["--frozen-lockfile", "--ignore-scripts", "--reporter=silent"];
  const offline = await runCapturedCommand({
    bin: "pnpm",
    args: ["install", "--offline", ...baseFlags],
    cwd: worktreeDir,
    env,
  });
  if (offline.code === 0) return;

  const fallback = await runCapturedCommand({
    bin: "pnpm",
    args: ["install", "--prefer-offline", ...baseFlags],
    cwd: worktreeDir,
    env,
  });
  if (fallback.code !== 0) {
    const stderrText = fallback.stderr.trim();
    const detail = stderrText.length > 0 ? stderrText : fallback.stdout.trim();
    throw new Error(`在旧代码临时工作树安装依赖失败：${detail}`);
  }
}

async function prepareOldWorktreeDependencies(
  cwd: string,
  worktreeDir: string,
  env: Record<string, string | undefined>,
): Promise<boolean> {
  const reused = await tryPrepareReusableWorktreeDeps({
    worktreeDir,
    candidateDonorRoots: [cwd, process.cwd(), REPO_ROOT],
  });
  if (reused) return true;
  await installOldWorktreeDependencies(worktreeDir, env);
  return false;
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch (err: unknown) {
    if (isEnoentError(err)) return false;
    throw err;
  }
}

async function runWorktreeVitest(params: {
  readonly worktreeDir: string;
  readonly reportPath: string;
  readonly testedFiles: readonly string[];
  readonly ciEnv: Record<string, string | undefined>;
}): Promise<CapturedProcessOutput> {
  const vitestArgs = [
    "run",
    "--reporter=verbose",
    "--reporter=json",
    `--outputFile=${params.reportPath}`,
    ...params.testedFiles,
  ];
  const localBinDir = join(params.worktreeDir, "node_modules", ".bin");
  const existingPath = params.ciEnv["PATH"] ?? "";
  const envWithLocalBin: Record<string, string | undefined> = {
    ...params.ciEnv,
    PATH: existingPath.length > 0 ? `${localBinDir}${delimiter}${existingPath}` : localBinDir,
  };
  const vitestEntry = join(params.worktreeDir, "node_modules", "vitest", "vitest.mjs");
  if (await isRegularFile(vitestEntry)) {
    return runCapturedCommand({
      bin: process.execPath,
      args: [vitestEntry, ...vitestArgs],
      cwd: params.worktreeDir,
      env: envWithLocalBin,
    });
  }
  return runCapturedCommand({
    bin: "pnpm",
    args: ["exec", "vitest", ...vitestArgs],
    cwd: params.worktreeDir,
    env: envWithLocalBin,
  });
}

async function readOptionalVitestReport(
  reportPath: string,
): Promise<VitestJsonReport | null> {
  try {
    return parseVitestJsonReport(await readFile(reportPath, "utf8"));
  } catch (err: unknown) {
    if (isEnoentError(err)) return null;
    throw new Error(`解析旧代码 Vitest JSON 报告失败：${formatUnknownError(err)}`, {
      cause: err,
    });
  }
}

async function cleanupWorktree(params: {
  readonly cwd: string;
  readonly worktreeDir: string;
  readonly tempRoot: string;
  readonly reusedSkeleton: boolean;
}): Promise<void> {
  if (params.reusedSkeleton) {
    try {
      await unlinkReusableWorktreeNodeModules(params.worktreeDir);
    } catch (err: unknown) {
      process.stderr.write(`解除临时 worktree 依赖符号链接警告：${formatUnknownError(err)}\n`);
    }
  }
  try {
    await runCommandBuffer("git", ["worktree", "remove", "--force", params.worktreeDir], params.cwd);
  } catch (err: unknown) {
    process.stderr.write(`清理临时 worktree 警告：${formatUnknownError(err)}\n`);
  }
  await rm(params.tempRoot, { recursive: true, force: true });
}

async function buildReplayContext(params: {
  readonly cwd: string;
  readonly headSha: string;
  readonly worktreeDir: string;
  readonly tree: HeadTree;
}): Promise<ReplayContext> {
  const isMissingRepoPath = (path: string): boolean =>
    params.tree.paths.has(path) && !existsSync(join(params.worktreeDir, path));
  return {
    roots: [...new Set([params.worktreeDir, await realpath(params.worktreeDir)])],
    isMissingRepoPath,
    isNewProductModule: (path) =>
      params.tree.files.has(path) && isCodeFile(path) && !isTestCode(path) && isMissingRepoPath(path),
    workspacePackages: await readWorkspacePackageNames(params.cwd, params.headSha, params.tree),
  };
}

async function executeOldWorktreeVitest(params: {
  readonly cwd: string;
  readonly mergeBaseSha: string;
  readonly headSha: string;
  readonly worktreeDir: string;
  readonly reportPath: string;
  readonly testedFiles: readonly string[];
  readonly helperFiles: readonly string[];
  readonly changedFiles: Awaited<ReturnType<typeof listGitDiffChangedFiles>>;
  readonly state: { reusedSkeleton: boolean };
}): Promise<BugRegressionRunResult> {
  const ciEnv = buildCiCheckEnv(process.env);
  await runCommandBuffer(
    "git",
    ["worktree", "add", "--detach", params.worktreeDir, params.mergeBaseSha],
    params.cwd,
  );
  params.state.reusedSkeleton = await prepareOldWorktreeDependencies(
    params.cwd,
    params.worktreeDir,
    ciEnv,
  );
  const tree = await readHeadTree(params.cwd, params.headSha);
  const carriedFiles = [
    ...params.helperFiles,
    ...(await findChangedFixtureFiles({
      cwd: params.cwd,
      headSha: params.headSha,
      tree,
      changedFiles: params.changedFiles,
    })),
  ];
  await checkoutHeadFiles(params.worktreeDir, params.headSha, [...params.testedFiles, ...carriedFiles]);
  const runResult = await runWorktreeVitest({
    worktreeDir: params.worktreeDir,
    reportPath: params.reportPath,
    testedFiles: params.testedFiles,
    ciEnv,
  });
  const report = await readOptionalVitestReport(params.reportPath);
  const evaluation = evaluateOldCodeTestRun({
    testedFiles: params.testedFiles,
    exitCode: runResult.code,
    stdout: runResult.stdout,
    stderr: runResult.stderr,
    report,
    context: await buildReplayContext({ ...params, tree }),
  });
  return {
    ok: evaluation.ok,
    mergeBaseSha: params.mergeBaseSha,
    headSha: params.headSha,
    testedFiles: params.testedFiles,
    carriedFiles,
    evaluation,
    rawStdout: runResult.stdout,
    rawStderr: runResult.stderr,
  };
}

/**
 * 在隔离的 merge-base git worktree 上覆写 PR 新增/修改的测试文件并运行 Vitest，验证旧代码必然失败。
 */
export async function runBugRegressionCheck(params: {
  readonly cwd: string;
  readonly mergeBaseSha: string;
  readonly headSha: string;
}): Promise<BugRegressionRunResult> {
  const changedFiles = await listGitDiffChangedFiles(params.cwd, params.mergeBaseSha, params.headSha);
  const testedFiles = findChangedTestFiles(changedFiles);
  const helperFiles = findChangedTestHelperFiles(changedFiles);
  if (testedFiles.length === 0) {
    const evaluation = evaluateOldCodeTestRun({
      testedFiles,
      exitCode: 0,
      stdout: "",
      stderr: "",
      report: null,
      context: { roots: [], isMissingRepoPath: () => false, isNewProductModule: () => false, workspacePackages: new Set() },
    });
    return {
      ok: false,
      mergeBaseSha: params.mergeBaseSha,
      headSha: params.headSha,
      testedFiles,
      carriedFiles: [],
      evaluation,
      rawStdout: "",
      rawStderr: "",
    };
  }

  const tempRoot = await mkdtemp(join(tmpdir(), "orca-bug-regression-"));
  const worktreeDir = join(tempRoot, "old-worktree");
  const reportPath = join(tempRoot, "vitest-report.json");
  const state = { reusedSkeleton: false };

  try {
    return await executeOldWorktreeVitest({
      cwd: params.cwd,
      mergeBaseSha: params.mergeBaseSha,
      headSha: params.headSha,
      worktreeDir,
      reportPath,
      testedFiles,
      helperFiles,
      changedFiles,
      state,
    });
  } finally {
    await cleanupWorktree({
      cwd: params.cwd,
      worktreeDir,
      tempRoot,
      reusedSkeleton: state.reusedSkeleton,
    });
  }
}
