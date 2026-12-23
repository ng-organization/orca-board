import {
  runBoundedCommand, toBoundedCommandError, type BoundedCommandResult, type RunBoundedCommandOptions,
} from "./bounded-command.ts";
import {
  inspectLinuxLocalProcess, listLinuxProcProcesses, listLinuxSubtreeProcesses, type SubtreeDebugLogger,
} from "./process-subtree-linux.ts";
import {
  buildProcessIndex, parsePosixPsOutput, parsePsPidPpidOutput, parsePsPidPpidStatCommOutput,
  type LocalProcessStatus, type ProcessNodeInfo,
} from "./remote-process-check.ts";

export { inspectLinuxLocalProcess, parsePsPidPpidStatCommOutput };
export type { SubtreeDebugLogger };

export interface ListProcessesOptions {
  readonly rootPid?: number | null;
  readonly foregroundPid?: number | null;
}

export interface PosixSubtreeDeps {
  readonly runCommand: (options: RunBoundedCommandOptions) => Promise<BoundedCommandResult>;
  readonly nowMs: () => number;
  readonly deadlineMs?: number;
  readonly pgrepConcurrency?: number;
  readonly maxNodes?: number;
  readonly logger?: SubtreeDebugLogger;
}

const MAX_SUBTREE_NODES = 128;
const SUBTREE_DEADLINE_MS = 3000;
const PGREP_CONCURRENCY = 8;
const POSIX_SHELL_NAMES: ReadonlySet<string> = new Set([
  "sh", "bash", "zsh", "fish", "dash", "ash", "ksh", "csh", "tcsh",
]);

function normalizeCommBasename(comm: string): string {
  const parts = comm.trim().replaceAll("\\", "/").split("/");
  return (parts[parts.length - 1] ?? "").replace(/^-+/u, "").toLowerCase();
}

export function isPossibleShellComm(comm: string | null): boolean {
  return comm !== null && POSIX_SHELL_NAMES.has(normalizeCommBasename(comm));
}

export function isBareShellProcessStatus(status: LocalProcessStatus): boolean {
  if (!status.alive || status.comm === null || !isPossibleShellComm(status.comm)) return false;
  for (const arg of status.argv.slice(1)) {
    if (/^-[A-Za-z]*c[A-Za-z]*$/u.test(arg) || arg === "/c" || arg === "/C" || !arg.startsWith("-")) return false;
  }
  return true;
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

async function inspectPosixBatch(
  pids: readonly number[], timeoutMs: number, runCommand: PosixSubtreeDeps["runCommand"],
): Promise<readonly ProcessNodeInfo[]> {
  if (pids.length === 0) return [];
  const argv = ["ps", "-o", "pid=,ppid=,stat=,comm=", "-p", pids.join(",")] as const;
  const res = await runCommand({ argv, timeoutMs: Math.max(1, timeoutMs), maxBufferBytes: 256 * 1024 });
  if (!res.ok) {
    if (res.kind === "non_zero_exit" && res.exitCode === 1) return [];
    throw toBoundedCommandError(argv, res);
  }
  return parsePsPidPpidStatCommOutput(res.stdout);
}

type PosixPsSnapshot = ReturnType<typeof buildProcessIndex>;

async function loadPosixPsSnapshot(
  timeoutMs: number, runCommand: PosixSubtreeDeps["runCommand"],
): Promise<PosixPsSnapshot> {
  const argv = ["ps", "-eo", "pid=,ppid=,stat=,comm="] as const;
  const res = await runCommand({ argv, timeoutMs: Math.max(1, timeoutMs), maxBufferBytes: 1024 * 1024 });
  if (!res.ok) {
    if (res.kind === "non_zero_exit" && res.exitCode === 1) return buildProcessIndex([]);
    throw toBoundedCommandError(argv, res);
  }
  return buildProcessIndex(parsePsPidPpidStatCommOutput(res.stdout).filter((node) => node.pid > 0));
}

async function listPosixDirectChildrenViaPgrep(
  ppid: number, timeoutMs: number, runCommand: PosixSubtreeDeps["runCommand"],
): Promise<readonly number[] | null> {
  const argv = ["pgrep", "-P", String(ppid)] as const;
  const res = await runCommand({ argv, timeoutMs: Math.max(1, timeoutMs), maxBufferBytes: 64 * 1024 });
  if (!res.ok) return null;
  const children = parsePgrepChildPids(res.stdout);
  return children.length > 0 ? children : null;
}

function appendUnvisitedChildren(
  childLists: readonly (readonly number[])[], visited: Set<number>, target: number[],
): void {
  for (const children of childLists) {
    for (const childPid of children) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      target.push(childPid);
    }
  }
}

