import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { runBoundedCommand, toBoundedCommandError } from "./bounded-command.ts";
import {
  bfsFromStartPid,
  buildProcessIndex,
  parseLinuxProcStat,
  parseLinuxProcStatWithState,
  parsePosixPsOutput,
  type LocalProcessStatus,
  type ProcessNodeInfo,
} from "./remote-process-check.ts";

export type { LocalProcessStatus, ProcessNodeInfo };

const EXPECTED_PROC_FS_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "ESRCH",
  "ENOTDIR",
  "EINVAL",
]);

function isExpectedFsAccessError(err: unknown): boolean {
  return (
    err instanceof Error &&
    "code" in err &&
    typeof err.code === "string" &&
    EXPECTED_PROC_FS_CODES.has(err.code)
  );
}

export interface LocalProcessProbe {
  listProcesses(): Promise<readonly ProcessNodeInfo[]>;
  listOpenFiles(pid: number): Promise<readonly string[]>;
  readFileText(filePath: string): Promise<string | null>;
  fileExists(filePath: string): Promise<boolean>;
  listDirEntries(dirPath: string): Promise<readonly string[]>;
}

/**
 * Returns BFS-ordered PIDs rooted at `rootPid` (shallowest first so nested
 * child processes come after the primary agent process), falling back to
 * `foregroundPid` only if it was not reachable from `rootPid`.
 */
export function collectDescendantProcessNodes(
  allProcesses: readonly ProcessNodeInfo[],
  rootPid: number | null,
  foregroundPid: number | null,
): readonly ProcessNodeInfo[] {
  const { byPid, childrenByPpid } = buildProcessIndex(allProcesses);
  const visited = new Set<number>();
  const ordered: ProcessNodeInfo[] = [];
  if (rootPid !== null && rootPid > 0) {
    bfsFromStartPid(rootPid, byPid, childrenByPpid, visited, ordered);
  }
  if (foregroundPid !== null && foregroundPid > 0 && !visited.has(foregroundPid)) {
    bfsFromStartPid(foregroundPid, byPid, childrenByPpid, visited, ordered);
  }
  return ordered;
}

async function listLinuxProcProcesses(): Promise<readonly ProcessNodeInfo[]> {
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

export function parsePsPidPpidOutput(stdout: string): ProcessNodeInfo[] {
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

async function listPsProcesses(): Promise<readonly ProcessNodeInfo[]> {
  const argv = ["ps", "-eo", "pid=,ppid=,comm="] as const;
  const res = await runBoundedCommand({ argv, timeoutMs: 3000, maxBufferBytes: 1024 * 1024 });
  if (!res.ok) throw toBoundedCommandError(argv, res);
  return parsePsPidPpidOutput(res.stdout);
}

async function listLinuxOpenFiles(pid: number): Promise<readonly string[]> {
  const fdDir = join("/proc", String(pid), "fd");
  let entries: string[];
  try {
    entries = await readdir(fdDir);
  } catch (err: unknown) {
    if (isExpectedFsAccessError(err)) return [];
    throw err;
  }
  const paths = await Promise.all(
    entries.map(async (fd): Promise<string | null> => {
      try {
        return await readlink(join(fdDir, fd));
      } catch (err: unknown) {
        if (isExpectedFsAccessError(err)) return null;
        throw err;
      }
    }),
  );
  return paths.filter((p): p is string => p !== null);
}

async function listLsofOpenFiles(pid: number): Promise<readonly string[]> {
  const argv = ["lsof", "-Fn", "-p", String(pid)] as const;
  const res = await runBoundedCommand({ argv, timeoutMs: 3000, maxBufferBytes: 1024 * 1024 });
  if (!res.ok) {
    if (res.kind === "non_zero_exit" && res.exitCode === 1) return [];
    throw toBoundedCommandError(argv, res);
  }
  return res.stdout
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("n"))
    .map((line) => line.slice(1));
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

async function inspectLinuxLocalProcess(pid: number): Promise<LocalProcessStatus> {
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

async function inspectPosixLocalProcess(pid: number): Promise<LocalProcessStatus> {
  try {
    process.kill(pid, 0);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") {
      return { alive: false, comm: null, argv: [] };
    }
    if (!(err instanceof Error && "code" in err && err.code === "EPERM")) throw err;
  }
  const scArgv = ["ps", "-o", "state=,comm=", "-p", String(pid)] as const;
  const argsArgv = ["ps", "-o", "args=", "-p", String(pid)] as const;
  const [scRes, argsRes] = await Promise.all([
    runBoundedCommand({ argv: scArgv, timeoutMs: 2000, maxBufferBytes: 64 * 1024 }),
    runBoundedCommand({ argv: argsArgv, timeoutMs: 2000, maxBufferBytes: 64 * 1024 }),
  ]);
  if (!scRes.ok) return resolvePosixPsFailure(scArgv, scRes);
  if (!argsRes.ok) return resolvePosixPsFailure(argsArgv, argsRes);
  return parsePosixPsOutput(scRes.stdout, argsRes.stdout);
}

export async function inspectLocalProcess(pid: number): Promise<LocalProcessStatus> {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { alive: false, comm: null, argv: [] };
  }
  return process.platform === "linux"
    ? inspectLinuxLocalProcess(pid)
    : inspectPosixLocalProcess(pid);
}

export function createLocalProcessProbe(): LocalProcessProbe {
  const isLinux = process.platform === "linux";
  return {
    listProcesses(): Promise<readonly ProcessNodeInfo[]> {
      return isLinux ? listLinuxProcProcesses() : listPsProcesses();
    },
    listOpenFiles(pid: number): Promise<readonly string[]> {
      return isLinux ? listLinuxOpenFiles(pid) : listLsofOpenFiles(pid);
    },
    async readFileText(filePath: string): Promise<string | null> {
      try {
        return await readFile(filePath, "utf8");
      } catch (err: unknown) {
        if (isExpectedFsAccessError(err)) return null;
        throw err;
      }
    },
    async fileExists(filePath: string): Promise<boolean> {
      try {
        await stat(filePath);
        return true;
      } catch (err: unknown) {
        if (isExpectedFsAccessError(err)) return false;
        throw err;
      }
    },
    async listDirEntries(dirPath: string): Promise<readonly string[]> {
      try {
        return await readdir(dirPath);
      } catch (err: unknown) {
        if (isExpectedFsAccessError(err)) return [];
        throw err;
      }
    },
  };
}
