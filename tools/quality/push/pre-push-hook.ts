import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { formatUnknownError, runCliIfMain, runCommandBuffer } from "../check-shared.ts";
import { KILL_WAIT_MS, TERM_WAIT_MS } from "./check-push-process-group.ts";
import { linkDependencies } from "./pre-push-dependencies.ts";

const CHECK_PUSH_REL = "tools/quality/push/check-push.ts";
const AUDIT_SCRIPTS_REL = "tools/quality/audit-scripts.ts";
/** .githooks/pre-push 只认这个退出码为「查出毛病，拦下」；别的非零都是本程序自己坏了，照样放行。 */
const BLOCK_EXIT_CODE = 10;
/** check-push 并发跑 8 步，常规耗时约 15–45 秒；给足 3–4 倍余量，封顶 180 秒。 */
const CHECK_PUSH_TIMEOUT_MS = 180_000;
/** 里层 check-push 收到 SIGTERM 后还要等 TERM_WAIT_MS + KILL_WAIT_MS 清理子进程组，外层宽限要比它明显更长。 */
const KILL_GRACE_MS = TERM_WAIT_MS + KILL_WAIT_MS + 1_500;
const CANCEL_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const ZERO_SHA_RE = /^0+$/u;

type CheckResult = { readonly kind: "allow" } | { readonly kind: "block" };

interface ChildRunResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly spawnError: Error | null;
}

function parseHooksDirArg(argv: readonly string[]): string {
  const idx = argv.indexOf("--hooks-dir");
  const value = idx >= 0 ? argv[idx + 1] : undefined;
  if (value !== undefined && value.length > 0) {
    return resolve(value);
  }
  return resolve(import.meta.dirname, "../../../.githooks");
}

function readStdinText(): Promise<string> {
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    process.stdin.once("end", () => {
      resolvePromise(Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.once("error", rejectPromise);
  });
}

function readTimeoutArg(argv: readonly string[]): number {
  const idx = argv.indexOf("--check-timeout-ms");
  const value = idx >= 0 ? Number(argv[idx + 1]) : CHECK_PUSH_TIMEOUT_MS;
  return Number.isInteger(value) && value > 0 ? value : CHECK_PUSH_TIMEOUT_MS;
}

/**
 * 从附属工作目录推时 git 给钩子带 GIT_DIR 等变量，子进程带着它们在临时工作区里读到的是原工作目录的
 * HEAD 和暂存区：按跟踪文件查的步骤会查错清单。哪些变量算数现问 git。
 */
async function forgetGitRepoEnv(cwd: string): Promise<void> {
  const listed = await runCommandBuffer("git", ["rev-parse", "--local-env-vars"], cwd);
  for (const name of listed.toString("utf8").split("\n")) {
    if (name.length > 0) {
      Reflect.deleteProperty(process.env, name);
    }
  }
}

/** 推到一半按 Ctrl-C：检查单独成组、收不到终端的信号，这里接住了转过去，收完再照原信号退出。 */
function watchForCancel(): { readonly abort: AbortSignal; readonly exitBySameSignal: () => void } {
  const controller = new AbortController();
  let received: NodeJS.Signals | undefined;
  for (const signal of CANCEL_SIGNALS) {
    process.on(signal, () => {
      received = signal;
      controller.abort();
    });
  }
  return {
    abort: controller.signal,
    exitBySameSignal: () => {
      if (received === undefined) return;
      process.removeAllListeners(received);
      process.kill(process.pid, received);
    },
  };
}

function extractCommitShasToCheck(stdinText: string): readonly string[] {
  const seen = new Set<string>();
  const shas: string[] = [];
  for (const rawLine of stdinText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const parts = line.split(/\s+/u);
    const localSha = parts[1];
    const remoteRef = parts[2];
    if (localSha === undefined || remoteRef === undefined) continue;
    if (ZERO_SHA_RE.test(localSha) || remoteRef.startsWith("refs/tags/")) continue;
    if (seen.has(localSha)) continue;
    seen.add(localSha);
    shas.push(localSha);
  }
  return shas;
}

function isGroupGoneError(err: unknown): boolean {
  return err instanceof Error && "code" in err && (err.code === "ESRCH" || err.code === "EPERM");
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0 || pid === process.pid) return;
  try {
    process.kill(process.platform === "win32" ? pid : -pid, signal);
  } catch (err: unknown) {
    if (!isGroupGoneError(err)) {
      throw err;
    }
  }
}