interface PosixSubtreeWalkState {
  readonly visited: Set<number>;
  readonly deadlineAt: number;
  readonly concurrency: number;
  readonly deps: PosixSubtreeDeps;
  psSnapshot: PosixPsSnapshot | null;
}

function readSnapshotChildren(snapshot: PosixPsSnapshot, parentPids: readonly number[]): readonly (readonly number[])[] {
  return parentPids.map((pid) => (snapshot.childrenByPpid.get(pid) ?? []).map((child) => child.pid));
}

async function collectChunkChildren(
  chunk: readonly number[], remainingMs: number, walk: PosixSubtreeWalkState, target: number[],
): Promise<void> {
  if (walk.psSnapshot !== null) {
    appendUnvisitedChildren(readSnapshotChildren(walk.psSnapshot, chunk), walk.visited, target);
    return;
  }
  const pgrepResults = await Promise.all(
    chunk.map((pid) => listPosixDirectChildrenViaPgrep(pid, remainingMs, walk.deps.runCommand)),
  );
  const directHits: (readonly number[])[] = [];
  const fallbackParents: number[] = [];
  for (let idx = 0; idx < chunk.length; idx += 1) {
    const hit = pgrepResults[idx] ?? null;
    const parentPid = chunk[idx];
    if (hit !== null) directHits.push(hit);
    else if (parentPid !== undefined) fallbackParents.push(parentPid);
  }
  appendUnvisitedChildren(directHits, walk.visited, target);
  const fallbackMs = fallbackParents.length > 0 ? walk.deadlineAt - walk.deps.nowMs() : 0;
  if (fallbackMs <= 0) return;
  walk.psSnapshot ??= await loadPosixPsSnapshot(fallbackMs, walk.deps.runCommand);
  appendUnvisitedChildren(readSnapshotChildren(walk.psSnapshot, fallbackParents), walk.visited, target);
}

async function collectNextPosixFrontier(
  parentPids: readonly number[], walk: PosixSubtreeWalkState,
): Promise<readonly number[]> {
  const nextFrontier: number[] = [];
  if (walk.psSnapshot !== null) {
    appendUnvisitedChildren(readSnapshotChildren(walk.psSnapshot, parentPids), walk.visited, nextFrontier);
    return nextFrontier;
  }
  for (let i = 0; i < parentPids.length; i += walk.concurrency) {
    const remainingMs = walk.deadlineAt - walk.deps.nowMs();
    if (remainingMs <= 0) break;
    await collectChunkChildren(parentPids.slice(i, i + walk.concurrency), remainingMs, walk, nextFrontier);
  }
  return nextFrontier;
}

