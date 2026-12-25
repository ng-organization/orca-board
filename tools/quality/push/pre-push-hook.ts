import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { formatUnknownError, runCliIfMain, runCommandBuffer } from "../check-shared.ts";

const CHECK_PUSH_REL = "tools/quality/push/check-push.ts";
const AUDIT_SCRIPTS_REL = "tools/quality/audit-scripts.ts";
const TIMEOUT_EXIT_CODE = 124;
const LAUNCH_FAILURE_EXIT_CODE = 125;
/** check-push 并发跑 8 步，常规耗时约 15–45 秒；给足 3–4 倍余量，封顶 180 秒。 */
const CHECK_PUSH_TIMEOUT_MS = 180_000;
const KILL_GRACE_MS = 1_000;
const ZERO_SHA_RE = /^0+$/u;

type CheckResult =
  | { readonly kind: "allow" }
  | { readonly kind: "block"; readonly exitCode: number };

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
  readonly timeoutMs?: number;
}): Promise<ChildRunResult> {
  return new Promise<ChildRunResult>((resolvePromise) => {
    const child = spawn("node", [params.scriptPath, ...params.args], {
      cwd: params.cwd,
      stdio: ["ignore", 2, 2],
      detached: params.timeoutMs !== undefined && process.platform !== "win32",
    });

    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const finish = (result: ChildRunResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      resolvePromise(result);
    };

    if (params.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child.pid, "SIGTERM");
        killTimer = setTimeout(() => {
          killProcessGroup(child.pid, "SIGKILL");
        }, KILL_GRACE_MS);
        killTimer.unref();
      }, params.timeoutMs);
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

async function cleanupWorktree(repoRoot: string, worktreeDir: string): Promise<void> {
  try {
    await runCommandBuffer("git", ["--no-optional-locks", "worktree", "remove", "--force", worktreeDir], repoRoot);
  } catch (err: unknown) {
    process.stderr.write(`[pre-push] 清理临时工作区失败：${formatUnknownError(err)}\n`);
  }
  await rm(worktreeDir, { recursive: true, force: true });
}

function classifyCheckPushResult(result: ChildRunResult): CheckResult {
  if (result.timedOut) {
    process.stderr.write(
      `[pre-push] 推送前检查超过 ${String(CHECK_PUSH_TIMEOUT_MS / 1000)} 秒未完成，先放行，GitHub 上还会查。\n`,
    );
    return { kind: "allow" };
  }
  if (result.spawnError !== null) {
    process.stderr.write(
      `[pre-push] 推送前检查跑不起来（${formatUnknownError(result.spawnError)}），先放行，GitHub 上还会查。\n`,
    );
    return { kind: "allow" };
  }
  if (result.code === 0) return { kind: "allow" };
  if (result.code === TIMEOUT_EXIT_CODE) {
    process.stderr.write("[pre-push] 推送前检查超过时限，先放行，GitHub 上还会查。\n");
    return { kind: "allow" };
  }
  if (result.code === LAUNCH_FAILURE_EXIT_CODE) {
    process.stderr.write("[pre-push] 推送前检查跑不起来，先放行，GitHub 上还会查。\n");
    return { kind: "allow" };
  }
  return { kind: "block", exitCode: result.code ?? 1 };
}

async function checkSingleCommit(
  repoRoot: string,
  checkPushEntry: string,
  targetSha: string,
): Promise<CheckResult> {
  const worktreeState = await detectWorktreeMismatch(repoRoot, targetSha);
  if (worktreeState.kind === "mismatch") {
    const shortSha = targetSha.slice(0, 8);
    process.stderr.write(
      `[pre-push] 检测到工作目录与要推送的提交（${shortSha}）不一致：本次检查针对要推送的提交内容，不是工作目录里未提交的改动。\n`,
    );
  }

  let worktreeDir: string | undefined;
  try {
    worktreeDir = await mkdtemp(join(tmpdir(), "orca-pre-push-wt-"));
    await runCommandBuffer("git", ["--no-optional-locks", "worktree", "add", "--detach", worktreeDir, targetSha], repoRoot);
  } catch (err: unknown) {
    if (worktreeDir !== undefined) {
      await rm(worktreeDir, { recursive: true, force: true });
    }
    process.stderr.write(
      `[pre-push] 无法建立待推送提交的临时工作区（${formatUnknownError(err)}），先放行，GitHub 上还会查。\n`,
    );
    return { kind: "allow" };
  }

  try {
    const repoNodeModules = join(repoRoot, "node_modules");
    if (existsSync(repoNodeModules)) {
      await symlink(repoNodeModules, join(worktreeDir, "node_modules"), "dir");
    }
    const result = await runNodeChild({
      scriptPath: checkPushEntry,
      args: [],
      cwd: worktreeDir,
      timeoutMs: CHECK_PUSH_TIMEOUT_MS,
    });
    return classifyCheckPushResult(result);
  } finally {
    await cleanupWorktree(repoRoot, worktreeDir);
  }
}

async function runWeeklyScriptAudit(repoRoot: string, auditScript: string): Promise<void> {
  // 由 Node 直接起盘点进程并把输出接到 stderr；超时 SIGKILL 时不会出现 bash 打的 Killed 和本机完整路径。
  await runNodeChild({ scriptPath: auditScript, args: ["--weekly"], cwd: repoRoot });
}

async function runCli(): Promise<void> {
  const hooksDir = parseHooksDirArg(process.argv.slice(2));
  const toolsRepoRoot = resolve(hooksDir, "..");
  const checkPushEntry = join(toolsRepoRoot, CHECK_PUSH_REL);
  const auditScript = join(toolsRepoRoot, AUDIT_SCRIPTS_REL);
  const repoRoot = process.cwd();
  const stdinText = await readStdinText();
  const commitShas = extractCommitShasToCheck(stdinText);

  for (const sha of commitShas) {
    const outcome = await checkSingleCommit(repoRoot, checkPushEntry, sha);
    if (outcome.kind === "block") {
      process.exitCode = outcome.exitCode;
      return;
    }
  }

  await runWeeklyScriptAudit(repoRoot, auditScript);
}

runCliIfMain(import.meta.url, "推送前钩子辅助脚本", runCli);
