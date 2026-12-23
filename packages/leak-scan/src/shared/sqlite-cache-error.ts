import { createHash } from "node:crypto";
import { chmodSync, closeSync, fchmodSync, mkdirSync, openSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  RESET_LOCK_FILENAME,
  cleanupStaleHolderFiles,
  closeFdQuietly,
  inspectActiveLockHolder,
  markLockHeld,
  registerLockWaiter,
  removeFileQuietly,
  waitForResetLockFd,
  yieldToPendingWriteWaiters,
  type LockRegistration,
  type OwnerQuoteLockHolder,
  type OwnerQuoteLockOperation,
  type OwnerQuoteLockProcess,
} from "./sqlite-lock-holder.ts";
import { getErrorCode } from "./types.ts";

export {
  cleanupStaleHolderFiles,
  yieldToPendingWriteWaiters,
  type OwnerQuoteLockHolder,
  type OwnerQuoteLockOperation,
  type OwnerQuoteLockProcess,
};

export const DEFAULT_CACHE_BUSY_TIMEOUT_MS = 60_000;

const SQLITE_ERROR_PRIMARY_CODE = 1;
const SQLITE_CORRUPT_PRIMARY_CODES = new Set([11, 24, 26]);
const SQLITE_SAFE_CODE_NAMES: Readonly<Record<number, string>> = {
  4: "SQLITE_ABORT",
  5: "SQLITE_BUSY",
  6: "SQLITE_LOCKED",
  8: "SQLITE_READONLY",
  10: "SQLITE_IOERR",
  11: "SQLITE_CORRUPT",
  13: "SQLITE_FULL",
  14: "SQLITE_CANTOPEN",
  19: "SQLITE_CONSTRAINT",
  26: "SQLITE_NOTADB",
};

export type OwnerQuoteCacheErrorCode =
  | "cache_dir_unavailable"
  | "cache_io_error"
  | "transcript_unreadable"
  | "exclude_list_invalid"
  | "exclude_list_unreadable"
  | "invalid_options"
  | "snapshot_invalid"
  | "snapshot_stale";

export class OwnerQuoteCacheError extends Error {
  readonly code: OwnerQuoteCacheErrorCode;
  readonly fsCode: string | null;
  readonly lockHolder: OwnerQuoteLockHolder | null;

  constructor(
    code: OwnerQuoteCacheErrorCode,
    fsCode: string | null = null,
    lockHolder: OwnerQuoteLockHolder | null = null,
  ) {
    super(fsCode !== null ? `${code}:${fsCode}` : code);
    this.name = "OwnerQuoteCacheError";
    this.code = code;
    this.fsCode = fsCode;
    this.lockHolder = lockHolder;
  }
}

function readSqlitePrimaryErrorCode(err: unknown): number | null {
  if (!(err instanceof Error) || !("errcode" in err)) return null;
  const raw = err.errcode;
  return typeof raw === "number" && Number.isInteger(raw) ? raw & 0xff : null;
}

export function isSqliteSchemaError(err: unknown): boolean {
  return readSqlitePrimaryErrorCode(err) === SQLITE_ERROR_PRIMARY_CODE;
}

export function isCorruptSqliteError(err: unknown): boolean {
  const primary = readSqlitePrimaryErrorCode(err);
  if (primary !== null) return SQLITE_CORRUPT_PRIMARY_CODES.has(primary);
  return (
    err instanceof Error &&
    /database disk image is malformed|file is not a database/iu.test(err.message)
  );
}

function isSqliteLockErrorCode(code: string | null): boolean {
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
}

export function extractSafeCacheErrorCode(err: unknown): string | null {
  const primary = readSqlitePrimaryErrorCode(err);
  if (primary !== null && SQLITE_SAFE_CODE_NAMES[primary] !== undefined) {
    return SQLITE_SAFE_CODE_NAMES[primary];
  }
  return getErrorCode(err) ?? null;
}

export function isMissingTranscriptPathError(err: unknown): boolean {
  const code = getErrorCode(err);
  return code === "ENOENT" || code === "ENOTDIR";
}

