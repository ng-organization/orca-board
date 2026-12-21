import { existsSync, realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  forceRemoveDir,
  getTreeLatestMtimeMs,
  isMissingOrGone,
  isPidAlive,
  listOrcaEntries,
} from "./temp-cleanup-fs.ts";

export const RUN_ROOT_PREFIX = "orca-test-run-";
const SHORT_SOCKET_PREFIX = "orca-s-";
export const RUN_META_FILE_NAME = ".orca-run-meta";

export interface RunMeta {
  readonly pid: number;
  readonly uid: number | null;
  readonly shortSocketDir: string | null;
}

export interface OrcaEntriesSnapshot {
  readonly systemTmpDir: string;
  readonly shortSocketBaseDir: string;
  readonly sysEntries: ReadonlySet<string>;
  readonly shortEntries: ReadonlySet<string>;
}

export interface SweepStaleResult {
  readonly removedRunDirs: readonly string[];
  readonly removedShortDirs: readonly string[];
}

export interface SweepStaleOptions {
  readonly nowMs?: number;
  readonly currentUid?: number | null;
  readonly checkPidAlive?: (pid: number) => boolean;
}

const POSITIVE_INT_PATTERN = /^[1-9]\d*$/u;
const NON_NEGATIVE_INT_PATTERN = /^\d+$/u;

export function formatRunMeta(meta: RunMeta): string {
  const lines = [`pid=${String(meta.pid)}`];
  if (meta.uid !== null) {
    lines.push(`uid=${String(meta.uid)}`);
  }
  if (meta.shortSocketDir !== null) {
    lines.push(`shortSocketDir=${meta.shortSocketDir}`);
  }
  return `${lines.join("\n")}\n`;
}

function parseMetaFields(raw: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) return new Map<string, string>();
    fields.set(trimmed.slice(0, eqIdx), trimmed.slice(eqIdx + 1));
  }
  return fields;
}

function parseRunMeta(raw: string): RunMeta | null {
  const fields = parseMetaFields(raw);
  const rawPid = fields.get("pid");
  if (rawPid === undefined || !POSITIVE_INT_PATTERN.test(rawPid)) {
    return null;
  }
  const pid = Number(rawPid);
  if (!Number.isSafeInteger(pid)) {
    return null;
  }
  const rawUid = fields.get("uid");
  let uid: number | null = null;
  if (rawUid !== undefined) {
    if (!NON_NEGATIVE_INT_PATTERN.test(rawUid)) return null;
    uid = Number(rawUid);
    if (!Number.isSafeInteger(uid)) return null;
  }
  const shortSocketDir = fields.get("shortSocketDir") ?? null;
  return { pid, uid, shortSocketDir };
}

function getCurrentUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

function isSafeShortSocketDirForBase(candidate: string, shortSocketBaseDir: string): boolean {
  if (!isAbsolute(candidate) || !basename(candidate).startsWith("orca-")) {
    return false;
  }
  if (!existsSync(candidate) || !existsSync(shortSocketBaseDir)) {
    return false;
  }
  return realpathSync(dirname(candidate)) === realpathSync(shortSocketBaseDir);
}

async function tryReadRunMeta(dirPath: string): Promise<RunMeta | null> {
  let rawMeta: string;
  try {
    rawMeta = await readFile(join(dirPath, RUN_META_FILE_NAME), "utf8");
  } catch (err: unknown) {
    if (isMissingOrGone(err)) {
      return null;
    }
    throw err;
  }
  return parseRunMeta(rawMeta);
}

export async function createShortSocketDir(
  shortSocketBaseDir: string,
  pid: number = process.pid,
): Promise<string> {
  if (!existsSync(shortSocketBaseDir)) {
    await mkdir(shortSocketBaseDir, { recursive: true, mode: 0o700 });
  }
  const shortDir = await mkdtemp(join(shortSocketBaseDir, SHORT_SOCKET_PREFIX));
  await writeRunMeta(shortDir, null, pid);
  return shortDir;
}

export async function writeRunMeta(
  runRoot: string,
  shortSocketDir: string | null,
  pid: number = process.pid,
): Promise<void> {
  const meta: RunMeta = {
    pid,
    uid: getCurrentUid(),
    shortSocketDir,
  };
  await writeFile(join(runRoot, RUN_META_FILE_NAME), formatRunMeta(meta), {
    encoding: "utf8",
    mode: 0o600,
  });
}

export async function cleanupShortSocketDir(shortSocketDir: string | null): Promise<void> {
  if (
    shortSocketDir === null ||
    !isAbsolute(shortSocketDir) ||
    !basename(shortSocketDir).startsWith("orca-")
  ) {
    return;
  }
  await forceRemoveDir(shortSocketDir);
}

