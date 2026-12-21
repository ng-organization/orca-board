import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdir } from "node:fs/promises";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { GitCommitShaSchema } from "@orca-board/contract";

const execFileAsync = promisify(execFile);

class ChildProcessExitError extends Error {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderrText: string;
  readonly diedFromCleanup: boolean;

  constructor(params: {
    readonly message: string;
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stderrText: string;
    readonly diedFromCleanup: boolean;
    readonly cause?: unknown;
  }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = "ChildProcessExitError";
    this.code = params.code;
    this.signal = params.signal;
    this.stderrText = params.stderrText;
    this.diedFromCleanup = params.diedFromCleanup;
  }
}

interface ManagedProcessHandle {
  readonly wait: Promise<void>;
  terminateForCleanup(): void;
}

function buildProcessCloseError(params: {
  readonly label: string;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderrText: string;
  readonly sentCleanupSignal: boolean;
  readonly spawnErr: Error | null;
}): ChildProcessExitError {
  const diedFromCleanup =
    params.sentCleanupSignal && (params.signal === "SIGTERM" || params.signal === "SIGKILL");
  const status = params.code !== null ? `code=${String(params.code)}` : `signal=${String(params.signal)}`;
  const detail = params.stderrText.length > 0 ? params.stderrText : (params.spawnErr?.message ?? "");
  return new ChildProcessExitError({
    message: `${params.label} 执行失败（${status}）${detail.length > 0 ? `：${detail}` : ""}`,
    code: params.code,
    signal: params.signal,
    stderrText: params.stderrText,
    diedFromCleanup,
    ...(params.spawnErr !== null ? { cause: params.spawnErr } : {}),
  });
}

function createProcessTerminator(proc: ChildProcess): {
  terminate(): void;
  clearTimer(): void;
  wasSignaled(): boolean;
} {
  let sentCleanupSignal = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
  return {
    terminate(): void {
      if (proc.exitCode !== null || proc.signalCode !== null || sentCleanupSignal) return;
      sentCleanupSignal = true;
      proc.stdin?.destroy();
      proc.kill("SIGTERM");
      forceKillTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      }, 2000);
      forceKillTimer.unref();
    },
    clearTimer(): void {
      if (forceKillTimer !== null) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
    },
    wasSignaled(): boolean {
      return sentCleanupSignal;
    },
  };
}

function buildProcessSpawnError(label: string, err: Error): ChildProcessExitError {
  return new ChildProcessExitError({
    message: `${label} 启动失败：${err.message}`,
    code: null,
    signal: null,
    stderrText: "",
    diedFromCleanup: false,
    cause: err,
  });
}

interface ManagedProcessCallbacks {
  onSuccess?(): void;
  onFailure(err: ChildProcessExitError): void;
}

function createManagedProcessHandle(
  proc: ChildProcess,
  stderr: Readable,
  label: string,
  callbacks: ManagedProcessCallbacks,
): ManagedProcessHandle {
  const chunks: Buffer[] = [];
  const terminator = createProcessTerminator(proc);
  stderr.on("data", (chunk: Buffer | string) => {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  });

  const wait = new Promise<void>((resolvePromise, rejectPromise) => {
    let spawnErr: Error | null = null;
    let settled = false;
    const fail = (err: ChildProcessExitError): void => {
      if (settled) return;
      settled = true;
      terminator.clearTimer();
      callbacks.onFailure(err);
      rejectPromise(err);
    };
    proc.once("error", (err) => {
      spawnErr = err;
      if (proc.pid === undefined) fail(buildProcessSpawnError(label, err));
    });
    proc.once("close", (code, signal) => {
      terminator.clearTimer();
      if (settled) return;
      if (code === 0 && spawnErr === null) {
        settled = true;
        callbacks.onSuccess?.();
        resolvePromise();
        return;
      }
      const stderrText = Buffer.concat(chunks).toString("utf8").trim();
      fail(buildProcessCloseError({ label, code, signal, stderrText, sentCleanupSignal: terminator.wasSignaled(), spawnErr }));
    });
  });

  return {
    wait,
    terminateForCleanup: (): void => {
      terminator.terminate();
    },
  };
}

function extractSettledError(result: PromiseSettledResult<void>): Error | null {
  if (result.status === "fulfilled") return null;
  return result.reason instanceof Error ? result.reason : new Error(String(result.reason));
}

function isInducedUpstreamPipeDeath(err: Error): boolean {
  if (!(err instanceof ChildProcessExitError)) return false;
  return (
    err.diedFromCleanup ||
    err.signal === "SIGPIPE" ||
    err.code === 141 ||
    /broken pipe|epipe/iu.test(err.stderrText)
  );
}

function isBenignTarEarlyClosePipeError(err: Error): boolean {
  return "code" in err && (err.code === "EPIPE" || err.code === "ERR_STREAM_PREMATURE_CLOSE");
}

function isCleanupExitError(err: Error): boolean {
  return err instanceof ChildProcessExitError && err.diedFromCleanup;
}

function isBenignBsdtarEarlyClose(gitErr: Error | null, tarErr: Error | null, pipeErr: Error | null): boolean {
  return (
    tarErr === null &&
    (gitErr === null || isInducedUpstreamPipeDeath(gitErr)) &&
    (pipeErr === null || isBenignTarEarlyClosePipeError(pipeErr))
  );
}

