import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { forceRemoveDir, isMissingOrGone, isPidAlive, listOrcaEntries } from "./temp-cleanup-fs.ts";

export const RUN_ROOT_PREFIX = "orca-test-run-";
export const SHORT_SOCKET_PREFIX = "orca-s-";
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

const POSITIVE_INT_PATTERN = /^[1-9]\d*$/u;
const NON_NEGATIVE_INT_PATTERN = /^\d+$/u;
const RUN_DIR_PID_PATTERN = /^orca-test-run-([1-9]\d*)-/u;
const SHORT_DIR_PID_PATTERN = /^orca-s-([1-9]\d*)-/u;

export function parseOwnerPidFromEntryName(name: string): number | null {
  const match = RUN_DIR_PID_PATTERN.exec(name) ?? SHORT_DIR_PID_PATTERN.exec(name);
  const rawPid = match?.[1];
  if (rawPid === undefined) return null;
  const pid = Number(rawPid);
  return Number.isSafeInteger(pid) ? pid : null;
}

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

export function getCurrentUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

export function canonicalShortSocketKey(candidate: string, shortSocketBaseDir: string): string | null {
  if (!isAbsolute(candidate) || !basename(candidate).startsWith("orca-")) {
    return null;
  }
  if (!existsSync(candidate) || !existsSync(shortSocketBaseDir)) {
    return null;
  }
  const realBase = realpathSync(shortSocketBaseDir);
  if (realpathSync(dirname(candidate)) !== realBase) {
    return null;
  }
  return join(realBase, basename(candidate));
}

export function isSafeShortSocketDirForBase(candidate: string, shortSocketBaseDir: string): boolean {
  return canonicalShortSocketKey(candidate, shortSocketBaseDir) !== null;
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

export async function resolveEntryOwnerPid(dirPath: string): Promise<{
  readonly meta: RunMeta | null;
  readonly ownerPid: number | null;
}> {
  const meta = await tryReadRunMeta(dirPath);
  return {
    meta,
    ownerPid: meta?.pid ?? parseOwnerPidFromEntryName(basename(dirPath)),
  };
}

export async function createRunRootDir(
  systemTmpDir: string,
  pid: number = process.pid,
): Promise<string> {
  const runRoot = await mkdtemp(join(systemTmpDir, `${RUN_ROOT_PREFIX}${String(pid)}-`));
  try {
    await writeRunMeta(runRoot, null, pid);
    return runRoot;
  } catch (err: unknown) {
    await cleanupRunRootDir(runRoot);
    throw err;
  }
}

export async function createShortSocketDir(
  shortSocketBaseDir: string,
  pid: number = process.pid,
): Promise<string> {
  if (!existsSync(shortSocketBaseDir)) {
    await mkdir(shortSocketBaseDir, { recursive: true, mode: 0o700 });
  }
  const shortDir = await mkdtemp(join(shortSocketBaseDir, `${SHORT_SOCKET_PREFIX}${String(pid)}-`));
  try {
    await writeRunMeta(shortDir, null, pid);
    return shortDir;
  } catch (err: unknown) {
    await cleanupShortSocketDir(shortDir);
    throw err;
  }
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
  const metaPath = join(runRoot, RUN_META_FILE_NAME);
  const tmpPath = `${metaPath}.tmp-${String(process.pid)}-${randomBytes(4).toString("hex")}`;
  await writeFile(tmpPath, formatRunMeta(meta), {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    await rename(tmpPath, metaPath);
  } catch (err: unknown) {
    try {
      await rm(tmpPath, { force: true });
    } catch (rmErr: unknown) {
      if (!isMissingOrGone(rmErr)) {
        throw new AggregateError([err, rmErr], "Failed to write run metadata and clean up temporary file.", {
          cause: rmErr,
        });
      }
    }
    throw err;
  }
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
    const { ownerPid } = await resolveEntryOwnerPid(join(baseDir, name));
    const ownedByOtherLive = ownerPid !== null && ownerPid !== currentPid && checkPidAlive(ownerPid);
    if (!ownedByOtherLive) {
      leaked.push(name);
    }
  }
  return leaked;
}

async function isLiveParentRunTmpDir(
  dirPath: string,
  currentPid: number,
  checkPidAlive: (pid: number) => boolean,
): Promise<boolean> {
  if (basename(dirPath) !== "tmp") {
    return false;
  }
  const parentDir = dirname(dirPath);
  if (!basename(parentDir).startsWith(RUN_ROOT_PREFIX)) {
    return false;
  }
  const { ownerPid } = await resolveEntryOwnerPid(parentDir);
  return ownerPid !== null && ownerPid !== currentPid && checkPidAlive(ownerPid);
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
  const skipSystemTmp = await isLiveParentRunTmpDir(
    snapshot.systemTmpDir,
    currentPid,
    checkPidAlive,
  );
  const [sysAfter, shortAfter] = await Promise.all([
    skipSystemTmp ? Promise.resolve<string[]>([]) : listOrcaEntries(snapshot.systemTmpDir),
    listOrcaEntries(snapshot.shortSocketBaseDir),
  ]);
  const addedSys = skipSystemTmp
    ? []
    : await filterLeakedEntries(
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