export async function cleanupRunRootDir(runRoot: string): Promise<void> {
  if (!isAbsolute(runRoot) || !basename(runRoot).startsWith(RUN_ROOT_PREFIX)) {
    return;
  }
  await forceRemoveDir(runRoot);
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

async function maybeSweepRunDir(
  runDir: string,
  shortSocketBaseDir: string,
  staleMs: number,
  nowMs: number,
  currentUid: number | null,
  checkPidAlive: (pid: number) => boolean,
): Promise<{ readonly removedRun: boolean; readonly removedShortDir: string | null }> {
  if (!(await readRunDirIfCandidate(runDir, currentUid))) {
    return { removedRun: false, removedShortDir: null };
  }
  const meta = await tryReadRunMeta(runDir);
  if (meta === null) return { removedRun: false, removedShortDir: null };
  if (currentUid !== null && meta.uid !== null && meta.uid !== currentUid) {
    return { removedRun: false, removedShortDir: null };
  }
  if (checkPidAlive(meta.pid)) return { removedRun: false, removedShortDir: null };

  const removableShortDir =
    meta.shortSocketDir !== null && isSafeShortSocketDirForBase(meta.shortSocketDir, shortSocketBaseDir)
      ? meta.shortSocketDir
      : null;
  const latestMtime = await computeRunLatestMtime(runDir, removableShortDir);
  if (latestMtime === null || nowMs - latestMtime < staleMs) {
    return { removedRun: false, removedShortDir: null };
  }
  if (removableShortDir !== null) {
    await forceRemoveDir(removableShortDir);
  }
  await forceRemoveDir(runDir);
  return { removedRun: true, removedShortDir: removableShortDir };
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
  const removedRunDirs: string[] = [];
  const removedShortDirs: string[] = [];

  if (!existsSync(systemTmpDir)) {
    return { removedRunDirs, removedShortDirs };
  }
  let entries: string[];
  try {
    entries = await readdir(systemTmpDir);
  } catch (err: unknown) {
    if (isMissingOrGone(err)) return { removedRunDirs, removedShortDirs };
    throw err;
  }
  for (const name of entries) {
    if (!name.startsWith(RUN_ROOT_PREFIX)) continue;
    const runDir = join(systemTmpDir, name);
    const outcome = await maybeSweepRunDir(runDir, shortSocketBaseDir, staleMs, nowMs, currentUid, checkPidAlive);
    if (outcome.removedShortDir !== null) removedShortDirs.push(outcome.removedShortDir);
    if (outcome.removedRun) removedRunDirs.push(runDir);
  }
  return { removedRunDirs, removedShortDirs };
}

export async function takeOrcaEntriesSnapshot(
  systemTmpDir: string,
  shortSocketBaseDir: string,
): Promise<OrcaEntriesSnapshot> {
  const realShortBase = existsSync(shortSocketBaseDir)
    ? realpathSync(shortSocketBaseDir)
    : shortSocketBaseDir;
  const [sysList, shortList] = await Promise.all([
    listOrcaEntries(systemTmpDir),
    listOrcaEntries(realShortBase),
  ]);
  return {
    systemTmpDir,
    shortSocketBaseDir: realShortBase,
    sysEntries: new Set(sysList),
    shortEntries: new Set(shortList),
  };
}

async function filterLeakedEntries(
  baseDir: string,
  addedNames: readonly string[],
  currentPid: number,
  checkPidAlive: (pid: number) => boolean,
): Promise<string[]> {
  const leaked: string[] = [];
  for (const name of addedNames) {
    const meta = await tryReadRunMeta(join(baseDir, name));
    const ownedByOtherLive = meta !== null && meta.pid !== currentPid && checkPidAlive(meta.pid);
    if (!ownedByOtherLive) {
      leaked.push(name);
    }
  }
  return leaked;
}

export async function checkNoNewOrcaEntries(
  snapshot: OrcaEntriesSnapshot,
  options?: {
    readonly currentPid?: number;
    readonly checkPidAlive?: (pid: number) => boolean;
  },
): Promise<string | null> {
  const currentPid = options?.currentPid ?? process.pid;
  const checkPidAlive = options?.checkPidAlive ?? isPidAlive;
  const [sysAfter, shortAfter] = await Promise.all([
    listOrcaEntries(snapshot.systemTmpDir),
    listOrcaEntries(snapshot.shortSocketBaseDir),
  ]);
  const addedSys = await filterLeakedEntries(
    snapshot.systemTmpDir,
    sysAfter.filter((name) => !snapshot.sysEntries.has(name)),
    currentPid,
    checkPidAlive,
  );
  const addedShort = await filterLeakedEntries(
    snapshot.shortSocketBaseDir,
    shortAfter.filter((name) => !snapshot.shortEntries.has(name)),
    currentPid,
    checkPidAlive,
  );
  if (addedSys.length === 0 && addedShort.length === 0) {
    return null;
  }
  const parts: string[] = [];
  if (addedSys.length > 0) {
    parts.push(`system tmp (${snapshot.systemTmpDir}): ${addedSys.join(", ")}`);
  }
  if (addedShort.length > 0) {
    parts.push(`short socket base (${snapshot.shortSocketBaseDir}): ${addedShort.join(", ")}`);
  }
  return `Test temp directory leak check failed: new leftover orca-* entries remain after run: ${parts.join("; ")}.`;
}
