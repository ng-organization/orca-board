import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

export interface ProcessEntry { readonly pid: number; readonly ppid: number; readonly stat: string; readonly lstart: string; }

export interface RootProcessRef {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly kill?: ((signal?: NodeJS.Signals) => boolean) | undefined;
}

export type PsReadResult =
  | { readonly ok: true; readonly entries: readonly ProcessEntry[] }
  | { readonly ok: false; readonly error: string };

export interface ProcessTreeDeps {
  readonly readPs?: () => PsReadResult;
  readonly signalPid?: (pid: number, signal: NodeJS.Signals) => void;
  readonly warn?: (message: string) => void;
  readonly waitInterval?: (ms: number) => Promise<void>;
  readonly now?: () => number;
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

type RootState = "unseen" | "tracked" | "retired";
interface CaptureResult { readonly ok: boolean; readonly pids: readonly number[]; }

const DEFAULT_TERM_TIMEOUT_MS = 1_500;
const DEFAULT_KILL_TIMEOUT_MS = 1_000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const PS_LINE_PATTERN = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/u;

export function isZombieStat(stat: string): boolean {
  return stat.startsWith("Z");
}

function parsePsLine(line: string): ProcessEntry | null {
  const match = PS_LINE_PATTERN.exec(line);
  if (match === null) return null;
  const pid = Number(match[1]);
  const ppid = Number(match[2]);
  const stat = match[3] ?? "";
  const lstart = match[4] ?? "";
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0 || stat.length === 0) return null;
  return { pid, ppid, stat, lstart };
}

export function parsePsTable(stdout: string): readonly ProcessEntry[] {
  return stdout.split("\n").map(parsePsLine).filter((item): item is ProcessEntry => item !== null);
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

export function defaultReadPsTable(): PsReadResult {
  const res = spawnSync("ps", ["-axo", "pid=,ppid=,stat=,lstart="], {
    encoding: "utf8",
    timeout: 3_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  });
  if (res.error !== undefined) return { ok: false, error: res.error.message };
  if (res.status !== 0) {
    const detail = res.stderr.trim();
    const base = `ps exit ${String(res.status)}`;
    return { ok: false, error: detail.length > 0 ? `${base}: ${detail}` : base };
  }
  return { ok: true, entries: parsePsTable(res.stdout) };
}

function isIgnorableKillError(err: unknown): boolean {
  return err instanceof Error && "code" in err && (err.code === "ESRCH" || err.code === "EPERM");
}

function defaultSignalPid(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 0 || pid === process.pid) return;
  try { process.kill(pid, signal); } catch (err: unknown) { if (!isIgnorableKillError(err)) throw err; }
}

async function defaultWaitInterval(ms: number): Promise<void> {
  await delay(ms);
}

function defaultWarn(message: string): void { process.stderr.write(message); }
function isValidRootPid(pid: number | undefined): pid is number { return pid !== undefined && pid > 0 && pid !== process.pid; }
function isRootAlive(root: RootProcessRef): boolean { return root.exitCode === null && root.signalCode === null; }

function killRootFallback(
  root: RootProcessRef,
  signal: NodeJS.Signals,
  signalPid: (pid: number, signal: NodeJS.Signals) => void,
): void {
  if (!isValidRootPid(root.pid) || !isRootAlive(root)) return;
  if (root.kill === undefined) { signalPid(root.pid, signal); return; }
  try { root.kill(signal); } catch (err: unknown) { if (!isIgnorableKillError(err)) throw err; }
}

async function waitPhase(
  snapshot: () => CaptureResult,
  timeoutMs: number,
  pollIntervalMs: number,
  waitInterval: (ms: number) => Promise<void>,
  now: () => number,
  onSnapshot: (snap: CaptureResult) => void,
): Promise<CaptureResult> {
  let snap = snapshot();
  onSnapshot(snap);
  const deadline = now() + timeoutMs;
  while (!(snap.ok && snap.pids.length === 0) && now() < deadline) {
    await waitInterval(Math.min(pollIntervalMs, Math.max(10, deadline - now())));
    snap = snapshot();
    onSnapshot(snap);
  }
  return snap;
}

