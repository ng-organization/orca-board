import { spawn, type ChildProcess } from "node:child_process";

const DEFAULT_MAX_BUFFER_BYTES = 1024 * 1024;
const SIGKILL_GRACE_MS = 200;

export interface RunBoundedCommandOptions {
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly maxBufferBytes?: number;
}

export type BoundedCommandFailureKind =
  | "timeout"
  | "non_zero_exit"
  | "killed"
  | "overflow"
  | "spawn_error";

export type BoundedCommandResult =
  | {
      readonly ok: true;
      readonly stdout: string;
      readonly stderr: string;
      readonly exitCode: 0;
    }
  | {
      readonly ok: false;
      readonly kind: BoundedCommandFailureKind;
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stdout: string;
      readonly stderr: string;
      readonly error?: Error;
    };

export function processGroupHasMembers(pid: number | undefined): boolean {
  if (pid === undefined || pid <= 0 || process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err: unknown) {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    return code === "EPERM";
  }
}

export function sendProcessGroupSignal(
  pid: number | undefined,
  signal: NodeJS.Signals,
  groupOnly = false,
): void {
  if (pid === undefined || pid <= 0) return;
  const targets =
    process.platform === "win32" ? [pid] : groupOnly ? [-pid] : [-pid, pid];
  for (const target of targets) {
    try {
      process.kill(target, signal);
      return;
    } catch (err: unknown) {
      const code = err instanceof Error && "code" in err ? err.code : undefined;
      if (code === "ESRCH" || code === "EPERM") continue;
      throw err;
    }
  }
}

interface ChildOutputCollector {
  readonly stdoutChunks: Buffer[];
  readonly stderrChunks: Buffer[];
  stdoutBytes: number;
  stderrBytes: number;
  overflowed: boolean;
}

function collectText(chunks: readonly Buffer[]): string {
  return chunks.length === 0 ? "" : Buffer.concat(chunks).toString("utf8");
}

function scheduleBackgroundCleanup(
  child: ChildProcess,
  isExited: () => boolean,
  onSigkillTimer: (timer: NodeJS.Timeout | null) => void,
): void {
  child.stdout?.destroy();
  child.stderr?.destroy();
  sendProcessGroupSignal(child.pid, "SIGTERM");
  if (!isExited() || processGroupHasMembers(child.pid)) {
    const killTimer = setTimeout(() => {
      onSigkillTimer(null);
      if (!isExited() || processGroupHasMembers(child.pid)) {
        sendProcessGroupSignal(child.pid, "SIGKILL", isExited());
      }
    }, SIGKILL_GRACE_MS);
    killTimer.unref();
    onSigkillTimer(killTimer);
  }
  child.unref();
}

