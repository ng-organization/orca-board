import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runBoundedCommand, toBoundedCommandError } from "./bounded-command.ts";
import { readLinuxCmdline, scanLinuxProcStats } from "./process-subtree-linux.ts";
import { collectDescendantProcessNodes } from "./process-tree.ts";
import { parseLinuxProcStatWithState, parsePosixPsOutput, parsePsPidPpidStatCommOutput, type ProcessNodeInfo } from "./remote-process-check.ts";

/** A process plus the CPU time it has used since it started. */
export interface ProcessCpuNode extends ProcessNodeInfo {
  readonly cpuMs: number;
  /** CPU time of children that have exited and been reaped; null where the system does not report it. */
  readonly exitedChildrenCpuMs: number | null;
  /** Exited but not reaped yet: still holds its CPU time, but is no longer running. */
  readonly exited: boolean;
}

/** `argv` may hold private arguments: use it for matching only, never log or return it. */
export interface TreeProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly argv: readonly string[];
}

export interface ProcessTreeRoot {
  readonly rootPid: number | null;
  readonly foregroundPid: number | null;
}

export interface ProcessTreeCpuReading {
  /** True only when the tree was measured using CPU right now; an unreadable tree is never active. */
  readonly active: boolean;
  /** Never empty: the measurement, or why there is none. */
  readonly summary: string;
  /** Running processes of the tree; `argv` is empty when it could not be read. */
  readonly processes: readonly TreeProcess[];
}

export interface ProcessTreeCpuProbe {
  /** One reading per root, in order. Never rejects: failures are described in the readings. */
  readonly sample: (roots: readonly ProcessTreeRoot[]) => Promise<readonly ProcessTreeCpuReading[]>;
}

export interface ProcessTreeCpuProbeDeps {
  /** Whole process table in one read. */
  readonly readTable: () => Promise<readonly ProcessCpuNode[]>;
  /** Command lines of the given processes in one read; unreadable ones may be left out. */
  readonly readArgv: (pids: readonly number[]) => Promise<ReadonlyMap<number, readonly string[]>>;
  readonly wait: (ms: number) => Promise<unknown>;
  readonly monotonicNowMs: () => number;
}

const SAMPLE_WINDOW_MS = 1_000;
/**
 * Share of one core used by the whole tree. Measured on real sessions over 1 s windows: idle or
 * spinner-only claude/agy trees stay at 0-6%, trees running tests at 92-848%.
 */
const ACTIVE_CPU_PERCENT = 10;
/** Linux reports process times to userspace in USER_HZ, fixed at 100 on every supported architecture. */
const LINUX_MS_PER_TICK = 10;
/** Positions after the command name in `/proc/<pid>/stat`; stime and cstime directly follow. */
const UTIME_FIELD = 11;
const CUTIME_FIELD = 13;
const PS_TIMEOUT_MS = 3_000;
const PS_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const PS_CPU_TIME_PATTERN = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:[.,]\d+)?)$/u;

export function parseLinuxProcStatCpu(raw: string): ProcessCpuNode | null {
  const parsed = parseLinuxProcStatWithState(raw);
  if (parsed === null || parsed.state === "X" || parsed.state === "x") return null;
  const { state, ...node } = parsed;
  const fields = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/u);
  const sumMs = (first: number): number =>
    (Number.parseInt(fields[first] ?? "", 10) + Number.parseInt(fields[first + 1] ?? "", 10)) * LINUX_MS_PER_TICK;
  const cpuMs = sumMs(UTIME_FIELD);
  const exitedChildrenCpuMs = sumMs(CUTIME_FIELD);
  if (!Number.isSafeInteger(cpuMs) || !Number.isSafeInteger(exitedChildrenCpuMs)) return null;
  return { ...node, cpuMs, exitedChildrenCpuMs, exited: state === "Z" };
}

/** Parses `ps` CPU time, `[[dd-]hh:]mm:ss[.ff]`. */
function parsePsCpuTimeMs(raw: string): number | null {
  const match = PS_CPU_TIME_PATTERN.exec(raw);
  if (match === null) return null;
  const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = match;
  const wholeMinutes = (Number(days) * 24 + Number(hours)) * 60 + Number(minutes);
  return Math.round((wholeMinutes * 60 + Number(seconds.replace(",", "."))) * 1_000);
}

