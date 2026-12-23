import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isPidAlive, listOrcaEntries } from "./temp-cleanup-fs.ts";
import { RUN_ROOT_PREFIX, parseOwnerPidFromEntryName, resolveEntryOwnerPid } from "./temp-cleanup-run.ts";

export interface OrcaEntriesSnapshot {
  readonly systemTmpDir: string;
  readonly shortSocketBaseDir: string;
  readonly sysEntries: ReadonlySet<string>;
  readonly shortEntries: ReadonlySet<string>;
}

export interface LeakCheckOptions {
  /** 本次运行的账：自己建过的条目，解开符号链接后的完整路径。 */
  readonly ownPaths: ReadonlySet<string>;
  readonly currentPid?: number;
  readonly checkPidAlive?: (pid: number) => boolean;
}

export interface LeakCheckResult {
  /** 自己漏的；没有就是 null。 */
  readonly leakMessage: string | null;
  /** 证明不了是谁的，一条一行，只提示。 */
  readonly hints: readonly string[];
}

interface JudgeContext {
  readonly ownPaths: ReadonlySet<string>;
  readonly currentPid: number;
  readonly checkPidAlive: (pid: number) => boolean;
}

interface DirFindings {
  readonly own: readonly string[];
  readonly hints: readonly string[];
}

const NOTHING_FOUND: DirFindings = { own: [], hints: [] };

function realDirOf(dir: string): string {
  return existsSync(dir) ? realpathSync(dir) : dir;
}

export async function takeOrcaEntriesSnapshot(
  systemTmpDir: string,
  shortSocketBaseDir: string,
): Promise<OrcaEntriesSnapshot> {
  const realSysDir = realDirOf(systemTmpDir);
  const realShortBase = realDirOf(shortSocketBaseDir);
  const [sysList, shortList] = await Promise.all([
    listOrcaEntries(realSysDir),
    listOrcaEntries(realShortBase),
  ]);
  return {
    systemTmpDir: realSysDir,
    shortSocketBaseDir: realShortBase,
    sysEntries: new Set(sysList),
    shortEntries: new Set(shortList),
  };
}

/** 别人的条目可能连元数据都读不了（别的用户的目录等），那也只是认不出，不能让收尾因此失败。 */
async function readOwner(path: string): Promise<{ readonly pid: number | null; readonly problem: string | null }> {
  try {
    return { pid: (await resolveEntryOwnerPid(path)).ownerPid, problem: null };
  } catch (err: unknown) {
    return {
      pid: parseOwnerPidFromEntryName(basename(path)),
      problem: `its owner metadata cannot be read (${err instanceof Error ? err.message : String(err)})`,
    };
  }
}

function unprovenReason(pid: number | null, problem: string | null): string {
  if (problem !== null) return problem;
  return pid === null
    ? "neither its name nor its metadata says which run owns it"
    : `its owner process ${String(pid)} has exited`;
}

/** 在自己账上、或写明主人就是当前进程的，算自己漏的；主人是别的活进程的不提；其余只提示。 */
async function judgeEntry(path: string, context: JudgeContext): Promise<"own" | "ignored" | { readonly hint: string }> {
  if (context.ownPaths.has(path)) return "own";
  const { pid, problem } = await readOwner(path);
  if (pid === context.currentPid) return "own";
  if (pid !== null && context.checkPidAlive(pid)) return "ignored";
  // 别的运行正在收尾，列名单时还在、现在已经清掉的，不用提。
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return "ignored";
  return {
    hint: `Note: leftover ${path} is not counted as a leak of this run: it is not in this run's temp ledger and ${unprovenReason(pid, problem)}.`,
  };
}

async function inspectDir(dir: string, before: ReadonlySet<string>, context: JudgeContext): Promise<DirFindings> {
  const own: string[] = [];
  const hints: string[] = [];
  for (const name of await listOrcaEntries(dir)) {
    if (before.has(name)) continue;
    const verdict = await judgeEntry(join(dir, name), context);
    if (verdict === "own") own.push(name);
    else if (verdict !== "ignored") hints.push(verdict.hint);
  }
  return { own, hints };
}

/** 系统临时目录就是外层那次活着的运行的 tmp：里面别的条目都是外层自己的，不必逐个提示。 */
async function isLiveParentRunTmpDir(dirPath: string, context: JudgeContext): Promise<boolean> {
  const parentDir = dirname(dirPath);
  if (basename(dirPath) !== "tmp" || !basename(parentDir).startsWith(RUN_ROOT_PREFIX)) {
    return false;
  }
  const { ownerPid } = await resolveEntryOwnerPid(parentDir);
  return ownerPid !== null && ownerPid !== context.currentPid && context.checkPidAlive(ownerPid);
}

export async function checkNoNewOrcaEntries(
  snapshot: OrcaEntriesSnapshot,
  options: LeakCheckOptions,
): Promise<LeakCheckResult> {
  const context: JudgeContext = {
    ownPaths: options.ownPaths,
    currentPid: options.currentPid ?? process.pid,
    checkPidAlive: options.checkPidAlive ?? isPidAlive,
  };
  const sys = await inspectDir(snapshot.systemTmpDir, snapshot.sysEntries, context);
  const short = snapshot.shortSocketBaseDir === snapshot.systemTmpDir
    ? NOTHING_FOUND
    : await inspectDir(snapshot.shortSocketBaseDir, snapshot.shortEntries, context);
  const sysHints = (await isLiveParentRunTmpDir(snapshot.systemTmpDir, context)) ? [] : sys.hints;
  const parts: string[] = [];
  if (sys.own.length > 0) {
    parts.push(`system tmp (${snapshot.systemTmpDir}): ${sys.own.join(", ")}`);
  }
  if (short.own.length > 0) {
    parts.push(`short socket base (${snapshot.shortSocketBaseDir}): ${short.own.join(", ")}`);
  }
  return {
    leakMessage: parts.length === 0
      ? null
      : `Test temp directory leak check failed: new leftover orca-* entries remain after run: ${parts.join("; ")}.`,
    hints: [...sysHints, ...short.hints],
  };
}
