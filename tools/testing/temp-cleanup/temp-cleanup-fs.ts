import { chmodSync, existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { chmod, lstat, readdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";

const ORCA_PREFIX = "orca-";
const EVICTION_LOW_WATERMARK_RATIO = 0.5;

function isErrnoCode(err: unknown, code: string): boolean {
  return err instanceof Error && "code" in err && err.code === code;
}

export function isMissingOrGone(err: unknown): boolean {
  return isErrnoCode(err, "ENOENT") || isErrnoCode(err, "ENOTDIR");
}

/**
 * Checks whether a process with the given PID still exists.
 * Returns `false` only on `ESRCH` (no such process); `EPERM` means it exists.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (isErrnoCode(err, "ESRCH")) {
      return false;
    }
    if (isErrnoCode(err, "EPERM")) {
      return true;
    }
    throw err;
  }
}

async function unlockTreeWritable(dir: string): Promise<void> {
  let info;
  try {
    info = await lstat(dir);
  } catch (err: unknown) {
    if (isMissingOrGone(err)) return;
    throw err;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    return;
  }
  try {
    await chmod(dir, info.mode | 0o700);
  } catch (err: unknown) {
    if (!isMissingOrGone(err)) throw err;
    return;
  }
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err: unknown) {
    if (isMissingOrGone(err)) return;
    throw err;
  }
  for (const name of entries) {
    await unlockTreeWritable(join(dir, name));
  }
}

function unlockTreeWritableSync(dir: string): void {
  let info;
  try {
    info = lstatSync(dir);
  } catch (err: unknown) {
    if (isMissingOrGone(err)) return;
    throw err;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    return;
  }
  try {
    chmodSync(dir, info.mode | 0o700);
  } catch (err: unknown) {
    if (!isMissingOrGone(err)) throw err;
    return;
  }
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (err: unknown) {
    if (isMissingOrGone(err)) return;
    throw err;
  }
  for (const name of entries) {
    unlockTreeWritableSync(join(dir, name));
  }
}

export async function forceRemoveDir(dir: string): Promise<void> {
  await unlockTreeWritable(dir);
  await rm(dir, { recursive: true, force: true });
}

export function forceRemoveDirSync(dir: string): void {
  unlockTreeWritableSync(dir);
  rmSync(dir, { recursive: true, force: true });
}

async function readDirEntriesOrEmpty(dir: string): Promise<string[] | null> {
  try {
    return await readdir(dir);
  } catch (err: unknown) {
    if (isMissingOrGone(err) || isErrnoCode(err, "EACCES")) {
      return null;
    }
    throw err;
  }
}

/**
 * Computes the latest modification time (mtimeMs) across the entire tree
 * without following symlinks. Returns `null` if the root no longer exists.
 */
export async function getTreeLatestMtimeMs(path: string): Promise<number | null> {
  let info;
  try {
    info = await lstat(path);
  } catch (err: unknown) {
    if (isMissingOrGone(err)) return null;
    throw err;
  }
  let latest = info.mtimeMs;
  if (!info.isDirectory() || info.isSymbolicLink()) {
    return latest;
  }
  const entries = await readDirEntriesOrEmpty(path);
  if (entries === null) {
    return latest;
  }
  for (const name of entries) {
    const childLatest = await getTreeLatestMtimeMs(join(path, name));
    if (childLatest !== null && childLatest > latest) {
      latest = childLatest;
    }
  }
  return latest;
}

export async function listOrcaEntries(dir: string): Promise<string[]> {
  if (!existsSync(dir)) {
    return [];
  }
  const entries = await readDirEntriesOrEmpty(dir);
  return entries === null ? [] : entries.filter((name) => name.startsWith(ORCA_PREFIX)).sort();
}

interface FileStatEntry {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
}

const PRUNE_BENIGN_ERRNO_CODES = new Set(["EACCES", "EPERM", "EBUSY", "ENOTEMPTY", "EEXIST"]);

function isBenignPruneError(err: unknown): boolean {
  if (isMissingOrGone(err)) {
    return true;
  }
  return err instanceof Error && "code" in err && typeof err.code === "string" && PRUNE_BENIGN_ERRNO_CODES.has(err.code);
}

async function collectCacheFiles(
  dir: string,
  files: FileStatEntry[],
  subdirs: string[],
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err: unknown) {
    if (isBenignPruneError(err)) return;
    throw err;
  }
  for (const name of entries) {
    const fullPath = join(dir, name);
    let info;
    try {
      info = await lstat(fullPath);
    } catch (err: unknown) {
      if (isBenignPruneError(err)) continue;
      throw err;
    }
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      subdirs.push(fullPath);
      await collectCacheFiles(fullPath, files, subdirs);
    } else if (info.isFile()) {
      files.push({ path: fullPath, size: info.size, mtimeMs: info.mtimeMs });
    }
  }
}

async function evictOldestFiles(
  files: FileStatEntry[],
  beforeBytes: number,
  targetBytes: number,
): Promise<{ readonly afterBytes: number; readonly removedFiles: number }> {
  files.sort((a, b) => (a.mtimeMs !== b.mtimeMs ? a.mtimeMs - b.mtimeMs : a.path.localeCompare(b.path)));
  let afterBytes = beforeBytes;
  let removedFiles = 0;
  for (const file of files) {
    if (afterBytes <= targetBytes) break;
    try {
      await rm(file.path, { force: true });
      afterBytes -= file.size;
      removedFiles += 1;
    } catch (err: unknown) {
      if (!isBenignPruneError(err)) throw err;
    }
  }
  return { afterBytes, removedFiles };
}

async function removeEmptySubdirs(subdirs: readonly string[]): Promise<void> {
  for (const subdir of [...subdirs].reverse()) {
    try {
      await rmdir(subdir);
    } catch (err: unknown) {
      if (!isBenignPruneError(err)) {
        throw err;
      }
    }
  }
}

export async function pruneCompileCacheDir(
  cacheDir: string,
  maxBytes: number,
): Promise<{ readonly beforeBytes: number; readonly afterBytes: number; readonly removedFiles: number }> {
  if (!existsSync(cacheDir)) {
    return { beforeBytes: 0, afterBytes: 0, removedFiles: 0 };
  }
  const files: FileStatEntry[] = [];
  const subdirs: string[] = [];
  await collectCacheFiles(cacheDir, files, subdirs);
  const beforeBytes = files.reduce((sum, entry) => sum + entry.size, 0);
  if (beforeBytes <= maxBytes) {
    return { beforeBytes, afterBytes: beforeBytes, removedFiles: 0 };
  }

  // Trigger at maxBytes and evict down to half capacity so subsequent writes
  // in the same run have headroom and avoid thrashing on every startup.
  const targetBytes = Math.floor(maxBytes * EVICTION_LOW_WATERMARK_RATIO);
  const evicted = await evictOldestFiles(files, beforeBytes, targetBytes);
  await removeEmptySubdirs(subdirs);
  return { beforeBytes, afterBytes: evicted.afterBytes, removedFiles: evicted.removedFiles };
}