export async function listPosixSubtreeProcesses(
  seeds: readonly number[],
  deps: PosixSubtreeDeps = { runCommand: runBoundedCommand, nowMs: () => Date.now() },
): Promise<readonly ProcessNodeInfo[]> {
  const maxNodes = deps.maxNodes ?? MAX_SUBTREE_NODES;
  const walk: PosixSubtreeWalkState = {
    visited: new Set<number>(seeds),
    deadlineAt: deps.nowMs() + (deps.deadlineMs ?? SUBTREE_DEADLINE_MS),
    concurrency: Math.max(1, deps.pgrepConcurrency ?? PGREP_CONCURRENCY),
    deps,
    psSnapshot: null,
  };
  const ordered: ProcessNodeInfo[] = [];
  let frontier: readonly number[] = [...walk.visited];
  let truncated = false;

  while (frontier.length > 0 && ordered.length < maxNodes) {
    const remainingMs = walk.deadlineAt - deps.nowMs();
    if (remainingMs <= 0) {
      deps.logger?.debug("process_subtree_deadline_exceeded", { collected: ordered.length, rootPids: seeds });
      break;
    }
    const snapshot = walk.psSnapshot;
    const nodes = snapshot !== null
      ? frontier.flatMap((pid) => { const found = snapshot.byPid.get(pid); return found !== undefined ? [found] : []; })
      : await inspectPosixBatch(frontier, remainingMs, deps.runCommand);
    if (nodes.length === 0) break;
    const accepted = nodes.slice(0, maxNodes - ordered.length);
    truncated = truncated || nodes.length > accepted.length;
    ordered.push(...accepted);
    if (ordered.length >= maxNodes) break;
    frontier = await collectNextPosixFrontier(accepted.map((n) => n.pid), walk);
  }
  if (truncated || (ordered.length >= maxNodes && frontier.length > 0)) {
    deps.logger?.debug("process_subtree_truncated", { maxNodes, rootPids: seeds, platform: "posix" });
  }
  return ordered;
}

function buildCoalesceKey(seeds: readonly number[]): string {
  return seeds.length === 0 ? "all" : `tree:${seeds.join(",")}`;
}

export function createCoalescedProcessLister(
  isLinux: boolean,
  logger?: SubtreeDebugLogger,
): (options?: ListProcessesOptions) => Promise<readonly ProcessNodeInfo[]> {
  const inflight = new Map<string, Promise<readonly ProcessNodeInfo[]>>();
  const posixDeps: PosixSubtreeDeps = {
    runCommand: runBoundedCommand,
    nowMs: () => Date.now(),
    ...(logger !== undefined ? { logger } : {}),
  };
  const linuxDeps = logger !== undefined ? { logger } : undefined;
  return (options?: ListProcessesOptions): Promise<readonly ProcessNodeInfo[]> => {
    const seeds = extractSeedPids(options);
    const key = buildCoalesceKey(seeds);
    const existing = inflight.get(key);
    if (existing !== undefined) return existing;
    const run =
      seeds.length === 0
        ? isLinux ? listLinuxProcProcesses() : listPsAllProcesses()
        : isLinux ? listLinuxSubtreeProcesses(seeds, MAX_SUBTREE_NODES, linuxDeps) : listPosixSubtreeProcesses(seeds, posixDeps);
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
  if (res.kind === "non_zero_exit" && res.exitCode === 1) return { alive: false, comm: null, argv: [] };
  if (res.kind === "timeout" || res.kind === "killed") return { alive: true, comm: null, argv: [] };
  throw toBoundedCommandError(argv, res);
}

export async function inspectPosixLocalProcess(pid: number): Promise<LocalProcessStatus> {
  if (!isLocalPidAlive(pid)) return { alive: false, comm: null, argv: [] };
  const scArgv = ["ps", "-o", "state=,comm=", "-p", String(pid)] as const;
  const scRes = await runBoundedCommand({ argv: scArgv, timeoutMs: 2000, maxBufferBytes: 64 * 1024 });
  if (!scRes.ok) return resolvePosixPsFailure(scArgv, scRes);
  const initial = parsePosixPsOutput(scRes.stdout, "");
  if (!initial.alive || !isPossibleShellComm(initial.comm)) return initial;
  const argsArgv = ["ps", "-o", "args=", "-p", String(pid)] as const;
  const argsRes = await runBoundedCommand({ argv: argsArgv, timeoutMs: 2000, maxBufferBytes: 64 * 1024 });
  if (!argsRes.ok) return resolvePosixPsFailure(argsArgv, argsRes);
  return parsePosixPsOutput(scRes.stdout, argsRes.stdout);
}