/** Parses `ps -axo pid=,ppid=,stat=,time=,comm=`. */
export function parsePsCpuTable(stdout: string): readonly ProcessCpuNode[] {
  return parsePsPidPpidStatCommOutput(stdout).flatMap((node) => {
    const [time = "", ...command] = (node.comm ?? "").split(" ");
    const cpuMs = parsePsCpuTimeMs(time);
    return cpuMs === null ? [] : [{ ...node, comm: command.join(" "), cpuMs, exitedChildrenCpuMs: null, exited: false }];
  });
}

async function runPs(args: readonly string[]): Promise<string> {
  const argv = ["ps", ...args];
  const res = await runBoundedCommand({ argv, timeoutMs: PS_TIMEOUT_MS, maxBufferBytes: PS_MAX_BUFFER_BYTES });
  if (!res.ok) throw toBoundedCommandError(argv, res);
  return res.stdout;
}

/** Parses `ps -axww -o pid=,args=`. */
export function parsePsArgvTable(stdout: string): ReadonlyMap<number, readonly string[]> {
  return new Map(stdout.split(/\r?\n/u).flatMap((line) => {
    const match = /^\s*(\d+)\s+(\S.*)$/u.exec(line);
    return match === null ? [] : [[Number(match[1]), parsePosixPsOutput("S", match[2] ?? "").argv] as const];
  }));
}

async function readLinuxArgv(pids: readonly number[]): Promise<ReadonlyMap<number, readonly string[]>> {
  return new Map(await Promise.all(pids.map(async (pid) => [pid, await readLinuxCmdline(pid)] as const)));
}

const DEFAULT_DEPS: ProcessTreeCpuProbeDeps = {
  readTable: async () => process.platform === "linux"
    ? scanLinuxProcStats(parseLinuxProcStatCpu)
    : parsePsCpuTable(await runPs(["-axo", "pid=,ppid=,stat=,time=,comm="])),
  readArgv: async (pids) => process.platform === "linux"
    ? readLinuxArgv(pids)
    : parsePsArgvTable(await runPs(["-axww", "-o", "pid=,args="])),
  wait: (ms) => delay(ms),
  monotonicNowMs: () => performance.now(),
};

type CpuTable = ReadonlyMap<number, ProcessCpuNode>;

/** Guards against a pid that was reused inside the window. */
function isSameProcess(before: ProcessCpuNode, after: ProcessCpuNode | undefined): boolean {
  return after !== undefined && before.startTimeTicks === after.startTimeTicks && before.cpuMs <= after.cpuMs;
}

const totalCpuMs = (node: ProcessCpuNode): number => node.cpuMs + (node.exitedChildrenCpuMs ?? 0);

/** The closest ancestor that lived through the window; it is the one credited with a reaped process's CPU time. */
function findSurvivingAncestor(node: ProcessCpuNode, before: CpuTable, after: CpuTable): number | null {
  const visited = new Set<number>([node.pid]);
  let parent = before.get(node.ppid);
  while (parent !== undefined && !visited.has(parent.pid)) {
    if (isSameProcess(parent, after.get(parent.pid))) return parent.pid;
    visited.add(parent.pid);
    parent = before.get(parent.ppid);
  }
  return null;
}

/** CPU time that reaped processes had already used before the window, by the ancestor it was credited to. */
function sumReapedEarlierCpu(before: CpuTable, after: CpuTable): ReadonlyMap<number, number> {
  const byAncestor = new Map<number, number>();
  for (const node of before.values()) {
    if (isSameProcess(node, after.get(node.pid))) continue;
    const ancestor = findSurvivingAncestor(node, before, after);
    if (ancestor !== null) byAncestor.set(ancestor, (byAncestor.get(ancestor) ?? 0) + totalCpuMs(node));
  }
  return byAncestor;
}

interface TableSamples {
  readonly before: CpuTable;
  readonly after: CpuTable;
  readonly reapedEarlierCpuMs: ReadonlyMap<number, number>;
  readonly elapsedMs: number;
}

/**
 * CPU used inside the window by a process and by children it reaped there. A process absent
 * before, or whose pid was reused, started inside the window. Living children count themselves.
 */
function cpuUsedInWindow(node: ProcessCpuNode, samples: TableSamples): number {
  const before = samples.before.get(node.pid);
  if (before === undefined || !isSameProcess(before, node)) return totalCpuMs(node);
  const reaped = (node.exitedChildrenCpuMs ?? 0) - (before.exitedChildrenCpuMs ?? 0) - (samples.reapedEarlierCpuMs.get(node.pid) ?? 0);
  return node.cpuMs - before.cpuMs + Math.max(0, reaped);
}

const unmeasured = (reason: string): ProcessTreeCpuReading => ({ active: false, summary: `not measured: ${reason}`, processes: [] });
const NO_PID = unmeasured("the terminal has no process id");

