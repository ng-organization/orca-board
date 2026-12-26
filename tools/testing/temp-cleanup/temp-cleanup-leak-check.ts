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
  readonly ownPaths: ReadonlySet<string>;
  readonly currentPid?: number;
  readonly checkPidAlive?: (pid: number) => boolean;
}

export interface LeakCheckResult {
  readonly leakMessage: string | null;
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

async function judgeEntry(path: string, context: JudgeContext): Promise<"own" | "ignored" | { readonly hint: string }> {
  if (context.ownPaths.has(path)) return "own";
  const { pid, problem } = await readOwner(path);
  if (pid === context.currentPid) return "own";
  if (pid !== null && context.checkPidAlive(pid)) return "ignored";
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
