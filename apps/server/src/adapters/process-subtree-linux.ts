import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  parseLinuxProcStat,
  parseLinuxProcStatWithState,
  type LocalProcessStatus,
  type ProcessNodeInfo,
} from "./remote-process-check.ts";

export interface SubtreeDebugLogger {
  debug(event: string, fields?: Record<string, unknown>): void;
}

export interface LinuxProcFsDeps {
  readonly readDir: (path: string) => Promise<readonly string[]>;
  readonly readText: (path: string) => Promise<string>;
}

const DEFAULT_LINUX_FS: LinuxProcFsDeps = {
  readDir: (path) => readdir(path),
  readText: (path) => readFile(path, "utf8"),
};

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

/** Reads every `/proc/<pid>/stat` once; processes that vanish or cannot be read are left out. */
export async function scanLinuxProcStats<T>(
  parse: (raw: string) => T | null,
  fs: LinuxProcFsDeps = DEFAULT_LINUX_FS,
): Promise<readonly T[]> {
  const entries = await fs.readDir("/proc");
  const numericPids = entries.filter((name) => /^\d+$/u.test(name));
  const results = await Promise.all(
    numericPids.map(async (pidStr): Promise<T | null> => {
      try {
        return parse(await fs.readText(join("/proc", pidStr, "stat")));
      } catch (err: unknown) {
        if (isExpectedFsAccessError(err)) return null;
        throw err;
      }
    }),
  );
  return results.filter((item) => item !== null);
}

export function listLinuxProcProcesses(
  fs: LinuxProcFsDeps = DEFAULT_LINUX_FS,
): Promise<readonly ProcessNodeInfo[]> {
  return scanLinuxProcStats(parseLinuxProcStat, fs);
}

function addChildPidsFromText(raw: string, seen: Set<number>): void {
  for (const token of raw.trim().split(/\s+/u)) {
    if (!/^\d+$/u.test(token)) continue;
    const childPid = Number.parseInt(token, 10);
    if (Number.isSafeInteger(childPid) && childPid > 0) seen.add(childPid);
  }
}

async function readLinuxDirectChildren(
  pid: number,
  fs: LinuxProcFsDeps,
): Promise<readonly number[] | null> {
  const taskDir = join("/proc", String(pid), "task");
  let tids: readonly string[];
  try {
    tids = await fs.readDir(taskDir);
  } catch (err: unknown) {
    if (isExpectedFsAccessError(err)) return [];
    throw err;
  }
  const seen = new Set<number>();
  let anyChildrenFileRead = false;
  for (const tid of tids) {
    try {
      const raw = await fs.readText(join(taskDir, tid, "children"));
      anyChildrenFileRead = true;
      addChildPidsFromText(raw, seen);
    } catch (err: unknown) {
      if (isExpectedFsAccessError(err)) continue;
      throw err;
    }
  }
  return anyChildrenFileRead ? [...seen] : null;
}

async function readLinuxProcessNode(
  pid: number,
  fs: LinuxProcFsDeps,
): Promise<ProcessNodeInfo | null> {
  try {
    const raw = await fs.readText(join("/proc", String(pid), "stat"));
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
  deps?: { readonly fs?: LinuxProcFsDeps; readonly logger?: SubtreeDebugLogger },
): Promise<readonly ProcessNodeInfo[]> {
  const fs = deps?.fs ?? DEFAULT_LINUX_FS;
  const visited = new Set<number>();
  const ordered: ProcessNodeInfo[] = [];
  const queue: number[] = [];
  enqueueUnvisitedPids(seeds, visited, queue);

  while (queue.length > 0 && ordered.length < maxNodes) {
    const pid = queue.shift();
    if (pid === undefined) break;
    const node = await readLinuxProcessNode(pid, fs);
    if (node === null) continue;
    ordered.push(node);
    const children = await readLinuxDirectChildren(pid, fs);
    if (children === null) {
      // Kernel lacks CONFIG_PROC_CHILDREN; fall back to a single /proc scan.
      return listLinuxProcProcesses(fs);
    }
    enqueueUnvisitedPids(children, visited, queue);
  }
  if (queue.length > 0 && ordered.length >= maxNodes) {
    deps?.logger?.debug("process_subtree_truncated", { maxNodes, rootPids: seeds, platform: "linux" });
  }
  return ordered;
}

export async function readLinuxCmdline(pid: number): Promise<readonly string[]> {
  try {
    const raw = await readFile(join("/proc", String(pid), "cmdline"), "utf8");
    return raw.split("\0").filter((part) => part.length > 0);
  } catch (err: unknown) {
    if (isExpectedFsAccessError(err)) return [];
    throw err;
  }
}

const CLAUDE_CONFIG_DIR_PREFIX = Buffer.from("CLAUDE_CONFIG_DIR=", "utf8");

/**
 * Extracts strictly the single `CLAUDE_CONFIG_DIR` value from a NUL-delimited
 * Linux `/proc/<pid>/environ` buffer without decoding any other variable.
 */
export function extractLinuxClaudeConfigDir(buf: Buffer): string | null {
  let start = 0;
  while (start < buf.length) {
    const end = buf.indexOf(0x00, start);
    const stop = end >= 0 ? end : buf.length;
    const entryLen = stop - start;
    if (
      entryLen >= CLAUDE_CONFIG_DIR_PREFIX.length &&
      buf.subarray(start, start + CLAUDE_CONFIG_DIR_PREFIX.length).equals(CLAUDE_CONFIG_DIR_PREFIX)
    ) {
      const val = buf.subarray(start + CLAUDE_CONFIG_DIR_PREFIX.length, stop).toString("utf8").trim();
      return val.length > 0 ? val : null;
    }
    if (end < 0) break;
    start = end + 1;
  }
  return null;
}

export async function readLinuxClaudeConfigDir(
  pid: number,
  readBytes: (path: string) => Promise<Buffer> = (path) => readFile(path),
): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const buf = await readBytes(join("/proc", String(pid), "environ"));
    return extractLinuxClaudeConfigDir(buf);
  } catch (err: unknown) {
    if (isExpectedFsAccessError(err)) return null;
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
