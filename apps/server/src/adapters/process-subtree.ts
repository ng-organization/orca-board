import { runBoundedCommand, toBoundedCommandError } from "./bounded-command.ts";
import {
  inspectLinuxLocalProcess,
  listLinuxProcProcesses,
  listLinuxSubtreeProcesses,
} from "./process-subtree-linux.ts";
import {
  parsePosixPsOutput,
  type LocalProcessStatus,
  type ProcessNodeInfo,
} from "./remote-process-check.ts";

export { inspectLinuxLocalProcess };

export interface ListProcessesOptions {
  readonly rootPid?: number | null;
  readonly foregroundPid?: number | null;
}

const MAX_SUBTREE_NODES = 128;

const POSIX_SHELL_NAMES: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ash",
  "ksh",
  "csh",
  "tcsh",
]);

function normalizeCommBasename(comm: string): string {
  const parts = comm.trim().replaceAll("\\", "/").split("/");
  const base = parts[parts.length - 1] ?? "";
  return base.replace(/^-+/u, "").toLowerCase();
}

function isPossibleShellComm(comm: string | null): boolean {
  return comm !== null && POSIX_SHELL_NAMES.has(normalizeCommBasename(comm));
}

function normalizePositivePid(pid: number | null | undefined): number | null {
  return pid !== null && pid !== undefined && Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function extractSeedPids(options?: ListProcessesOptions): readonly number[] {
  const seeds: number[] = [];
  const root = normalizePositivePid(options?.rootPid);
  const fg = normalizePositivePid(options?.foregroundPid);
  if (root !== null) seeds.push(root);
  if (fg !== null && fg !== root) seeds.push(fg);
  return seeds;
}

export function isProcessCommandFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if ("killed" in err && err.killed === true) return true;
  if ("signal" in err && typeof err.signal === "string") return true;
  return "code" in err && typeof err.code === "number" && err.code !== 0;
}

export function isLocalPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw err;
  }
}

function parsePsPidPpidOutput(stdout: string): ProcessNodeInfo[] {
  const out: ProcessNodeInfo[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const parts = line.trim().split(/\s+/u);
    if (parts.length < 2) continue;
    const pid = Number.parseInt(parts[0] ?? "", 10);
    const ppid = Number.parseInt(parts[1] ?? "", 10);
    if (Number.isSafeInteger(pid) && Number.isSafeInteger(ppid)) {
      const comm = parts.length >= 3 ? parts.slice(2).join(" ") : undefined;
      out.push({ pid, ppid, startTimeTicks: null, ...(comm !== undefined ? { comm } : {}) });
    }
  }
  return out;
}

export function parsePsPidPpidStatCommOutput(stdout: string): ProcessNodeInfo[] {
  const out: ProcessNodeInfo[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const parts = trimmed.split(/\s+/u);
    if (parts.length < 3) continue;
    const pid = Number.parseInt(parts[0] ?? "", 10);
    const ppid = Number.parseInt(parts[1] ?? "", 10);
    const state = parts[2] ?? "";
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) continue;
    if (state.startsWith("Z") || state.startsWith("X") || state.startsWith("x")) continue;
    const comm = parts.length >= 4 ? parts.slice(3).join(" ") : undefined;
    out.push({ pid, ppid, startTimeTicks: null, ...(comm !== undefined ? { comm } : {}) });
  }
  return out;
}

function parsePgrepChildPids(stdout: string): readonly number[] {
  const out: number[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!/^\d+$/u.test(trimmed)) continue;
    const pid = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(pid) && pid > 0) out.push(pid);
  }
  return out;
}

async function listPsAllProcesses(): Promise<readonly ProcessNodeInfo[]> {
  const argv = ["ps", "-eo", "pid=,ppid=,comm="] as const;
  const res = await runBoundedCommand({ argv, timeoutMs: 3000, maxBufferBytes: 1024 * 1024 });
  if (!res.ok) throw toBoundedCommandError(argv, res);
  return parsePsPidPpidOutput(res.stdout);
}

async function inspectPosixBatch(pids: readonly number[]): Promise<readonly ProcessNodeInfo[]> {
  if (pids.length === 0) return [];
  const argv = ["ps", "-o", "pid=,ppid=,stat=,comm=", "-p", pids.join(",")] as const;
  const res = await runBoundedCommand({ argv, timeoutMs: 3000, maxBufferBytes: 256 * 1024 });
  if (!res.ok) {
    if (res.kind === "non_zero_exit" && res.exitCode === 1) return [];
    throw toBoundedCommandError(argv, res);
  }
  return parsePsPidPpidStatCommOutput(res.stdout);
}

