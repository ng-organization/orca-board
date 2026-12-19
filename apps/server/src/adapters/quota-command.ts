import { spawn } from "node:child_process";
import { buildScrubbedSubprocessEnv } from "./paths.ts";

const DEFAULT_QUOTA_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const QUOTA_SIGKILL_GRACE_MS = 300;
const QUOTA_POST_KILL_SETTLE_MS = 500;

type QuotaCommandFailureReason = "command_not_found" | "timeout" | "command_failed";

interface QuotaCommandSuccess {
  readonly ok: true;
  readonly stdout: string;
  readonly stdoutBytes: number;
  readonly exitCode: 0;
  readonly elapsedMs: number;
}

interface QuotaCommandFailure {
  readonly ok: false;
  readonly reason: QuotaCommandFailureReason;
  readonly exitCode: number | null;
  readonly stdoutBytes: number;
  readonly elapsedMs: number;
  readonly errorCategory: string;
}

export type QuotaCommandResult = QuotaCommandSuccess | QuotaCommandFailure;

export interface RunQuotaCommandOptions {
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly maxStdoutBytes?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly activeCancels?: Set<() => void>;
}

interface QuotaRunTracker {
  readonly chunks: Buffer[];
  stdoutBytes: number;
  overflow: boolean;
  timedOut: boolean;
  disposed: boolean;
}

function processGroupHasMembers(pid: number | undefined): boolean {
  if (pid === undefined || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err: unknown) {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    return code === "EPERM";
  }
}

