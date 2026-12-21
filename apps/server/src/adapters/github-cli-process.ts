import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { buildGhEnv } from "./github-cli-rules.ts";

const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 256 * 1024;
const SIGKILL_GRACE_MS = 300;
const POST_KILL_SETTLE_MS = 500;

export interface GhRawProcessResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly stdoutOverflow: boolean;
  readonly disposed: boolean;
  readonly spawnErrorCode?: string;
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

function signalPid(targetPid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(targetPid, signal);
    return true;
  } catch (err: unknown) {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    if (code === "ESRCH" || code === "EPERM") return false;
    throw err;
  }
}

function terminateChildGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) return;
  if (!signalPid(-pid, signal)) signalPid(pid, signal);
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
): void {
  child.stdout.on("data", (chunk: Buffer) => {
    if (state.stdoutOverflow) return;
    if (failOnStdoutOverflow && state.stdoutBytes + chunk.length > MAX_STDOUT_BYTES) {
      state.stdoutOverflow = true;
      terminateChildGroup(child.pid, "SIGTERM");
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
    const timers: NodeJS.Timeout[] = [];
    let settled = false;
    let killing = false;
    const scheduleTimer = (fn: () => void, ms: number): void => {
      const t = setTimeout(fn, ms);
      t.unref();
      timers.push(t);
    };
    const finish = (exitCode: number | null, spawnErrorCode?: string): void => {
      if (settled) return;
      settled = true;
      params.activeCancels?.delete(cancelOnDispose);
      for (const t of timers) clearTimeout(t);
      resolveResult(buildResult(state, exitCode, spawnErrorCode));
    };
    const killWithEscalation = (): void => {
      if (killing || settled) return;
      killing = true;
      terminateChildGroup(child.pid, "SIGTERM");
      scheduleTimer(() => {
        terminateChildGroup(child.pid, "SIGKILL");
        scheduleTimer(() => { finish(null); }, POST_KILL_SETTLE_MS);
      }, SIGKILL_GRACE_MS);
    };
    const cancelOnDispose = (): void => {
      state.disposed = true;
      killWithEscalation();
    };
    params.activeCancels?.add(cancelOnDispose);
    scheduleTimer(() => {
      state.timedOut = true;
      killWithEscalation();
    }, Math.max(1, params.timeoutMs));

    attachCollectors(child, state, params.failOnStdoutOverflow === true);
    child.on("error", (err: NodeJS.ErrnoException) => { finish(null, err.code); });
    child.on("close", (code) => { finish(code); });
  });
}