export function toTranscriptUnreadableError(err: unknown): OwnerQuoteCacheError {
  return err instanceof OwnerQuoteCacheError
    ? err
    : new OwnerQuoteCacheError("transcript_unreadable", getErrorCode(err) ?? null);
}

export function toCacheIoError(
  err: unknown,
  dbPath?: string,
  resetLockFileName: string = RESET_LOCK_FILENAME,
): OwnerQuoteCacheError {
  if (err instanceof OwnerQuoteCacheError) {
    if (err.lockHolder === null && dbPath !== undefined && isSqliteLockErrorCode(err.fsCode)) {
      const holder = inspectActiveLockHolder(dbPath, resetLockFileName);
      return new OwnerQuoteCacheError(err.code, err.fsCode, holder);
    }
    return err;
  }
  const safeCode = extractSafeCacheErrorCode(err);
  const holder =
    dbPath !== undefined && isSqliteLockErrorCode(safeCode)
      ? inspectActiveLockHolder(dbPath, resetLockFileName)
      : null;
  return new OwnerQuoteCacheError("cache_io_error", safeCode, holder);
}

function registerWaiterOrThrow(
  dbPath: string,
  operation: OwnerQuoteLockOperation,
): LockRegistration {
  try {
    return registerLockWaiter(dbPath, operation);
  } catch (err: unknown) {
    throw toCacheIoError(err, dbPath);
  }
}

/**
 * Registers as waiting before `acquire` and as holding right after it, so a process stopped
 * between taking the SQLite lock and recording that fact can still be named by others.
 *
 * `acquire` must return with the write lock still held. Call the returned release (idempotent)
 * right after COMMIT or ROLLBACK, before any other work: a record that outlives the lock makes
 * others blame this process for a lock somebody else holds.
 */
export function acquireWriteLockWithHolder(
  dbPath: string,
  operation: OwnerQuoteLockOperation,
  acquire: () => void,
): () => void {
  const registration = registerWaiterOrThrow(dbPath, operation);
  const release = (): void => {
    removeFileQuietly(registration.holderPath);
  };
  try {
    acquire();
    markLockHeld(registration);
  } catch (err: unknown) {
    release();
    throw toCacheIoError(err, dbPath);
  }
  return release;
}

/**
 * For a statement that takes and drops the write lock by itself and cannot run in a transaction.
 * The caller never knows when it holds the lock, so it stays registered as waiting throughout.
 */
export function runSelfLockingWrite<T>(
  dbPath: string,
  operation: OwnerQuoteLockOperation,
  write: () => T,
): T {
  const { holderPath } = registerWaiterOrThrow(dbPath, operation);
  try {
    return write();
  } catch (err: unknown) {
    throw toCacheIoError(err, dbPath);
  } finally {
    removeFileQuietly(holderPath);
  }
}

export function ensureCacheDirWritable(cacheDir: string): void {
  try {
    const createdRoot = mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    if (!statSync(cacheDir).isDirectory()) {
      throw new OwnerQuoteCacheError("cache_dir_unavailable", "ENOTDIR");
    }
    if (createdRoot !== undefined) chmodSync(cacheDir, 0o700);
  } catch (err: unknown) {
    if (err instanceof OwnerQuoteCacheError) throw err;
    throw new OwnerQuoteCacheError("cache_dir_unavailable", getErrorCode(err) ?? null);
  }
}

export function tightenDbFilePermissions(dbPath: string): void {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    try {
      chmodSync(`${dbPath}${suffix}`, 0o600);
    } catch (err: unknown) {
      if (getErrorCode(err) === "ENOENT") continue;
      if (!(err instanceof Error)) throw err;
      throw new OwnerQuoteCacheError("cache_io_error", getErrorCode(err) ?? null);
    }
  }
}

/**
 * Pre-creates a brand-new SQLite database file with mode `0o600` using
 * `O_CREAT | O_EXCL` (`"wx"`). We MUST NOT `open()` and `close()` an already
 * existing database file here: on POSIX systems, closing any file descriptor
 * for an inode releases all `fcntl` advisory locks held by the current process
 * on that inode across every other open SQLite connection in the same process.
 */