function runNodeChild(params: {
  readonly scriptPath: string;
  readonly args: readonly string[];
  readonly cwd: string;
  /** 给了时限的子进程单独成组，超时或叫停时整组停掉。 */
  readonly limit?: { readonly timeoutMs: number; readonly cancel: AbortSignal };
}): Promise<ChildRunResult> {
  return new Promise<ChildRunResult>((resolvePromise) => {
    const child = spawn("node", [params.scriptPath, ...params.args], {
      cwd: params.cwd,
      stdio: ["ignore", 2, 2],
      detached: params.limit !== undefined && process.platform !== "win32",
    });

    let stopping = false;
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const stop = (): void => {
      if (stopping || settled) return;
      stopping = true;
      killProcessGroup(child.pid, "SIGTERM");
      killTimer = setTimeout(() => {
        killProcessGroup(child.pid, "SIGKILL");
      }, KILL_GRACE_MS);
      killTimer.unref();
    };

    const finish = (result: ChildRunResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      params.limit?.cancel.removeEventListener("abort", stop);
      resolvePromise(result);
    };

    if (params.limit !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, params.limit.timeoutMs);
      params.limit.cancel.addEventListener("abort", stop);
      if (params.limit.cancel.aborted) stop();
    }

    child.once("error", (spawnError) => {
      finish({ code: null, signal: null, timedOut, spawnError });
    });
    child.once("close", (code, signal) => {
      finish({ code, signal, timedOut, spawnError: null });
    });
  });
}

async function detectWorktreeMismatch(
  repoRoot: string,
  targetSha: string,
): Promise<{ readonly kind: "match" | "mismatch" | "unknown" }> {
  try {
    const [statusBuf, headBuf] = await Promise.all([
      runCommandBuffer("git", ["--no-optional-locks", "status", "--porcelain"], repoRoot),
      runCommandBuffer("git", ["--no-optional-locks", "rev-parse", "HEAD"], repoRoot),
    ]);
    const mismatch = statusBuf.length > 0 || headBuf.toString("utf8").trim() !== targetSha;
    return { kind: mismatch ? "mismatch" : "match" };
  } catch {
    return { kind: "unknown" };
  }
}

async function removeQuietly(target: string, label: string, recursive: boolean): Promise<void> {
  try {
    await rm(target, { recursive, force: true });
  } catch (err: unknown) {
    process.stderr.write(`[pre-push] ${label}失败：${formatUnknownError(err)}\n`);
  }
}

async function cleanupWorktree(repoRoot: string, worktreeDir: string, worktreeAdded: boolean): Promise<void> {
  let needsPrune = false;
  if (worktreeAdded) {
    try {
      await runCommandBuffer("git", ["--no-optional-locks", "worktree", "remove", "--force", worktreeDir], repoRoot);
    } catch (err: unknown) {
      needsPrune = true;
      process.stderr.write(`[pre-push] 清理临时工作区失败：${formatUnknownError(err)}\n`);
    }
  }
  await removeQuietly(worktreeDir, "删除临时工作区目录", true);
  if (needsPrune) {
    try {
      await runCommandBuffer("git", ["--no-optional-locks", "worktree", "prune"], repoRoot);
    } catch (err: unknown) {
      process.stderr.write(`[pre-push] 清理临时工作区登记失败：${formatUnknownError(err)}\n`);
    }
  }
}

function allowWithNotice(reason: string): { readonly kind: "allow" } {
  process.stderr.write(`[pre-push] ${reason}，先放行，GitHub 上还会查。\n`);
  return { kind: "allow" };
}

