import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { buildGhEnv } from "./github-cli-rules.ts";

const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 256 * 1024;
const SIGKILL_GRACE_MS = 300;
const POST_KILL_SETTLE_MS = 500;
const GROUP_DRAIN_POLL_MS = 10;

export interface GhRawProcessResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly stdoutOverflow: boolean;
  readonly disposed: boolean;
  readonly spawnErrorCode?: string;
}

export interface GhTerminationControllerDeps {
  readonly pid: number | undefined;
  readonly signalGroup: (pid: number | undefined, signal: NodeJS.Signals, leaderExited: boolean) => void;
  readonly isGroupAlive: (pid: number | undefined) => boolean;
  readonly destroyStreams: () => void;
  readonly onSettle: (exitCode: number | null, spawnErrorCode?: string) => void;
  readonly sigkillGraceMs?: number;
  readonly postKillSettleMs?: number;
  readonly groupDrainPollMs?: number;
}

export interface GhTerminationController {
  readonly armTimeout: (timeoutMs: number, onTimeout: () => void) => void;
  readonly escalate: () => void;
  readonly handleExit: () => void;
  readonly handleClose: (exitCode: number | null) => void;
  readonly handleError: (spawnErrorCode?: string) => void;
}

interface GhRawState {
  readonly stdoutChunks: Buffer[];
  readonly stderrChunks: Buffer[];
  stdoutBytes: number;
  stderrBytes: number;
  stdoutOverflow: boolean;
  timedOut: boolean;
  disposed: boolean;
}

function getErrnoCode(err: unknown): string | undefined {
  return err instanceof Error && "code" in err && typeof err.code === "string"
    ? err.code
    : undefined;
}

function signalPid(targetPid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(targetPid, signal);
    return true;
  } catch (err: unknown) {
    const code = getErrnoCode(err);
    if (code === "ESRCH" || code === "EPERM") return false;
    throw err;
  }
}

function isProcessGroupAlive(pid: number | undefined): boolean {
  if (pid === undefined || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err: unknown) {
    const code = getErrnoCode(err);
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw err;
  }
}

function signalProcessGroup(
  pid: number | undefined,
  signal: NodeJS.Signals,
  leaderExited: boolean,
): void {
  if (pid === undefined || pid <= 0) return;
  if (signalPid(-pid, signal)) return;
  if (!leaderExited) {
    signalPid(pid, signal);
  }
}

interface TerminationTimers {
  timeout: NodeJS.Timeout | null;
  sigkill: NodeJS.Timeout | null;
  drainPoll: NodeJS.Timeout | null;
  postKillDeadline: NodeJS.Timeout | null;
}

function clearTerminationTimers(timers: TerminationTimers): void {
  if (timers.timeout !== null) { clearTimeout(timers.timeout); timers.timeout = null; }
  if (timers.sigkill !== null) { clearTimeout(timers.sigkill); timers.sigkill = null; }
  if (timers.drainPoll !== null) { clearInterval(timers.drainPoll); timers.drainPoll = null; }
  if (timers.postKillDeadline !== null) { clearTimeout(timers.postKillDeadline); timers.postKillDeadline = null; }
}

interface TerminationRuntime {
  settled: boolean;
  killing: boolean;
  leaderExited: boolean;
  childClosed: boolean;
  pendingExitCode: number | null;
  readonly timers: TerminationTimers;
}

function createTerminationRuntime(): TerminationRuntime {
  return {
    settled: false,
    killing: false,
    leaderExited: false,
    childClosed: false,
    pendingExitCode: null,
    timers: { timeout: null, sigkill: null, drainPoll: null, postKillDeadline: null },
  };
}

function settleRuntime(
  rt: TerminationRuntime,
  deps: GhTerminationControllerDeps,
  exitCode: number | null,
  spawnErrorCode?: string,
): void {
  if (rt.settled) return;
  rt.settled = true;
  clearTerminationTimers(rt.timers);
  deps.onSettle(exitCode, spawnErrorCode);
}

function trySettleClosedRuntime(
  rt: TerminationRuntime,
  deps: GhTerminationControllerDeps,
): boolean {
  if (rt.settled || !rt.childClosed) return false;
  if (!rt.killing || !deps.isGroupAlive(deps.pid)) {
    settleRuntime(rt, deps, rt.pendingExitCode);
    return true;
  }
  return false;
}

