import { spawnSync } from "node:child_process";

export interface ProcessEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly stat: string;
  readonly lstart: string;
}

interface StopProcessTreeOptions {
  readonly termTimeoutMs?: number;
  readonly killTimeoutMs?: number;
  readonly pollIntervalMs?: number;
}

export interface ProcessTreeTracker {
  readonly capture: () => readonly number[];
  readonly stop: (options?: StopProcessTreeOptions) => Promise<void>;
}

const DEFAULT_TERM_TIMEOUT_MS = 1_500;
const DEFAULT_KILL_TIMEOUT_MS = 1_000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const PS_LINE_PATTERN = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/u;
const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export function pauseBriefly(ms: number): void {
  Atomics.wait(WAIT_BUFFER, 0, 0, ms);
}

export function isZombieStat(stat: string): boolean {
  return stat.startsWith("Z");
}

export function parsePsTable(stdout: string): readonly ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const line of stdout.split("\n")) {
    const match = PS_LINE_PATTERN.exec(line);
    if (match === null) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const stat = match[3] ?? "";
    const lstart = match[4] ?? "";
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0 || stat.length === 0) {
      continue;
    }
    entries.push({ pid, ppid, stat, lstart });
  }
  return entries;
}

function buildChildrenMap(entries: readonly ProcessEntry[]): Map<number, number[]> {
  const children = new Map<number, number[]>();
  for (const entry of entries) {
    const list = children.get(entry.ppid);
    if (list !== undefined) list.push(entry.pid);
    else children.set(entry.ppid, [entry.pid]);
  }
  return children;
}

function findReachablePids(
  byPid: ReadonlyMap<number, ProcessEntry>,
  childrenByParent: ReadonlyMap<number, readonly number[]>,
  seedPids: readonly number[],
): Set<number> {
  const reachable = new Set<number>();
  const queue: number[] = [];
  const enqueue = (pid: number): void => {
    const entry = byPid.get(pid);
    if (entry === undefined || isZombieStat(entry.stat) || reachable.has(pid)) return;
    reachable.add(pid);
    queue.push(pid);
  };
  for (const seed of seedPids) enqueue(seed);
  for (let i = 0; i < queue.length; i += 1) {
    const current = queue[i];
    if (current === undefined) continue;
    for (const childPid of childrenByParent.get(current) ?? []) enqueue(childPid);
  }
  return reachable;
}

/**
 * Returns `seedPids` and all of their non-zombie descendants in post-order
 * (leaves first, ancestors last) so child processes receive signals before parents.
 */
export function collectDescendantPidsPostOrder(
  table: readonly ProcessEntry[],
  seedPids: readonly number[],
): readonly number[] {
  const byPid = new Map<number, ProcessEntry>();
  for (const entry of table) byPid.set(entry.pid, entry);
  const childrenByParent = buildChildrenMap(table);
  const reachable = findReachablePids(byPid, childrenByParent, seedPids);

  const ordered: number[] = [];
  const visited = new Set<number>();
  const visit = (pid: number): void => {
    if (visited.has(pid) || !reachable.has(pid)) return;
    visited.add(pid);
    for (const childPid of childrenByParent.get(pid) ?? []) visit(childPid);
    ordered.push(pid);
  };

  for (const pid of reachable) {
    const entry = byPid.get(pid);
    if (entry === undefined || !reachable.has(entry.ppid)) visit(pid);
  }
  for (const pid of reachable) visit(pid);
  return ordered;
}

function readPsTable(): readonly ProcessEntry[] {
  const res = spawnSync("ps", ["-axo", "pid=,ppid=,stat=,lstart="], {
    encoding: "utf8",
    timeout: 3_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  });
  if (res.error !== undefined || res.status !== 0) return [];
  return parsePsTable(res.stdout);
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 0 || pid === process.pid) return;
  try {
    process.kill(pid, signal);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err.code === "ESRCH" || err.code === "EPERM")) {
      return;
    }
    throw err;
  }
}

function signalUnseenPids(pids: readonly number[], signal: NodeJS.Signals, seen?: Set<number>): void {
  for (const pid of pids) {
    if (seen !== undefined) {
      if (seen.has(pid)) continue;
      seen.add(pid);
    }
    signalPid(pid, signal);
  }
}

function waitPhase(
  capture: () => readonly number[],
  timeoutMs: number,
  pollIntervalMs: number,
  onSurvivors: (survivors: readonly number[]) => void,
): readonly number[] {
  let survivors = capture();
  onSurvivors(survivors);
  const deadline = Date.now() + timeoutMs;
  while (survivors.length > 0 && Date.now() < deadline) {
    pauseBriefly(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
    survivors = capture();
    onSurvivors(survivors);
  }
  return survivors;
}

function activeSeedPids(
  rootPid: number | undefined,
  tracked: Map<number, string>,
  byPid: ReadonlyMap<number, ProcessEntry>,
): number[] {
  const seeds: number[] = [];
  for (const [pid, expectedLstart] of tracked.entries()) {
    const entry = byPid.get(pid);
    if (entry === undefined || entry.lstart !== expectedLstart) {
      tracked.delete(pid);
      continue;
    }
    if (!isZombieStat(entry.stat)) seeds.push(pid);
  }
  if (rootPid !== undefined && rootPid > 0 && rootPid !== process.pid && !tracked.has(rootPid)) {
    const entry = byPid.get(rootPid);
    if (entry !== undefined && !isZombieStat(entry.stat)) {
      tracked.set(rootPid, entry.lstart);
      seeds.push(rootPid);
    }
  }
  return seeds;
}

/**
 * Tracks a root child process and all of its descendants (including detached
 * grandchildren in their own process groups) by `(pid, lstart)` so PID reuse
 * cannot cause unrelated processes to be signaled.
 */
export function createProcessTreeTracker(rootPid: number | undefined): ProcessTreeTracker {
  const tracked = new Map<number, string>();

  const capture = (): readonly number[] => {
    const table = readPsTable();
    if (table.length === 0) return [];
    const byPid = new Map<number, ProcessEntry>();
    for (const entry of table) byPid.set(entry.pid, entry);

    const seeds = activeSeedPids(rootPid, tracked, byPid);
    if (seeds.length === 0) return [];

    const ordered = collectDescendantPidsPostOrder(table, seeds).filter((pid) => pid !== process.pid);
    for (const pid of ordered) {
      const entry = byPid.get(pid);
      if (entry !== undefined) tracked.set(pid, entry.lstart);
    }
    return ordered;
  };

  const stop = (options: StopProcessTreeOptions = {}): Promise<void> => {
    const termTimeoutMs = options.termTimeoutMs ?? DEFAULT_TERM_TIMEOUT_MS;
    const killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

    const signaledTerm = new Set<number>();
    const afterTerm = waitPhase(capture, termTimeoutMs, pollIntervalMs, (pids) => {
      signalUnseenPids(pids, "SIGTERM", signaledTerm);
    });
    if (afterTerm.length === 0) return Promise.resolve();

    waitPhase(capture, killTimeoutMs, pollIntervalMs, (pids) => {
      signalUnseenPids(pids, "SIGKILL");
    });
    return Promise.resolve();
  };

  return { capture, stop };
}
