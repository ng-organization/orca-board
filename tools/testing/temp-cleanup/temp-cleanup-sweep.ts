import { existsSync, realpathSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { forceRemoveDir, getTreeLatestMtimeMs, isMissingOrGone, isPidAlive } from "./temp-cleanup-fs.ts";
import { stopHerdrCoreSessionsInRootSync } from "./temp-cleanup-herdr.ts";
import {
  RUN_ROOT_PREFIX,
  SHORT_SOCKET_PREFIX,
  canonicalShortSocketKey,
  getCurrentUid,
  isSafeShortSocketDirForBase,
  resolveEntryOwnerPid,
} from "./temp-cleanup-run.ts";

export interface SweepStaleResult {
  readonly removedRunDirs: readonly string[];
  readonly removedShortDirs: readonly string[];
}

export interface SweepStaleOptions {
  readonly nowMs?: number;
  readonly currentUid?: number | null;
  readonly checkPidAlive?: (pid: number) => boolean;
  readonly stopHerdrSessions?: (dir: string) => void;
}

interface SweepRunOutcome {
  readonly removedRun: boolean;
  readonly removedShortDir: string | null;
  readonly protectedShortKey: string | null;
}

async function readRunDirIfCandidate(runDir: string, currentUid: number | null): Promise<boolean> {
  let info;
  try {
    info = await lstat(runDir);
  } catch (err: unknown) {
    if (isMissingOrGone(err)) return false;
    throw err;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return false;
  return currentUid === null || info.uid === currentUid;
}

async function computeRunLatestMtime(
  runDir: string,
  removableShortDir: string | null,
): Promise<number | null> {
  let latestMtime = await getTreeLatestMtimeMs(runDir);
  if (removableShortDir === null) return latestMtime;
  const shortLatest = await getTreeLatestMtimeMs(removableShortDir);
  if (shortLatest !== null && (latestMtime === null || shortLatest > latestMtime)) {
    latestMtime = shortLatest;
  }
  return latestMtime;
}

function isOwnerEligibleForSweep(
  ownerPid: number | null,
  metaUid: number | null,
  currentUid: number | null,
  checkPidAlive: (pid: number) => boolean,
): boolean {
  if (ownerPid === null) return false;
  if (currentUid !== null && metaUid !== null && metaUid !== currentUid) return false;
  return !checkPidAlive(ownerPid);
}

async function maybeSweepRunDir(
  runDir: string,
  shortSocketBaseDir: string,
  staleMs: number,
  nowMs: number,
  currentUid: number | null,
  checkPidAlive: (pid: number) => boolean,
  stopHerdrSessions: (dir: string) => void,
): Promise<SweepRunOutcome> {
  if (!(await readRunDirIfCandidate(runDir, currentUid))) {
    return { removedRun: false, removedShortDir: null, protectedShortKey: null };
  }
  const { meta, ownerPid } = await resolveEntryOwnerPid(runDir);
  const linkedShortDir = meta !== null && meta.shortSocketDir !== null ? meta.shortSocketDir : null;
  const protectedShortKey = linkedShortDir !== null
    ? canonicalShortSocketKey(linkedShortDir, shortSocketBaseDir)
    : null;
  if (!isOwnerEligibleForSweep(ownerPid, meta?.uid ?? null, currentUid, checkPidAlive)) {
    return { removedRun: false, removedShortDir: null, protectedShortKey };
  }

  const removableShortDir = linkedShortDir !== null && isSafeShortSocketDirForBase(linkedShortDir, shortSocketBaseDir)
    ? linkedShortDir
    : null;
  const latestMtime = await computeRunLatestMtime(runDir, removableShortDir);
  if (latestMtime === null || nowMs - latestMtime < staleMs) {
    return { removedRun: false, removedShortDir: null, protectedShortKey };
  }
  if (removableShortDir !== null) {
    stopHerdrSessions(removableShortDir);
    await forceRemoveDir(removableShortDir);
  }
  stopHerdrSessions(runDir);
  await forceRemoveDir(runDir);
  return { removedRun: true, removedShortDir: removableShortDir, protectedShortKey: null };
}

async function maybeSweepOrphanShortDir(
  shortDir: string,
  staleMs: number,
  nowMs: number,
  currentUid: number | null,
  checkPidAlive: (pid: number) => boolean,
  stopHerdrSessions: (dir: string) => void,
): Promise<boolean> {
  if (!(await readRunDirIfCandidate(shortDir, currentUid))) {
    return false;
  }
  const { meta, ownerPid } = await resolveEntryOwnerPid(shortDir);
  if (!isOwnerEligibleForSweep(ownerPid, meta?.uid ?? null, currentUid, checkPidAlive)) {
    return false;
  }
  const latestMtime = await getTreeLatestMtimeMs(shortDir);
  if (latestMtime === null || nowMs - latestMtime < staleMs) {
    return false;
  }
  stopHerdrSessions(shortDir);
  await forceRemoveDir(shortDir);
  return true;
}

async function sweepDirNames(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  try {
    return await readdir(dir);
  } catch (err: unknown) {
    if (isMissingOrGone(err)) return [];
    throw err;
  }
}

async function sweepOrphanShortDirs(
  shortSocketBaseDir: string,
  protectedShortKeys: ReadonlySet<string>,
  staleMs: number,
  nowMs: number,
  currentUid: number | null,
  checkPidAlive: (pid: number) => boolean,
  stopHerdrSessions: (dir: string) => void,
): Promise<string[]> {
  if (!existsSync(shortSocketBaseDir)) {
    return [];
  }
  const removed: string[] = [];
  const realShortBase = realpathSync(shortSocketBaseDir);
  for (const name of await sweepDirNames(shortSocketBaseDir)) {
    if (!name.startsWith(SHORT_SOCKET_PREFIX)) continue;
    if (protectedShortKeys.has(join(realShortBase, basename(name)))) continue;
    const shortDir = join(shortSocketBaseDir, name);
    if (await maybeSweepOrphanShortDir(shortDir, staleMs, nowMs, currentUid, checkPidAlive, stopHerdrSessions)) {
      removed.push(shortDir);
    }
  }
  return removed;
}

export async function sweepStaleTestRuns(
  systemTmpDir: string,
  shortSocketBaseDir: string,
  staleMs: number,
  options?: SweepStaleOptions,
): Promise<SweepStaleResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const currentUid = options?.currentUid === undefined ? getCurrentUid() : options.currentUid;
  const checkPidAlive = options?.checkPidAlive ?? isPidAlive;
  const stopHerdrSessions = options?.stopHerdrSessions ?? ((dir) => { stopHerdrCoreSessionsInRootSync(dir); });
  const removedRunDirs: string[] = [];
  const removedShortDirs: string[] = [];
  const protectedShortKeys = new Set<string>();

  for (const name of await sweepDirNames(systemTmpDir)) {
    if (!name.startsWith(RUN_ROOT_PREFIX)) continue;
    const runDir = join(systemTmpDir, name);
    const outcome = await maybeSweepRunDir(runDir, shortSocketBaseDir, staleMs, nowMs, currentUid, checkPidAlive, stopHerdrSessions);
    if (outcome.protectedShortKey !== null) protectedShortKeys.add(outcome.protectedShortKey);
    if (outcome.removedShortDir !== null) removedShortDirs.push(outcome.removedShortDir);
    if (outcome.removedRun) removedRunDirs.push(runDir);
  }

  const orphanShortDirs = await sweepOrphanShortDirs(
    shortSocketBaseDir,
    protectedShortKeys,
    staleMs,
    nowMs,
    currentUid,
    checkPidAlive,
    stopHerdrSessions,
  );
  removedShortDirs.push(...orphanShortDirs);
  return { removedRunDirs, removedShortDirs };
}