function selectArchivePipelineError(gitErr: Error | null, tarErr: Error | null, pipeErr: Error | null): Error | null {
  if (gitErr !== null && !isInducedUpstreamPipeDeath(gitErr)) return gitErr;
  if (tarErr !== null && !isCleanupExitError(tarErr)) return tarErr;
  if (isBenignBsdtarEarlyClose(gitErr, tarErr, pipeErr)) return null;
  if (pipeErr !== null && !isBenignTarEarlyClosePipeError(pipeErr)) return pipeErr;
  return tarErr ?? gitErr ?? pipeErr;
}

export async function streamGitArchiveToDirectory(repoRoot: string, commitSha: string, destDir: string): Promise<void> {
  const validSha = GitCommitShaSchema.parse(commitSha);
  await mkdir(destDir, { recursive: true });
  const gitProc = spawn("git", ["archive", "--format=tar", validSha], { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] });
  const tarProc = spawn("tar", ["-xf", "-", "-C", destDir], { stdio: ["pipe", "ignore", "pipe"] });

  let terminateGitPeer = (): void => {};
  let terminateTarPeer = (): void => {};
  let upstreamGraceTimer: ReturnType<typeof setTimeout> | null = null;
  const clearUpstreamGraceTimer = (): void => {
    if (upstreamGraceTimer !== null) {
      clearTimeout(upstreamGraceTimer);
      upstreamGraceTimer = null;
    }
  };

  const gitHandle = createManagedProcessHandle(gitProc, gitProc.stderr, `git archive ${validSha}`, {
    onSuccess: clearUpstreamGraceTimer,
    onFailure: (gitErr) => {
      clearUpstreamGraceTimer();
      if (!isInducedUpstreamPipeDeath(gitErr)) terminateTarPeer();
    },
  });
  const tarHandle = createManagedProcessHandle(tarProc, tarProc.stderr, "tar -xf", {
    onSuccess: () => {
      gitProc.stdout.destroy();
      upstreamGraceTimer = setTimeout(terminateGitPeer, 150);
      upstreamGraceTimer.unref();
    },
    onFailure: (tarErr) => {
      if (!tarErr.diedFromCleanup) terminateGitPeer();
    },
  });
  terminateGitPeer = (): void => {
    gitHandle.terminateForCleanup();
  };
  terminateTarPeer = (): void => {
    tarHandle.terminateForCleanup();
  };

  const pipeWait = pipeline(gitProc.stdout, tarProc.stdin).catch((err: unknown) => {
    gitProc.stdout.destroy();
    throw err;
  });
  const [gitRes, tarRes, pipeRes] = await Promise.allSettled([gitHandle.wait, tarHandle.wait, pipeWait]);
  clearUpstreamGraceTimer();
  const selectedErr = selectArchivePipelineError(
    extractSettledError(gitRes),
    extractSettledError(tarRes),
    extractSettledError(pipeRes),
  );
  if (selectedErr !== null) throw selectedErr;
}

export async function resolveGitCommitSha(cwd: string, refSpec: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "--verify", `${refSpec}^{commit}`], { cwd });
  return GitCommitShaSchema.parse(stdout.trim());
}

export async function readGitFileBytesAtCommit(
  cwd: string,
  commitSha: string,
  repoRelPath: string,
): Promise<Buffer | null> {
  const validSha = GitCommitShaSchema.parse(commitSha);
  try {
    const { stdout } = await execFileAsync("git", ["show", `${validSha}:${repoRelPath}`], {
      cwd,
      encoding: "buffer",
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

export async function readGitFileAtCommit(cwd: string, commitSha: string, repoRelPath: string): Promise<string | null> {
  const bytes = await readGitFileBytesAtCommit(cwd, commitSha, repoRelPath);
  return bytes === null ? null : bytes.toString("utf8");
}

export async function verifyCommitOnMainBranch(params: {
  readonly cwd: string;
  readonly commitSha: string;
  readonly mainRef?: string;
}): Promise<{ readonly ok: true; readonly mainRef: string } | { readonly ok: false; readonly reason: string }> {
  const validSha = GitCommitShaSchema.parse(params.commitSha);
  const candidates = params.mainRef !== undefined ? [params.mainRef] : ["refs/remotes/origin/main", "refs/heads/main"];
  let resolvedMainRef: string | null = null;
  for (const candidate of candidates) {
    try {
      await execFileAsync("git", ["rev-parse", "--verify", candidate], { cwd: params.cwd });
      resolvedMainRef = candidate;
      break;
    } catch (err: unknown) {
      if (!(err instanceof Error)) throw err;
    }
  }
  if (resolvedMainRef === null) {
    return { ok: false, reason: `未找到主干引用（尝试过：${candidates.join("、")}），请使用 fetch-depth: 0 检出主干。` };
  }
  try {
    await execFileAsync("git", ["merge-base", "--is-ancestor", validSha, resolvedMainRef], { cwd: params.cwd });
    return { ok: true, mainRef: resolvedMainRef };
  } catch (err: unknown) {
    if (err instanceof Error) {
      return { ok: false, reason: `提交 ${validSha} 不在主干 ${resolvedMainRef} 历史中（拒绝悬空提交或非主干分支上的标签）。` };
    }
    throw err;
  }
}
