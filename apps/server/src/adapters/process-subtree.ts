import {
  runBoundedCommand,
  toBoundedCommandError,
  type BoundedCommandResult,
  type RunBoundedCommandOptions,
} from "./bounded-command.ts";
import {
  inspectLinuxLocalProcess,
  listLinuxProcProcesses,
  listLinuxSubtreeProcesses,
  type SubtreeDebugLogger,
} from "./process-subtree-linux.ts";
import {
  parsePosixPsOutput,
  type LocalProcessStatus,
  type ProcessNodeInfo,
} from "./remote-process-check.ts";

export { inspectLinuxLocalProcess };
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
  const base = parts[parts.length - 1] ?? "";
  return base.replace(/^-+/u, "").toLowerCase();
}

function isPossibleShellComm(comm: string | null): boolean {
  return comm !== null && POSIX_SHELL_NAMES.has(normalizeCommBasename(comm));
}

export function isBareShellProcessStatus(status: LocalProcessStatus): boolean {
  if (!status.alive || status.comm === null || !isPossibleShellComm(status.comm)) {
    return false;
  }
  const rest = status.argv.slice(1);
  for (const arg of rest) {
    if (/^-[A-Za-z]*c[A-Za-z]*$/u.test(arg) || arg === "/c" || arg === "/C") return false;
    if (!arg.startsWith("-")) return false;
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

async function inspectPosixBatch(
  pids: readonly number[],
  timeoutMs: number,
  runCommand: PosixSubtreeDeps["runCommand"],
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

async function listPosixDirectChildren(
  ppid: number,
  timeoutMs: number,
  runCommand: PosixSubtreeDeps["runCommand"],
): Promise<readonly number[]> {
  const argv = ["pgrep", "-P", String(ppid)] as const;
  const res = await runCommand({ argv, timeoutMs: Math.max(1, timeoutMs), maxBufferBytes: 64 * 1024 });
  if (!res.ok) {
    if (res.kind === "non_zero_exit" && res.exitCode === 1) return [];
    throw toBoundedCommandError(argv, res);
  }
  return parsePgrepChildPids(res.stdout);
}

function appendUnvisitedChildren(
  childLists: readonly (readonly number[])[],
  visited: Set<number>,
  target: number[],
): void {
  for (const children of childLists) {
    for (const childPid of children) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      target.push(childPid);
    }
  }
}

async function collectNextPosixFrontier(params: {
  readonly parentPids: readonly number[];
  readonly visited: Set<number>;
  readonly deadlineAt: number;
  readonly concurrency: number;
  readonly deps: PosixSubtreeDeps;
}): Promise<readonly number[]> {
  const nextFrontier: number[] = [];
  for (let i = 0; i < params.parentPids.length; i += params.concurrency) {
    const remainingMs = params.deadlineAt - params.deps.nowMs();
    if (remainingMs <= 0) break;
    const chunk = params.parentPids.slice(i, i + params.concurrency);
    const childLists = await Promise.all(
      chunk.map((pid) => listPosixDirectChildren(pid, remainingMs, params.deps.runCommand)),
    );
    appendUnvisitedChildren(childLists, params.visited, nextFrontier);
  }
  return nextFrontier;
}

export async function listPosixSubtreeProcesses(
  seeds: readonly number[],
  deps: PosixSubtreeDeps = { runCommand: runBoundedCommand, nowMs: () => Date.now() },
): Promise<readonly ProcessNodeInfo[]> {
  const maxNodes = deps.maxNodes ?? MAX_SUBTREE_NODES;
  const concurrency = Math.max(1, deps.pgrepConcurrency ?? PGREP_CONCURRENCY);
  const deadlineAt = deps.nowMs() + (deps.deadlineMs ?? SUBTREE_DEADLINE_MS);
  const visited = new Set<number>(seeds);
  const ordered: ProcessNodeInfo[] = [];
  let frontier: readonly number[] = [...visited];
  let truncated = false;

  while (frontier.length > 0 && ordered.length < maxNodes) {
    const remainingMs = deadlineAt - deps.nowMs();
    if (remainingMs <= 0) {
      deps.logger?.debug("process_subtree_deadline_exceeded", { collected: ordered.length, rootPids: seeds });
      break;
    }
    const nodes = await inspectPosixBatch(frontier, remainingMs, deps.runCommand);
    if (nodes.length === 0) break;
    const accepted = nodes.slice(0, maxNodes - ordered.length);
    truncated = truncated || nodes.length > accepted.length;
    ordered.push(...accepted);
    if (ordered.length >= maxNodes) break;
    frontier = await collectNextPosixFrontier({
      parentPids: accepted.map((n) => n.pid), visited, deadlineAt, concurrency, deps,
    });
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
