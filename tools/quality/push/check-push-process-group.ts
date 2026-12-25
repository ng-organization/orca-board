import { setTimeout as delay } from "node:timers/promises";
import { formatUnknownError } from "../check-shared.ts";

const TERM_WAIT_MS = 1_500;
const KILL_WAIT_MS = 1_000;
const POLL_INTERVAL_MS = 15;
const STOP_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

export interface ProcessGroupSupervisor {
  readonly isStopping: () => boolean;
  readonly trackPgid: (pgid: number) => void;
  readonly settleFinishedPgid: (pgid: number) => Promise<void>;
  readonly dispose: () => void;
}

function isEsrchError(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ESRCH";
}

function targetIdForGroup(pgid: number): number {
  return process.platform === "win32" ? pgid : -pgid;
}

function probeGroupAlive(pgid: number): { readonly state: "alive" | "gone" } {
  try {
    process.kill(targetIdForGroup(pgid), 0);
    return { state: "alive" };
  } catch (err: unknown) {
    if (isEsrchError(err)) {
      return { state: "gone" };
    }
    throw err;
  }
}

function sendSignalToGroup(pgid: number, signal: NodeJS.Signals): void {
  if (pgid <= 0 || pgid === process.pid) {
    return;
  }
  try {
    process.kill(targetIdForGroup(pgid), signal);
  } catch (err: unknown) {
    if (!isEsrchError(err)) {
      throw err;
    }
  }
}

async function waitGroupsGone(pgids: ReadonlySet<number>, timeoutMs: number): Promise<readonly number[]> {
  const deadline = Date.now() + timeoutMs;
  let remaining = [...pgids].filter((pgid) => probeGroupAlive(pgid).state === "alive");
  while (remaining.length > 0 && Date.now() < deadline) {
    await delay(POLL_INTERVAL_MS);
    remaining = remaining.filter((pgid) => probeGroupAlive(pgid).state === "alive");
  }
  return remaining;
}

async function terminateProcessGroups(pgids: ReadonlySet<number>): Promise<void> {
  if (pgids.size === 0) {
    return;
  }
  for (const pgid of pgids) {
    sendSignalToGroup(pgid, "SIGTERM");
  }
  const survivors = await waitGroupsGone(pgids, TERM_WAIT_MS);
  if (survivors.length === 0) {
    return;
  }
  for (const pgid of survivors) {
    sendSignalToGroup(pgid, "SIGKILL");
  }
  await waitGroupsGone(new Set(survivors), KILL_WAIT_MS);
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
    stopTask ??= terminateProcessGroups(new Set(activePgids));
    stopTask.then(
      () => {
        activePgids.clear();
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
        sendSignalToGroup(pgid, "SIGTERM");
      }
    },
    async settleFinishedPgid(pgid: number): Promise<void> {
      if (!activePgids.has(pgid) || stopping) return;
      if (probeGroupAlive(pgid).state === "alive") {
        await terminateProcessGroups(new Set([pgid]));
      }
      activePgids.delete(pgid);
    },
    dispose,
  };
}