/** 只有检查命令落了「查出毛病」的记号才拦；超时、起不来、自己崩掉、被杀掉都算跑不起来。 */
function classifyCheckPushResult(result: ChildRunResult, foundProblems: boolean, timeoutMs: number): CheckResult {
  if (result.timedOut) {
    return allowWithNotice(`推送前检查超过 ${String(timeoutMs / 1000)} 秒未完成`);
  }
  if (result.spawnError !== null) {
    return allowWithNotice(`推送前检查跑不起来（${formatUnknownError(result.spawnError)}）`);
  }
  if (result.code === 0) return { kind: "allow" };
  if (foundProblems) return { kind: "block" };
  const how = result.signal === null ? `退出码 ${String(result.code)}` : `被信号 ${result.signal} 终止`;
  return allowWithNotice(`推送前检查没跑完（${how}）`);
}

async function checkSingleCommit(params: {
  readonly repoRoot: string;
  readonly checkPushEntry: string;
  readonly targetSha: string;
  readonly timeoutMs: number;
  readonly cancel: AbortSignal;
}): Promise<CheckResult> {
  const { repoRoot, targetSha, timeoutMs, cancel } = params;
  const worktreeState = await detectWorktreeMismatch(repoRoot, targetSha);
  if (worktreeState.kind === "mismatch") {
    const shortSha = targetSha.slice(0, 8);
    process.stderr.write(
      `[pre-push] 检测到工作目录与要推送的提交（${shortSha}）不一致：本次检查针对要推送的提交内容，不是工作目录里未提交的改动。\n`,
    );
  }

  const worktreeDir = await mkdtemp(join(tmpdir(), "orca-pre-push-wt-"));
  const verdictFile = `${worktreeDir}.verdict`;
  let worktreeAdded = false;
  try {
    await runCommandBuffer("git", ["--no-optional-locks", "worktree", "add", "--detach", worktreeDir, targetSha], repoRoot);
    worktreeAdded = true;
    await linkDependencies(repoRoot, worktreeDir);
    const result = await runNodeChild({
      scriptPath: params.checkPushEntry,
      args: ["--repo-root", worktreeDir, "--verdict-file", verdictFile],
      cwd: worktreeDir,
      limit: { timeoutMs, cancel },
    });
    return classifyCheckPushResult(result, existsSync(verdictFile), timeoutMs);
  } finally {
    await cleanupWorktree(repoRoot, worktreeDir, worktreeAdded);
    await removeQuietly(verdictFile, "删除检查结果标记文件", false);
  }
}

async function runWeeklyScriptAudit(repoRoot: string, auditScript: string): Promise<void> {
  // 由 Node 直接起盘点进程并把输出接到 stderr；超时 SIGKILL 时不会出现 bash 打的 Killed 和本机完整路径。
  await runNodeChild({ scriptPath: auditScript, args: ["--weekly"], cwd: repoRoot });
}

/** 逐个查要推的提交；查出毛病返回 false。检查这一套自己出错只说一声。 */
async function checkCommits(
  repoRoot: string,
  checkPushEntry: string,
  commitShas: readonly string[],
  cancel: AbortSignal,
): Promise<boolean> {
  const timeoutMs = readTimeoutArg(process.argv);
  for (const targetSha of commitShas) {
    if (cancel.aborted) break;
    try {
      const outcome = await checkSingleCommit({ repoRoot, checkPushEntry, targetSha, timeoutMs, cancel });
      if (outcome.kind === "block") return false;
    } catch (err: unknown) {
      allowWithNotice(`推送前检查跑不起来（${formatUnknownError(err)}）`);
    }
  }
  return true;
}

async function runCli(): Promise<void> {
  const hooksDir = parseHooksDirArg(process.argv.slice(2));
  const toolsRepoRoot = resolve(hooksDir, "..");
  const checkPushEntry = join(toolsRepoRoot, CHECK_PUSH_REL);
  const auditScript = join(toolsRepoRoot, AUDIT_SCRIPTS_REL);
  const repoRoot = process.cwd();
  const commitShas = extractCommitShasToCheck(await readStdinText());
  await forgetGitRepoEnv(repoRoot);

  const cancel = watchForCancel();
  const passed = await checkCommits(repoRoot, checkPushEntry, commitShas, cancel.abort);
  if (cancel.abort.aborted) {
    cancel.exitBySameSignal();
    return;
  }
  if (!passed) {
    process.exitCode = BLOCK_EXIT_CODE;
    return;
  }

  await runWeeklyScriptAudit(repoRoot, auditScript);
}

runCliIfMain(import.meta.url, "推送前钩子辅助脚本", runCli);
