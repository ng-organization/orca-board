import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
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
  parseReplayReport,
  type BugRegressionRunResult,
  type ReplayReport,
} from "./bug-regression-eval.ts";
import { findKeptOldFixtures, isTestOnlyChange } from "./replay-files.ts";
import { REPLAY_REPORT_ENV, REPLAY_REPORTER_PATH } from "./replay-reporter.ts";
import {
  checkoutCommitFiles,
  enrichGitObjectError,
  findChangedFixtureFiles,
  buildReplayContext,
  readHeadTree,
  stubMissingOldFixtureExports,
  supplyMissingOldFixtureExports,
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
    `--reporter=${REPLAY_REPORTER_PATH}`,
    ...params.testedFiles,
  ];
  const localBinDir = join(params.worktreeDir, "node_modules", ".bin");
  const existingPath = params.ciEnv["PATH"] ?? "";
  const envWithLocalBin: Record<string, string | undefined> = {
    ...params.ciEnv,
    [REPLAY_REPORT_ENV]: params.reportPath,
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

async function readOptionalReport(reportPath: string): Promise<ReplayReport | null> {
  try {
    return parseReplayReport(await readFile(reportPath, "utf8"));
  } catch (err: unknown) {
    if (isEnoentError(err)) return null;
    throw new Error(`解析旧代码测试报告失败：${formatUnknownError(err)}`, {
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
  try {
    await runCommandBuffer(
      "git",
      ["worktree", "add", "--detach", params.worktreeDir, params.mergeBaseSha],
      params.cwd,
    );
  } catch (err: unknown) {
    throw await enrichGitObjectError({ cwd: params.cwd, sha: params.mergeBaseSha, err });
  }
  params.state.reusedSkeleton = await prepareOldWorktreeDependencies(
    params.cwd,
    params.worktreeDir,
    ciEnv,
  );
  const tree = await readHeadTree(params.cwd, params.headSha);
  const fixtures = await findChangedFixtureFiles({
    cwd: params.cwd,
    headSha: params.headSha,
    tree,
    changedFiles: params.changedFiles,
  });
  const carriedFiles = [...params.helperFiles, ...fixtures.carried];
  await checkoutCommitFiles(params.worktreeDir, params.headSha, [...params.testedFiles, ...carriedFiles]);
  const runResult = await runWorktreeVitest({
    worktreeDir: params.worktreeDir,
    reportPath: params.reportPath,
    testedFiles: params.testedFiles,
    ciEnv,
  });
  const report = await readOptionalReport(params.reportPath);
  const evaluation = evaluateOldCodeTestRun({
    testedFiles: params.testedFiles,
    exitCode: runResult.code,
    stdout: runResult.stdout,
    stderr: runResult.stderr,
    report,
    context: await buildReplayContext({ ...params, tree }),
  });

  const keptOldFixtures = findKeptOldFixtures(params.changedFiles, params.helperFiles);
  const shouldReplayWithOldFixtures =
    !evaluation.ok &&
    evaluation.failureKind === "passed_on_old_code" &&
    isTestOnlyChange(params.changedFiles, fixtures.carried) &&
    keptOldFixtures.length > 0;

  if (!shouldReplayWithOldFixtures) {
    return {
      ok: evaluation.ok,
      mergeBaseSha: params.mergeBaseSha,
      headSha: params.headSha,
      testedFiles: params.testedFiles,
      carriedFiles,
      leftBehindFiles: fixtures.leftBehind,
      replayMode: "standard",
      keptOldFixtures: [],
      evaluation,
      rawStdout: runResult.stdout,
      rawStderr: runResult.stderr,
    };
  }

  const keptOldSet = new Set(keptOldFixtures);
  const remainingCarried = carriedFiles.filter((path) => !keptOldSet.has(path));
  await checkoutCommitFiles(params.worktreeDir, params.mergeBaseSha, keptOldFixtures);
  await stubMissingOldFixtureExports({
    cwd: params.cwd,
    headSha: params.headSha,
    worktreeDir: params.worktreeDir,
    keptOldFixtures,
  });
  const oldFixtureReportPath = params.reportPath.replace(/\.json$/u, "-old-fixtures.json");
  const oldFixtureRun = await runWorktreeVitest({
    worktreeDir: params.worktreeDir,
    reportPath: oldFixtureReportPath,
    testedFiles: params.testedFiles,
    ciEnv,
  });
  const oldFixtureReport = await readOptionalReport(oldFixtureReportPath);
  let oldFixtureEvaluation = evaluateOldCodeTestRun({
    testedFiles: params.testedFiles,
    exitCode: oldFixtureRun.code,
    stdout: oldFixtureRun.stdout,
    stderr: oldFixtureRun.stderr,
    report: oldFixtureReport,
    context: await buildReplayContext({
      ...params,
      tree,
      checkMissingOldFixtureExport: true,
      keptOldFixtures,
    }),
  });
  if (oldFixtureEvaluation.ok) {
    const missing = await supplyMissingOldFixtureExports({ ...params, keptOldFixtures });
    if (missing.length > 0) {
      const control = await runWorktreeVitest({
        worktreeDir: params.worktreeDir,
        reportPath: params.reportPath.replace(/\.json$/u, "-control.json"),
        testedFiles: params.testedFiles,
        ciEnv,
      });
      if (control.code === 0) {
        oldFixtureEvaluation = {
          ...oldFixtureEvaluation,
          ok: false,
          failureKind: "load_or_compile_failure",
          reason: `测试只因旧夹具缺导出而失败，不算复现——旧夹具缺导出：${missing.join("、")}。请改成只测旧夹具已有导出的行为，或把新增导出拆到新夹具里。`,
        };
      }
    }
  }
  return {
    ok: oldFixtureEvaluation.ok,
    mergeBaseSha: params.mergeBaseSha,
    headSha: params.headSha,
    testedFiles: params.testedFiles,
    carriedFiles: remainingCarried,
    leftBehindFiles: fixtures.leftBehind,
    replayMode: "old_fixtures",
    keptOldFixtures,
    evaluation: oldFixtureEvaluation,
    rawStdout: oldFixtureRun.stdout,
    rawStderr: oldFixtureRun.stderr,
  };
}

const NOTHING_MISSING = {
  roots: [],
  isMissingRepoPath: () => false,
  isNewProductModule: () => false,
  newPackages: new Set<string>(),
  isProductExport: () => false,
};

async function resolveCommit(cwd: string, ref: string): Promise<string> {
  const out = await runCommandBuffer("git", ["rev-parse", "--verify", `${ref}^{commit}`], cwd);
  return out.toString("utf8").trim();
}

/**
 * 在隔离的 merge-base git worktree 上覆写 PR 新增/修改的测试文件并运行 Vitest，验证旧代码必然失败。
 */
export async function runBugRegressionCheck(params: {
  readonly cwd: string;
  readonly mergeBaseSha: string;
  readonly headSha: string;
}): Promise<BugRegressionRunResult> {
  // `HEAD` 这类写法在旧代码工作树里指向合并基准，先在这里定成提交号。
  const headSha = await resolveCommit(params.cwd, params.headSha);
  const changedFiles = await listGitDiffChangedFiles(params.cwd, params.mergeBaseSha, headSha);
  const testedFiles = findChangedTestFiles(changedFiles);
  const helperFiles = findChangedTestHelperFiles(changedFiles);
  if (testedFiles.length === 0) {
    const evaluation = evaluateOldCodeTestRun({
      testedFiles,
      exitCode: 0,
      stdout: "",
      stderr: "",
      report: null,
      context: NOTHING_MISSING,
    });
    return {
      ok: false,
      mergeBaseSha: params.mergeBaseSha,
      headSha,
      testedFiles,
      carriedFiles: [],
      leftBehindFiles: [],
      evaluation,
      rawStdout: "",
      rawStderr: "",
    };
  }

  const tempRoot = await mkdtemp(join(tmpdir(), "orca-bug-regression-"));
  const worktreeDir = join(tempRoot, "old-worktree");
  const reportPath = join(tempRoot, "replay-report.json");
  const state = { reusedSkeleton: false };

  try {
    return await executeOldWorktreeVitest({
      cwd: params.cwd,
      mergeBaseSha: params.mergeBaseSha,
      headSha,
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