async function listPosixDirectChildren(ppid: number): Promise<readonly number[]> {
  const argv = ["pgrep", "-P", String(ppid)] as const;
  const res = await runBoundedCommand({ argv, timeoutMs: 2000, maxBufferBytes: 64 * 1024 });
  if (!res.ok) {
    if (res.kind === "non_zero_exit" && res.exitCode === 1) return [];
    throw toBoundedCommandError(argv, res);
  }
  return parsePgrepChildPids(res.stdout);
}

async function collectNextPosixFrontier(
  parentPids: readonly number[],
  visited: Set<number>,
): Promise<readonly number[]> {
  const childLists = await Promise.all(parentPids.map((pid) => listPosixDirectChildren(pid)));
  const nextFrontier: number[] = [];
  for (const children of childLists) {
    for (const childPid of children) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      nextFrontier.push(childPid);
    }
  }
  return nextFrontier;
}

async function listPosixSubtreeProcesses(seeds: readonly number[]): Promise<readonly ProcessNodeInfo[]> {
  const visited = new Set<number>(seeds);
  const ordered: ProcessNodeInfo[] = [];
  let frontier: readonly number[] = [...visited];

  while (frontier.length > 0 && ordered.length < MAX_SUBTREE_NODES) {
    const nodes = await inspectPosixBatch(frontier);
    if (nodes.length === 0) break;
    const room = MAX_SUBTREE_NODES - ordered.length;
    const accepted = nodes.slice(0, room);
    ordered.push(...accepted);
    if (ordered.length >= MAX_SUBTREE_NODES) break;
    frontier = await collectNextPosixFrontier(accepted.map((n) => n.pid), visited);
  }
  return ordered;
}

function buildCoalesceKey(seeds: readonly number[]): string {
  return seeds.length === 0 ? "all" : `tree:${seeds.join(",")}`;
}

/**
 * Creates a process-list function with per-query in-flight coalescing (singleflight)
 * and subtree-only traversal when `rootPid` or `foregroundPid` is provided.
 * Never caches settled results so process-exit checks never observe stale state.
 */
export function createCoalescedProcessLister(
  isLinux: boolean,
): (options?: ListProcessesOptions) => Promise<readonly ProcessNodeInfo[]> {
  const inflight = new Map<string, Promise<readonly ProcessNodeInfo[]>>();
  return (options?: ListProcessesOptions): Promise<readonly ProcessNodeInfo[]> => {
    const seeds = extractSeedPids(options);
    const key = buildCoalesceKey(seeds);
    const existing = inflight.get(key);
    if (existing !== undefined) return existing;
    const run =
      seeds.length === 0
        ? isLinux ? listLinuxProcProcesses() : listPsAllProcesses()
        : isLinux ? listLinuxSubtreeProcesses(seeds, MAX_SUBTREE_NODES) : listPosixSubtreeProcesses(seeds);
    const task = run.finally(() => {
      if (inflight.get(key) === task) inflight.delete(key);
    });
    inflight.set(key, task);
    return task;
  };
}

function resolvePosixPsFailure(
  argv: readonly string[],
  res: Extract<Awaited<ReturnType<typeof runBoundedCommand>>, { readonly ok: false }>,
): LocalProcessStatus {
  if (res.kind === "non_zero_exit" && res.exitCode === 1) {
    return { alive: false, comm: null, argv: [] };
  }
  if (res.kind === "timeout" || res.kind === "killed") {
    return { alive: true, comm: null, argv: [] };
  }
  throw toBoundedCommandError(argv, res);
}

/**
 * Checks a single POSIX PID with minimal process spawns:
 * 1. `process.kill(pid, 0)` (0 spawns when dead).
 * 2. One `ps -o state=,comm= -p <pid>` to exclude zombies and identify the executable.
 * 3. Only spawns `ps -o args= -p <pid>` when `comm` looks like a POSIX shell.
 */
export async function inspectPosixLocalProcess(pid: number): Promise<LocalProcessStatus> {
  if (!isLocalPidAlive(pid)) {
    return { alive: false, comm: null, argv: [] };
  }
  const scArgv = ["ps", "-o", "state=,comm=", "-p", String(pid)] as const;
  const scRes = await runBoundedCommand({ argv: scArgv, timeoutMs: 2000, maxBufferBytes: 64 * 1024 });
  if (!scRes.ok) return resolvePosixPsFailure(scArgv, scRes);
  const initial = parsePosixPsOutput(scRes.stdout, "");
  if (!initial.alive || !isPossibleShellComm(initial.comm)) {
    return initial;
  }
  const argsArgv = ["ps", "-o", "args=", "-p", String(pid)] as const;
  const argsRes = await runBoundedCommand({ argv: argsArgv, timeoutMs: 2000, maxBufferBytes: 64 * 1024 });
  if (!argsRes.ok) return resolvePosixPsFailure(argsArgv, argsRes);
  return parsePosixPsOutput(scRes.stdout, argsRes.stdout);
}