function attachStreamCollector(
  child: ChildProcess,
  collector: ChildOutputCollector,
  maxBufferBytes: number,
  isSettled: () => boolean,
  onOverflow: () => void,
): void {
  const handleChunk = (stream: "stdout" | "stderr", chunk: Buffer): void => {
    if (isSettled() || collector.overflowed) return;
    const nextBytes = (stream === "stdout" ? collector.stdoutBytes : collector.stderrBytes) + chunk.length;
    if (nextBytes > maxBufferBytes) {
      collector.overflowed = true;
      onOverflow();
      return;
    }
    if (stream === "stdout") {
      collector.stdoutChunks.push(chunk);
      collector.stdoutBytes = nextBytes;
    } else {
      collector.stderrChunks.push(chunk);
      collector.stderrBytes = nextBytes;
    }
  };
  child.stdout?.on("data", (chunk: Buffer) => {
    handleChunk("stdout", chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    handleChunk("stderr", chunk);
  });
}

function buildCloseResult(
  code: number | null,
  signal: NodeJS.Signals | null,
  collector: ChildOutputCollector,
): BoundedCommandResult {
  const stdout = collectText(collector.stdoutChunks);
  const stderr = collectText(collector.stderrChunks);
  if (code === 0 && signal === null) {
    return { ok: true, stdout, stderr, exitCode: 0 };
  }
  if (signal !== null) {
    return { ok: false, kind: "killed", exitCode: code, signal, stdout, stderr };
  }
  return { ok: false, kind: "non_zero_exit", exitCode: code, signal: null, stdout, stderr };
}

function buildSpawnErrorResult(err: unknown): BoundedCommandResult {
  return {
    ok: false,
    kind: "spawn_error",
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    error: err instanceof Error ? err : new Error(String(err)),
  };
}

function runSpawnedChild(
  child: ChildProcess,
  timeoutMs: number,
  maxBufferBytes: number,
): Promise<BoundedCommandResult> {
  return new Promise<BoundedCommandResult>((resolve) => {
    const collector: ChildOutputCollector = {
      stdoutChunks: [],
      stderrChunks: [],
      stdoutBytes: 0,
      stderrBytes: 0,
      overflowed: false,
    };
    let settled = false;
    let exited = false;
    let sigkillTimer: NodeJS.Timeout | null = null;

    const clearSigkillIfGroupGone = (): void => {
      if (sigkillTimer !== null && !processGroupHasMembers(child.pid)) {
        clearTimeout(sigkillTimer);
        sigkillTimer = null;
      }
    };
    const finish = (result: BoundedCommandResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      resolve(result);
    };
    const abortAndCleanup = (kind: "timeout" | "overflow"): void => {
      if (settled) return;
      finish({
        ok: false, kind, exitCode: null, signal: "SIGTERM",
        stdout: collectText(collector.stdoutChunks), stderr: collectText(collector.stderrChunks),
      });
      scheduleBackgroundCleanup(child, () => exited, (timer) => { sigkillTimer = timer; });
    };

    const timeoutTimer = setTimeout(() => { abortAndCleanup("timeout"); }, Math.max(1, timeoutMs));
    timeoutTimer.unref();
    attachStreamCollector(child, collector, maxBufferBytes, () => settled, () => { abortAndCleanup("overflow"); });
    child.on("exit", () => { exited = true; clearSigkillIfGroupGone(); });
    child.on("error", (err: Error) => { exited = true; clearSigkillIfGroupGone(); finish(buildSpawnErrorResult(err)); });
    child.on("close", (code, signal) => { exited = true; clearSigkillIfGroupGone(); finish(buildCloseResult(code, signal, collector)); });
  });
}

/**
 * Runs an external command directly (no shell) with a hard wall-clock timeout:
 * once `timeoutMs` expires, the returned promise resolves immediately without
 * waiting for a stubborn child process to exit, while terminating its process
 * group in the background (SIGTERM followed by SIGKILL after a short grace period).
 */
export function runBoundedCommand(
  options: RunBoundedCommandOptions,
): Promise<BoundedCommandResult> {
  const [executable, ...args] = options.argv;
  if (executable === undefined || executable.length === 0) {
    return Promise.resolve(buildSpawnErrorResult(new Error("Empty command argv")));
  }
  const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  try {
    const child = spawn(executable, args, {
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return runSpawnedChild(child, options.timeoutMs, maxBufferBytes);
  } catch (err: unknown) {
    return Promise.resolve(buildSpawnErrorResult(err));
  }
}

export function toBoundedCommandError(
  argv: readonly string[],
  result: Extract<BoundedCommandResult, { readonly ok: false }>,
): Error {
  const cmd = argv.join(" ");
  if (result.error !== undefined) {
    return result.error;
  }
  const detail = result.stderr.trim();
  const message =
    detail.length > 0 ? `Command failed (${result.kind}): ${cmd}\n${detail}` : `Command failed (${result.kind}): ${cmd}`;
  return Object.assign(new Error(message), {
    cmd,
    killed: result.kind === "timeout" || result.kind === "killed" || result.kind === "overflow",
    signal: result.signal,
    code: result.exitCode,
  });
}