export function ensureDbFileCreatedPrivate(dbPath: string): void {
  try {
    const fd = openSync(dbPath, "wx", 0o600);
    try {
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
  } catch (err: unknown) {
    if (getErrorCode(err) === "EEXIST") {
      tightenDbFilePermissions(dbPath);
      return;
    }
    if (err instanceof OwnerQuoteCacheError) throw err;
    throw new OwnerQuoteCacheError("cache_io_error", getErrorCode(err) ?? null);
  }
}

/**
 * Removes WAL/SHM/journal sidecar files before unlinking the main database file
 * so a concurrent opener creating a fresh database at `dbPath` can never attach
 * a stale `-wal` file left behind by the previous corrupt database.
 */
export function removeDbFiles(dbPath: string): void {
  for (const suffix of ["-wal", "-shm", "-journal", ""]) {
    removeFileQuietly(`${dbPath}${suffix}`);
  }
}

const DB_SIDECAR_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;

function canonicalizePathForCompare(targetPath: string, failClosed = false): string {
  const abs = resolve(targetPath);
  const tail: string[] = [];
  let current = abs;
  for (;;) {
    try {
      const resolved = realpathSync(current);
      return tail.length === 0 ? resolved : join(resolved, ...tail);
    } catch (err: unknown) {
      if (!isMissingTranscriptPathError(err) && failClosed) throw toTranscriptUnreadableError(err);
      if (!isMissingTranscriptPathError(err)) return abs;
      const parent = dirname(current);
      if (parent === current) return abs;
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

export function hashCanonicalPathSha256(filePath: string): Buffer {
  return createHash("sha256").update(filePath, "utf8").digest();
}

export function canonicalizeWithExistingAncestor(rawPath: string): string {
  return canonicalizePathForCompare(rawPath, true);
}

export function collectCanonicalRootHashes(roots: readonly string[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const rawRoot of roots) {
    const trimmed = rawRoot.trim();
    if (trimmed.length === 0) continue;
    out.add(hashCanonicalPathSha256(canonicalizeWithExistingAncestor(trimmed)).toString("hex"));
  }
  return out;
}

function statIfExists(filePath: string): { readonly dev: bigint; readonly ino: bigint } | null {
  try {
    const st = statSync(filePath, { bigint: true });
    return { dev: st.dev, ino: st.ino };
  } catch (err: unknown) {
    const code = getErrorCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    if (!(err instanceof Error)) throw err;
    return null;
  }
}

export function assertPathOutsideDbFiles(
  targetPath: string,
  dbBasePath: string,
  reasonCode: string,
): void {
  for (const suffix of DB_SIDECAR_SUFFIXES) {
    const dbFile = `${dbBasePath}${suffix}`;
    if (canonicalizePathForCompare(targetPath) === canonicalizePathForCompare(dbFile)) {
      throw new OwnerQuoteCacheError("invalid_options", reasonCode);
    }
    const statA = statIfExists(targetPath);
    const statB = statIfExists(dbFile);
    if (statA !== null && statB !== null && statA.dev === statB.dev && statA.ino === statB.ino) {
      throw new OwnerQuoteCacheError("invalid_options", reasonCode);
    }
  }
}

export function withResetFileLock<T>(
  dbPath: string,
  timeoutMs: number,
  fn: () => T,
  lockFileName: string = RESET_LOCK_FILENAME,
): T {
  let acquired: ReturnType<typeof waitForResetLockFd>;
  try {
    acquired = waitForResetLockFd(dbPath, timeoutMs, lockFileName);
  } catch (err: unknown) {
    throw new OwnerQuoteCacheError("cache_io_error", getErrorCode(err) ?? null);
  }
  if (acquired.kind === "timeout") {
    throw new OwnerQuoteCacheError("cache_io_error", "SQLITE_BUSY", acquired.holder);
  }
  try {
    return fn();
  } finally {
    closeFdQuietly(acquired.fd);
    removeFileQuietly(acquired.lockPath);
  }
}