function sendGroupSignal(
  pid: number | undefined,
  signal: NodeJS.Signals,
  groupOnly = false,
): void {
  if (pid === undefined || pid <= 0) return;
  const targets = groupOnly ? [-pid] : [-pid, pid];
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

function buildFailureResult(
  reason: QuotaCommandFailureReason,
  errorCategory: string,
  exitCode: number | null,
  stdoutBytes: number,
  startedMs: number,
): QuotaCommandFailure {
  return {
    ok: false,
    reason,
    exitCode,
    stdoutBytes,
    elapsedMs: Math.max(0, Date.now() - startedMs),
    errorCategory,
  };
}

function resolveCloseOutcome(
  tracker: QuotaRunTracker,
  exitCode: number | null,
  startedMs: number,
): QuotaCommandResult {
  if (tracker.disposed) {
    return buildFailureResult("command_failed", "disposed", exitCode, tracker.stdoutBytes, startedMs);
  }
  if (tracker.timedOut) {
    return buildFailureResult("timeout", "timeout", exitCode, tracker.stdoutBytes, startedMs);
  }
  if (tracker.overflow) {
    return buildFailureResult("command_failed", "stdout_overflow", exitCode, tracker.stdoutBytes, startedMs);
  }
  if (exitCode !== 0) {
    return buildFailureResult("command_failed", "non_zero_exit", exitCode, tracker.stdoutBytes, startedMs);
  }
  const stdout = Buffer.concat(tracker.chunks).toString("utf8");
  return {
    ok: true,
    stdout,
    stdoutBytes: tracker.stdoutBytes,
    exitCode: 0,
    elapsedMs: Math.max(0, Date.now() - startedMs),
  };
}

function buildSpawnFailure(err: unknown, startedMs: number): QuotaCommandFailure {
  const code = err instanceof Error && "code" in err ? err.code : undefined;
  if (code === "ENOENT") {
    return buildFailureResult("command_not_found", "enoent", null, 0, startedMs);
  }
  return buildFailureResult("command_failed", "spawn_error", null, 0, startedMs);
}

function trySpawnQuotaChild(
  executable: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
  startedMs: number,
): { readonly ok: true; readonly child: ReturnType<typeof spawn> } | { readonly ok: false; readonly failure: QuotaCommandFailure } {
  try {
    return {
      ok: true,
      child: spawn(executable, args, {
        shell: false,
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
        env,
      }),
    };
  } catch (err: unknown) {
    return { ok: false, failure: buildSpawnFailure(err, startedMs) };
  }
}

function attachStdoutTracker(params: {
  readonly child: ReturnType<typeof spawn>;
  readonly tracker: QuotaRunTracker;
  readonly maxStdoutBytes: number;
  readonly isSettled: () => boolean;
  readonly onOverflow: () => void;
}): void {
  const { child, tracker, maxStdoutBytes, isSettled, onOverflow } = params;
  child.stdout?.on("data", (chunk: Buffer) => {
    if (tracker.overflow || isSettled()) return;
    if (tracker.stdoutBytes + chunk.length > maxStdoutBytes) {
      tracker.overflow = true;
      onOverflow();
      return;
    }
    tracker.chunks.push(chunk);
    tracker.stdoutBytes += chunk.length;
  });
}

interface QuotaTerminationController {
  readonly isSettled: () => boolean;
  readonly complete: (result: QuotaCommandResult) => void;
  readonly escalate: (fallback: QuotaCommandFailure) => void;
  readonly handleClose: (outcome: QuotaCommandResult) => void;
  readonly armTimeout: (timeoutMs: number, onTimeout: () => QuotaCommandFailure) => void;
}

function createTerminationController(params: {
  readonly pid: number | undefined;
  readonly onDisposeCleanup: () => void;
  readonly resolveResult: (result: QuotaCommandResult) => void;
}): QuotaTerminationController {
  const { pid, onDisposeCleanup, resolveResult } = params;
  const timers: NodeJS.Timeout[] = [];
  let sigkillTimer: NodeJS.Timeout | null = null;
  let pendingCloseResult: QuotaCommandResult | null = null;
  let childClosed = false;
  let settled = false;
  let killing = false;
  let sigkillSent = false;

  const clearTimerList = (): void => {
    for (const timer of timers) clearTimeout(timer);
    timers.length = 0;
  };
  const complete = (result: QuotaCommandResult): void => {
    if (settled) return;
    settled = true;
    onDisposeCleanup();
    clearTimerList();
    if (sigkillTimer !== null && (!killing || sigkillSent || !processGroupHasMembers(pid))) {
      clearTimeout(sigkillTimer);
      sigkillTimer = null;
    }
    resolveResult(result);
  };
  const escalate = (fallback: QuotaCommandFailure): void => {
    if (killing || settled) return;
    killing = true;
    clearTimerList();
    sendGroupSignal(pid, "SIGTERM");
    sigkillTimer = setTimeout(() => {
      sigkillTimer = null;
      sigkillSent = true;
      sendGroupSignal(pid, "SIGKILL", childClosed);
      if (pendingCloseResult !== null) { complete(pendingCloseResult); return; }
      const settle = setTimeout(() => { complete(fallback); }, QUOTA_POST_KILL_SETTLE_MS);
      settle.unref();
      timers.push(settle);
    }, QUOTA_SIGKILL_GRACE_MS);
    sigkillTimer.unref();
  };
  return {
    isSettled: () => settled,
    complete,
    escalate,
    handleClose: (outcome) => {
      childClosed = true;
      if (killing && !sigkillSent && processGroupHasMembers(pid)) { pendingCloseResult = outcome; return; }
      complete(outcome);
    },
    armTimeout: (timeoutMs, onTimeout) => {
      const timeout = setTimeout(() => { escalate(onTimeout()); }, Math.max(1, timeoutMs));
      timeout.unref();
      timers.push(timeout);
    },
  };
}

function attachQuotaExecution(params: {
  readonly child: ReturnType<typeof spawn>;
  readonly options: RunQuotaCommandOptions;
  readonly maxStdoutBytes: number;
  readonly startedMs: number;
  readonly resolveResult: (result: QuotaCommandResult) => void;
}): void {
  const { child, options, maxStdoutBytes, startedMs, resolveResult } = params;
  const tracker: QuotaRunTracker = { chunks: [], stdoutBytes: 0, overflow: false, timedOut: false, disposed: false };
  const cancelForDispose = (): void => {
    tracker.disposed = true;
    controller.escalate(buildFailureResult("command_failed", "disposed", null, tracker.stdoutBytes, startedMs));
  };
  const controller = createTerminationController({
    pid: child.pid,
    onDisposeCleanup: () => { options.activeCancels?.delete(cancelForDispose); },
    resolveResult,
  });

  options.activeCancels?.add(cancelForDispose);
  controller.armTimeout(options.timeoutMs, () => {
    tracker.timedOut = true;
    return buildFailureResult("timeout", "timeout", null, tracker.stdoutBytes, startedMs);
  });
  attachStdoutTracker({
    child,
    tracker,
    maxStdoutBytes,
    isSettled: controller.isSettled,
    onOverflow: () => {
      controller.escalate(buildFailureResult("command_failed", "stdout_overflow", null, tracker.stdoutBytes, startedMs));
    },
  });
  child.on("error", (err: NodeJS.ErrnoException) => { controller.complete(buildSpawnFailure(err, startedMs)); });
  child.on("close", (code) => { controller.handleClose(resolveCloseOutcome(tracker, code, startedMs)); });
}

/**
 * Executes a configured quota command directly without a shell using a scrubbed
 * environment, ignores stderr entirely, bounds stdout size, and terminates the
 * full child process group on timeout, overflow, or shutdown.
 */
export function runQuotaCommand(options: RunQuotaCommandOptions): Promise<QuotaCommandResult> {
  const startedMs = Date.now();
  const [executable, ...args] = options.argv;
  if (executable === undefined || executable.length === 0) {
    return Promise.resolve(buildFailureResult("command_not_found", "empty_argv", null, 0, startedMs));
  }
  const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_QUOTA_MAX_STDOUT_BYTES;
  const spawned = trySpawnQuotaChild(executable, args, buildScrubbedSubprocessEnv(options.env ?? process.env), startedMs);
  if (!spawned.ok) {
    return Promise.resolve(spawned.failure);
  }
  return new Promise((resolveResult) => {
    attachQuotaExecution({ child: spawned.child, options, maxStdoutBytes, startedMs, resolveResult });
  });
}
