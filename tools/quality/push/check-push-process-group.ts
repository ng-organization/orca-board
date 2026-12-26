import { setTimeout as delay } from "node:timers/promises";
import { formatUnknownError } from "../check-shared.ts";

export const TERM_WAIT_MS = 1_500;
export const KILL_WAIT_MS = 1_000;
const POLL_INTERVAL_MS = 15;
const STOP_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

export interface ProcessGroupSupervisor {
  readonly isStopping: () => boolean;
  readonly trackPgid: (pgid: number) => void;
  readonly settleFinishedPgid: (pgid: number) => Promise<void>;
  readonly dispose: () => void;
}

function isGroupGoneError(err: unknown): boolean {
  return err instanceof Error && "code" in err && (err.code === "ESRCH" || err.code === "EPERM");
}

function targetIdForGroup(pgid: number): number {
  return process.platform === "win32" ? pgid : -pgid;
}

function probeGroupAlive(pgid: number): { readonly state: "alive" | "gone" } {
  if (pgid <= 0 || pgid === process.pid) {
    return { state: "gone" };
  }
  try {
    process.kill(targetIdForGroup(pgid), 0);
    return { state: "alive" };
  } catch (err: unknown) {
    if (isGroupGoneError(err)) {
      return { state: "gone" };
    }
    throw err;
  }
}

export function sendSignalToGroup(pgid: number, signal: NodeJS.Signals): boolean {
  if (pgid <= 0 || pgid === process.pid) {
    return false;
  }
  try {
    process.kill(targetIdForGroup(pgid), signal);
    return true;
  } catch (err: unknown) {
    if (isGroupGoneError(err)) {
      return false;
    }
    throw err;
  }
}

function signalEachGroup(pgids: Iterable<number>, signal: NodeJS.Signals, errors: unknown[]): void {
  for (const pgid of pgids) {
    try {
      sendSignalToGroup(pgid, signal);
    } catch (err: unknown) {
      errors.push(err);
    }
  }
}

function filterAliveGroups(pgids: Iterable<number>, errors: unknown[]): number[] {
  const alive: number[] = [];
  for (const pgid of pgids) {
    try {
      if (probeGroupAlive(pgid).state === "alive") {
        alive.push(pgid);
      }
    } catch (err: unknown) {
      errors.push(err);
    }
  }
  return alive;
}

async function waitGroupsGone(
  pgids: Iterable<number>,
  timeoutMs: number,
  errors: unknown[],
): Promise<readonly number[]> {
  const deadline = Date.now() + timeoutMs;
  let remaining = filterAliveGroups(pgids, errors);
  while (remaining.length > 0 && Date.now() < deadline) {
    await delay(POLL_INTERVAL_MS);
    remaining = filterAliveGroups(remaining, errors);
  }
  return remaining;
}

function throwIfCleanupFailed(errors: readonly unknown[]): void {
  if (errors.length === 0) {
    return;
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  throw new AggregateError(errors, errors.map(formatUnknownError).join("；"));
}

async function terminateProcessGroups(pgids: ReadonlySet<number>): Promise<void> {
  if (pgids.size === 0) {
    return;
  }
  const errors: unknown[] = [];
  signalEachGroup(pgids, "SIGTERM", errors);
  const survivors = await waitGroupsGone(pgids, TERM_WAIT_MS, errors);
  if (survivors.length > 0) {
    signalEachGroup(survivors, "SIGKILL", errors);
    await waitGroupsGone(survivors, KILL_WAIT_MS, errors);
  }
  throwIfCleanupFailed(errors);
}

async function drainActiveGroups(activePgids: Set<number>): Promise<void> {
  const errors: unknown[] = [];
  while (activePgids.size > 0) {
    const batch = new Set(activePgids);
    for (const pgid of batch) {
      activePgids.delete(pgid);
    }
    try {
      await terminateProcessGroups(batch);
    } catch (err: unknown) {
      errors.push(err);
    }
  }
  throwIfCleanupFailed(errors);
}

async function settleOneGroup(
  activePgids: Set<number>,
  pgid: number,
  isStopping: () => boolean,
): Promise<void> {
  if (!activePgids.has(pgid) || isStopping()) {
    return;
  }
  try {
    if (probeGroupAlive(pgid).state === "alive") {
      await terminateProcessGroups(new Set([pgid]));
    }
  } finally {
    if (!isStopping()) {
      activePgids.delete(pgid);
    }
  }
}

function signalExitCode(signal: NodeJS.Signals): number {
  if (signal === "SIGINT") return 130;
  if (signal === "SIGTERM") return 143;
  if (signal === "SIGHUP") return 129;
  return 1;
}

export function createProcessGroupSupervisor(): ProcessGroupSupervisor {
  const activePgids = new Set<number>();
  let stopping = false;
  let stopTask: Promise<void> | null = null;
  const handlers = new Map<NodeJS.Signals, () => void>();

  const dispose = (): void => {
    for (const [sig, fn] of handlers.entries()) {
      process.off(sig, fn);
    }
    handlers.clear();
  };

  const handleStopSignal = (sig: NodeJS.Signals): void => {
    stopping = true;
    stopTask ??= drainActiveGroups(activePgids);
    stopTask.then(
      () => {
        dispose();
        process.exit(signalExitCode(sig));
      },
      (err: unknown) => {
        process.stderr.write(`[check-push] 清理子进程组异常：${formatUnknownError(err)}\n`);
        dispose();
        process.exit(1);
      },
    );
  };

  for (const sig of STOP_SIGNALS) {
    const listener = (): void => {
      handleStopSignal(sig);
    };
    handlers.set(sig, listener);
    process.on(sig, listener);
  }

  return {
    isStopping: () => stopping,
    trackPgid(pgid: number): void {
      if (pgid <= 0 || pgid === process.pid) return;
      activePgids.add(pgid);
      if (stopping) {
        try {
           sendSignalToGroup(pgid, "SIGTERM");
        } catch (err: unknown) {
          process.stderr.write(`[check-push] 清理子进程组异常：${formatUnknownError(err)}\n`);
        }
      }
    },
    settleFinishedPgid: (pgid: number) => settleOneGroup(activePgids, pgid, () => stopping),
    dispose,
  };
}