function pruneAndCollectSeeds(
  root: RootProcessRef,
  rootState: RootState,
  tracked: Map<number, string>,
  byPid: ReadonlyMap<number, ProcessEntry>,
): { readonly seeds: number[]; readonly rootState: RootState } {
  const seeds: number[] = [];
  let nextState = rootState;
  for (const [pid, expectedLstart] of tracked.entries()) {
    const entry = byPid.get(pid);
    if (entry === undefined || entry.lstart !== expectedLstart) {
      tracked.delete(pid);
      if (pid === root.pid) nextState = "retired";
      continue;
    }
    if (!isZombieStat(entry.stat)) seeds.push(pid);
  }
  if (nextState !== "unseen") return { seeds, rootState: nextState };
  if (!isValidRootPid(root.pid) || !isRootAlive(root)) return { seeds, rootState: "retired" };
  const rootEntry = byPid.get(root.pid);
  if (rootEntry !== undefined && !isZombieStat(rootEntry.stat)) {
    tracked.set(root.pid, rootEntry.lstart);
    seeds.push(root.pid);
    return { seeds, rootState: "tracked" };
  }
  return { seeds, rootState: nextState };
}

function dispatchSignals(params: {
  readonly snap: CaptureResult;
  readonly signal: NodeJS.Signals;
  readonly root: RootProcessRef;
  readonly canFallbackRoot: boolean;
  readonly signalPid: (pid: number, signal: NodeJS.Signals) => void;
  readonly seen?: Set<number> | undefined;
}): void {
  const { snap, signal, root, canFallbackRoot, signalPid, seen } = params;
  const sendOnce = (pid: number, send: () => void): void => {
    if (seen !== undefined) {
      if (seen.has(pid)) return;
      seen.add(pid);
    }
    send();
  };
  for (const pid of snap.pids) {
    if (!snap.ok && pid === root.pid) continue;
    sendOnce(pid, () => { signalPid(pid, signal); });
  }
  if (!snap.ok && canFallbackRoot && isValidRootPid(root.pid)) {
    sendOnce(root.pid, () => { killRootFallback(root, signal, signalPid); });
  }
}

/**
 * Tracks a root child process and all of its descendants (including detached
 * grandchildren in their own process groups) by `(pid, lstart)` so PID reuse
 * cannot cause unrelated processes to be signaled.
 */
export function createProcessTreeTracker(root: RootProcessRef, deps: ProcessTreeDeps = {}): ProcessTreeTracker {
  const readPs = deps.readPs ?? defaultReadPsTable;
  const signalPid = deps.signalPid ?? defaultSignalPid;
  const warn = deps.warn ?? defaultWarn;
  const waitInterval = deps.waitInterval ?? defaultWaitInterval;
  const now = deps.now ?? Date.now;

  const tracked = new Map<number, string>();
  let lastKnownPids: readonly number[] = [];
  let lastPsError: string | null = null;
  let rootState: RootState = isValidRootPid(root.pid) ? "unseen" : "retired";

  const snapshot = (): CaptureResult => {
    const result = readPs();
    if (!result.ok) {
      if (result.error !== lastPsError) warn(`[verify:ios] warning: failed to read process table: ${result.error}\n`);
      lastPsError = result.error;
      return { ok: false, pids: lastKnownPids };
    }
    lastPsError = null;
    const byPid = new Map<number, ProcessEntry>();
    for (const entry of result.entries) byPid.set(entry.pid, entry);
    const updated = pruneAndCollectSeeds(root, rootState, tracked, byPid);
    rootState = updated.rootState;
    const ordered = updated.seeds.length === 0
      ? []
      : collectDescendantPidsPostOrder(result.entries, updated.seeds).filter((pid) => pid !== process.pid);
    for (const pid of ordered) {
      const entry = byPid.get(pid);
      if (entry !== undefined) tracked.set(pid, entry.lstart);
    }
    lastKnownPids = ordered;
    return { ok: true, pids: ordered };
  };

  const stop = async (options: StopProcessTreeOptions = {}): Promise<void> => {
    const termTimeoutMs = options.termTimeoutMs ?? DEFAULT_TERM_TIMEOUT_MS;
    const killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const sendFor = (snap: CaptureResult, signal: NodeJS.Signals, seen?: Set<number>): void => {
      dispatchSignals({ snap, signal, root, canFallbackRoot: rootState !== "retired" && isRootAlive(root), signalPid, seen });
    };
    const signaledTerm = new Set<number>();
    const afterTerm = await waitPhase(snapshot, termTimeoutMs, pollIntervalMs, waitInterval, now, (snap) => {
      sendFor(snap, "SIGTERM", signaledTerm);
    });
    if (afterTerm.ok && afterTerm.pids.length === 0) return;
    await waitPhase(snapshot, killTimeoutMs, pollIntervalMs, waitInterval, now, (snap) => { sendFor(snap, "SIGKILL"); });
  };

  return { capture: () => snapshot().pids, stop };
}