export function createGhTerminationController(
  deps: GhTerminationControllerDeps,
): GhTerminationController {
  const sigkillGraceMs = deps.sigkillGraceMs ?? SIGKILL_GRACE_MS;
  const postKillSettleMs = deps.postKillSettleMs ?? POST_KILL_SETTLE_MS;
  const groupDrainPollMs = deps.groupDrainPollMs ?? GROUP_DRAIN_POLL_MS;
  const rt = createTerminationRuntime();
  const ensureDrainPoll = (): void => {
    if (rt.settled || rt.timers.drainPoll !== null) return;
    rt.timers.drainPoll = setInterval(() => { trySettleClosedRuntime(rt, deps); }, groupDrainPollMs);
  };
  const onSigkillGraceElapsed = (): void => {
    rt.timers.sigkill = null;
    if (rt.settled) return;
    deps.signalGroup(deps.pid, "SIGKILL", rt.leaderExited);
    if (trySettleClosedRuntime(rt, deps)) return;
    if (rt.childClosed) ensureDrainPoll();
    rt.timers.postKillDeadline = setTimeout(() => {
      rt.timers.postKillDeadline = null;
      deps.destroyStreams();
      settleRuntime(rt, deps, rt.pendingExitCode);
    }, postKillSettleMs);
  };
  const escalate = (): void => {
    if (rt.killing || rt.settled) return;
    rt.killing = true;
    if (rt.timers.timeout !== null) { clearTimeout(rt.timers.timeout); rt.timers.timeout = null; }
    deps.signalGroup(deps.pid, "SIGTERM", rt.leaderExited);
    rt.timers.sigkill = setTimeout(onSigkillGraceElapsed, sigkillGraceMs);
  };
  return {
    armTimeout: (timeoutMs, onTimeout) => {
      if (rt.settled || rt.killing) return;
      rt.timers.timeout = setTimeout(() => {
        rt.timers.timeout = null;
        if (rt.settled || rt.killing) return;
        onTimeout();
        escalate();
      }, Math.max(1, timeoutMs));
      rt.timers.timeout.unref();
    },
    escalate,
    handleExit: () => { rt.leaderExited = true; },
    handleClose: (exitCode) => {
      rt.leaderExited = true;
      rt.childClosed = true;
      rt.pendingExitCode = exitCode;
      if (!trySettleClosedRuntime(rt, deps)) ensureDrainPoll();
    },
    handleError: (spawnErrorCode) => { settleRuntime(rt, deps, null, spawnErrorCode); },
  };
}

function appendBounded(chunks: Buffer[], chunk: Buffer, current: number, max: number): number {
  const remaining = max - current;
  if (remaining <= 0) return current;
  const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
  chunks.push(slice);
  return current + slice.length;
}

function attachCollectors(
  child: ChildProcessByStdio<null, Readable, Readable>,
  state: GhRawState,
  failOnStdoutOverflow: boolean,
  onOverflow: () => void,
): void {
  child.stdout.on("data", (chunk: Buffer) => {
    if (state.stdoutOverflow) return;
    if (failOnStdoutOverflow && state.stdoutBytes + chunk.length > MAX_STDOUT_BYTES) {
      state.stdoutOverflow = true;
      onOverflow();
      return;
    }
    state.stdoutBytes = appendBounded(state.stdoutChunks, chunk, state.stdoutBytes, MAX_STDOUT_BYTES);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    state.stderrBytes = appendBounded(state.stderrChunks, chunk, state.stderrBytes, MAX_STDERR_BYTES);
  });
}

function buildResult(state: GhRawState, exitCode: number | null, spawnErrorCode?: string): GhRawProcessResult {
  return {
    exitCode,
    stdout: Buffer.concat(state.stdoutChunks).toString("utf8"),
    stderr: Buffer.concat(state.stderrChunks).toString("utf8"),
    timedOut: state.timedOut,
    stdoutOverflow: state.stdoutOverflow,
    disposed: state.disposed,
    ...(spawnErrorCode === undefined ? {} : { spawnErrorCode }),
  };
}

function createInitialState(): GhRawState {
  return {
    stdoutChunks: [],
    stderrChunks: [],
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutOverflow: false,
    timedOut: false,
    disposed: false,
  };
}

export function runGhRawProcess(params: {
  readonly ghCommand: string;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly activeCancels?: Set<() => void>;
  readonly failOnStdoutOverflow?: boolean;
}): Promise<GhRawProcessResult> {
  return new Promise((resolveResult) => {
    const child = spawn(params.ghCommand, [...params.argv], {
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildGhEnv(),
    });
    const state = createInitialState();
    const cancelOnDispose = (): void => {
      state.disposed = true;
      controller.escalate();
    };
    const controller = createGhTerminationController({
      pid: child.pid,
      signalGroup: signalProcessGroup,
      isGroupAlive: isProcessGroupAlive,
      destroyStreams: () => {
        child.stdout.destroy();
        child.stderr.destroy();
      },
      onSettle: (exitCode, spawnErrorCode) => {
        params.activeCancels?.delete(cancelOnDispose);
        resolveResult(buildResult(state, exitCode, spawnErrorCode));
      },
    });
    params.activeCancels?.add(cancelOnDispose);
    controller.armTimeout(params.timeoutMs, () => {
      state.timedOut = true;
    });

    attachCollectors(child, state, params.failOnStdoutOverflow === true, () => {
      controller.escalate();
    });
    child.on("error", (err: NodeJS.ErrnoException) => { controller.handleError(err.code); });
    child.on("exit", () => { controller.handleExit(); });
    child.on("close", (code) => { controller.handleClose(code); });
  });
}
