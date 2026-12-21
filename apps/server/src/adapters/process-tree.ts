import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { runBoundedCommand, toBoundedCommandError } from "./bounded-command.ts";
import { isExpectedFsAccessError, type SubtreeDebugLogger } from "./process-subtree-linux.ts";
import {
  createCoalescedProcessLister,
  inspectLinuxLocalProcess,
  inspectPosixLocalProcess,
  isBareShellProcessStatus,
  isProcessCommandFailure,
  type ListProcessesOptions,
} from "./process-subtree.ts";
import {
  bfsFromStartPid,
  buildProcessIndex,
  type LocalProcessStatus,
  type ProcessNodeInfo,
} from "./remote-process-check.ts";

export { isBareShellProcessStatus, isProcessCommandFailure };
export type { ListProcessesOptions, LocalProcessStatus, ProcessNodeInfo };

export interface LocalProcessProbe {
  listProcesses(options?: ListProcessesOptions): Promise<readonly ProcessNodeInfo[]>;
  listOpenFiles(pid: number): Promise<readonly string[]>;
  readFileText(filePath: string): Promise<string | null>;
  fileExists(filePath: string): Promise<boolean>;
  listDirEntries(dirPath: string): Promise<readonly string[]>;
  inspectLocalProcess?(pid: number): Promise<LocalProcessStatus>;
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

export async function inspectLocalProcess(pid: number): Promise<LocalProcessStatus> {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { alive: false, comm: null, argv: [] };
  }
  return process.platform === "linux"
    ? inspectLinuxLocalProcess(pid)
    : inspectPosixLocalProcess(pid);
}

export function createLocalProcessProbe(options?: { readonly logger?: SubtreeDebugLogger }): LocalProcessProbe {
  const isLinux = process.platform === "linux";
  const listProcesses = createCoalescedProcessLister(isLinux, options?.logger);
  return {
    listProcesses(listOptions?: ListProcessesOptions): Promise<readonly ProcessNodeInfo[]> {
      return listProcesses(listOptions);
    },
    inspectLocalProcess,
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