function hasPid(root: ProcessTreeRoot): boolean {
  return (root.rootPid ?? 0) > 0 || (root.foregroundPid ?? 0) > 0;
}

function describePids(root: ProcessTreeRoot): string {
  return [root.rootPid, root.foregroundPid].filter((pid) => pid !== null && pid > 0).join(", ");
}

function collectTree(root: ProcessTreeRoot, samples: TableSamples): readonly ProcessCpuNode[] {
  if (!hasPid(root)) return [];
  return collectDescendantProcessNodes([...samples.after.values()], root.rootPid, root.foregroundPid)
    .flatMap(({ pid }) => samples.after.get(pid) ?? []);
}

interface CommandLines {
  readonly byPid: ReadonlyMap<number, readonly string[]>;
  /** Added to the summary when the command lines could not be read. */
  readonly gap: string;
}

function readTree(
  root: ProcessTreeRoot, tree: readonly ProcessCpuNode[], samples: TableSamples, commandLines: CommandLines,
): ProcessTreeCpuReading {
  if (!hasPid(root)) return NO_PID;
  const running = tree.filter((node) => !node.exited);
  const usages = tree.map((node) => ({ comm: node.comm ?? "", usedMs: cpuUsedInWindow(node, samples) }));
  const [first, ...rest] = usages;
  if (first === undefined || running.length === 0) return unmeasured(`process ${describePids(root)} is not running`);
  const percentOf = (ms: number): number => (ms / samples.elapsedMs) * 100;
  const totalPercent = percentOf(usages.reduce((sum, usage) => sum + usage.usedMs, 0));
  const top = rest.reduce((best, usage) => (usage.usedMs > best.usedMs ? usage : best), first);
  const active = totalPercent >= ACTIVE_CPU_PERCENT;
  const window = `${(samples.elapsedMs / 1_000).toFixed(1)}s across ${String(running.length)} process(es)`;
  const gap = tree.some((node) => node.exitedChildrenCpuMs === null) ? ", exited children not measured" : "";
  return {
    active,
    summary: `${active ? "active" : "idle"}: ${totalPercent.toFixed(0)}% CPU over ${window}, top ${basename(top.comm)} ${percentOf(top.usedMs).toFixed(0)}%${gap}${commandLines.gap}`,
    processes: running.map(({ pid, ppid }) => ({ pid, ppid, argv: commandLines.byPid.get(pid) ?? [] })),
  };
}

const indexByPid = (table: readonly ProcessCpuNode[]): CpuTable => new Map(table.map((node) => [node.pid, node]));

async function takeSamples(deps: ProcessTreeCpuProbeDeps): Promise<TableSamples> {
  const before = indexByPid(await deps.readTable());
  const startedAt = deps.monotonicNowMs();
  await deps.wait(SAMPLE_WINDOW_MS);
  const after = indexByPid(await deps.readTable());
  return {
    before, after, reapedEarlierCpuMs: sumReapedEarlierCpu(before, after),
    elapsedMs: Math.max(1, deps.monotonicNowMs() - startedAt),
  };
}

/** Command lines only refine the reading, so failing to read them must not cost the CPU measurement. */
async function readArgvSafely(deps: ProcessTreeCpuProbeDeps, trees: readonly (readonly ProcessCpuNode[])[]): Promise<CommandLines> {
  const pids = [...new Set(trees.flat().filter((node) => !node.exited).map((node) => node.pid))];
  try {
    return { byPid: pids.length === 0 ? new Map() : await deps.readArgv(pids), gap: "" };
  } catch (err: unknown) {
    return { byPid: new Map(), gap: `, command lines not read (${err instanceof Error ? err.message : String(err)})` };
  }
}

/**
 * Measures whether process trees use CPU right now: the whole table is read twice, one window
 * apart, however many terminals are asked about. Accumulated CPU time alone never counts.
 */
export function createProcessTreeCpuProbe(deps: ProcessTreeCpuProbeDeps = DEFAULT_DEPS): ProcessTreeCpuProbe {
  return {
    async sample(roots) {
      if (!roots.some(hasPid)) return roots.map(() => NO_PID);
      try {
        const samples = await takeSamples(deps);
        const trees = roots.map((root) => collectTree(root, samples));
        const commandLines = await readArgvSafely(deps, trees);
        return roots.map((root, idx) => readTree(root, trees[idx] ?? [], samples, commandLines));
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        return roots.map(() => unmeasured(`reading the process table failed (${detail})`));
      }
    },
  };
}
