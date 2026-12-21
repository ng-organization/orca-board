import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  parseLinuxProcStat,
  parseLinuxProcStatWithState,
  type LocalProcessStatus,
  type ProcessNodeInfo,
} from "./remote-process-check.ts";

const EXPECTED_PROC_FS_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "ESRCH",
  "ENOTDIR",
  "EINVAL",
]);

export function isExpectedFsAccessError(err: unknown): boolean {
  return (
    err instanceof Error &&
    "code" in err &&
    typeof err.code === "string" &&
    EXPECTED_PROC_FS_CODES.has(err.code)
  );
}

export async function listLinuxProcProcesses(): Promise<readonly ProcessNodeInfo[]> {
  const entries = await readdir("/proc");
  const numericPids = entries.filter((name) => /^\d+$/u.test(name));
  const results = await Promise.all(
    numericPids.map(async (pidStr): Promise<ProcessNodeInfo | null> => {
      try {
        const text = await readFile(join("/proc", pidStr, "stat"), "utf8");
        return parseLinuxProcStat(text);
      } catch (err: unknown) {
        if (isExpectedFsAccessError(err)) return null;
        throw err;
      }
    }),
  );
  return results.filter((item): item is ProcessNodeInfo => item !== null);
}

function addChildPidsFromText(raw: string, seen: Set<number>): void {
  for (const token of raw.trim().split(/\s+/u)) {
    if (!/^\d+$/u.test(token)) continue;
    const childPid = Number.parseInt(token, 10);
    if (Number.isSafeInteger(childPid) && childPid > 0) seen.add(childPid);
  }
}

async function readLinuxDirectChildren(pid: number): Promise<readonly number[] | null> {
  const taskDir = join("/proc", String(pid), "task");
  let tids: string[];
  try {
    tids = await readdir(taskDir);
  } catch (err: unknown) {
    if (isExpectedFsAccessError(err)) return [];
    throw err;
  }
  const seen = new Set<number>();
  let anyChildrenFileRead = false;
  for (const tid of tids) {
    try {
      const raw = await readFile(join(taskDir, tid, "children"), "utf8");
      anyChildrenFileRead = true;
      addChildPidsFromText(raw, seen);
    } catch (err: unknown) {
      if (isExpectedFsAccessError(err)) continue;
      throw err;
    }
  }
  return anyChildrenFileRead ? [...seen] : null;
}

async function readLinuxProcessNode(pid: number): Promise<ProcessNodeInfo | null> {
  try {
    const raw = await readFile(join("/proc", String(pid), "stat"), "utf8");
    return parseLinuxProcStat(raw);
  } catch (err: unknown) {
    if (isExpectedFsAccessError(err)) return null;
    throw err;
  }
}

function enqueueUnvisitedPids(
  pids: readonly number[],
  visited: Set<number>,
  queue: number[],
): void {
  for (const pid of pids) {
    if (!visited.has(pid)) {
      visited.add(pid);
      queue.push(pid);
    }
  }
}

export async function listLinuxSubtreeProcesses(
  seeds: readonly number[],
  maxNodes: number,
): Promise<readonly ProcessNodeInfo[]> {
  const visited = new Set<number>();
  const ordered: ProcessNodeInfo[] = [];
  const queue: number[] = [];
  enqueueUnvisitedPids(seeds, visited, queue);

  while (queue.length > 0 && ordered.length < maxNodes) {
    const pid = queue.shift();
    if (pid === undefined) break;
    const node = await readLinuxProcessNode(pid);
    if (node === null) continue;
    ordered.push(node);
    const children = await readLinuxDirectChildren(pid);
    if (children === null) {
      // Kernel lacks CONFIG_PROC_CHILDREN; fall back to a single /proc scan.
      return listLinuxProcProcesses();
    }
    enqueueUnvisitedPids(children, visited, queue);
  }
  return ordered;
}

async function readLinuxCmdline(pid: number): Promise<readonly string[]> {
  try {
    const raw = await readFile(join("/proc", String(pid), "cmdline"), "utf8");
    return raw.split("\0").filter((part) => part.length > 0);
  } catch (err: unknown) {
    if (isExpectedFsAccessError(err)) return [];
    throw err;
  }
}

export async function inspectLinuxLocalProcess(pid: number): Promise<LocalProcessStatus> {
  try {
    const statRaw = await readFile(join("/proc", String(pid), "stat"), "utf8");
    const parsed = parseLinuxProcStatWithState(statRaw);
    if (parsed === null || parsed.state === "Z" || parsed.state === "X" || parsed.state === "x") {
      return { alive: false, comm: parsed?.comm ?? null, argv: [] };
    }
    const argv = await readLinuxCmdline(pid);
    return { alive: true, comm: parsed.comm, argv };
  } catch (err: unknown) {
    if (isExpectedFsAccessError(err)) return { alive: false, comm: null, argv: [] };
    throw err;
  }
}
