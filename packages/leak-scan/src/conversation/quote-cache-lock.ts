import {
  chmodSync, closeSync, fchmodSync, mkdirSync, openSync,
  readFileSync, readdirSync, rmSync, statSync, writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { getErrorCode } from "../shared/types.ts";

export const DEFAULT_CACHE_BUSY_TIMEOUT_MS = 60_000;
const RESET_LOCK_FILENAME = ".owner-quote-reset.lock";
const STALE_RESET_LOCK_MS = 120_000;
const DEAD_PID_GRACE_MS = 100;
const LOCK_SPIN_SLEEP_MS = 10;
const YIELD_MAX_STEPS = 12;
const SQLITE_ERROR_PRIMARY_CODE = 1;
const SQLITE_CORRUPT_PRIMARY_CODES = new Set([11, 24, 26]);
const SQLITE_SAFE_CODE_NAMES: Readonly<Record<number, string>> = {
  4: "SQLITE_ABORT", 5: "SQLITE_BUSY", 6: "SQLITE_LOCKED", 8: "SQLITE_READONLY",
  10: "SQLITE_IOERR", 11: "SQLITE_CORRUPT", 13: "SQLITE_FULL", 14: "SQLITE_CANTOPEN",
  19: "SQLITE_CONSTRAINT", 26: "SQLITE_NOTADB",
};
const HOLDER_RECORD_RE = /^([1-9][0-9]{0,11}):(update|init|repair|reset):([0-9]{1,16})$/u;
const POSITIVE_PID_RE = /^[1-9][0-9]{0,11}$/u;
const SLEEP_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));
let nextHolderSeq = 0;

export type OwnerQuoteCacheErrorCode =
  | "cache_dir_unavailable" | "cache_io_error" | "transcript_unreadable"
  | "exclude_list_invalid" | "exclude_list_unreadable" | "invalid_options";
export type OwnerQuoteLockOperation = "update" | "init" | "repair" | "reset";
export type OwnerQuoteLockHolder =
  | { readonly kind: "toolchain"; readonly pid: number; readonly operation: OwnerQuoteLockOperation }
  | { readonly kind: "unregistered" };

export class OwnerQuoteCacheError extends Error {
  readonly code: OwnerQuoteCacheErrorCode;
  readonly fsCode: string | null;
  readonly lockHolder: OwnerQuoteLockHolder | null;
  constructor(code: OwnerQuoteCacheErrorCode, fsCode: string | null = null, lockHolder: OwnerQuoteLockHolder | null = null) {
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
  return err instanceof Error && /database disk image is malformed|file is not a database/iu.test(err.message);
}

function isSqliteLockErrorCode(code: string | null): boolean {
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
}

export function isMissingTranscriptPathError(err: unknown): boolean {
  const code = getErrorCode(err);
  return code === "ENOENT" || code === "ENOTDIR";
}

export function toTranscriptUnreadableError(err: unknown): OwnerQuoteCacheError {
  return err instanceof OwnerQuoteCacheError ? err : new OwnerQuoteCacheError("transcript_unreadable", getErrorCode(err) ?? null);
}

function extractSafeCacheErrorCode(err: unknown): string | null {
  const primary = readSqlitePrimaryErrorCode(err);
  if (primary !== null && SQLITE_SAFE_CODE_NAMES[primary] !== undefined) return SQLITE_SAFE_CODE_NAMES[primary];
  return getErrorCode(err) ?? null;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err: unknown) { return getErrorCode(err) === "EPERM"; }
}

function parseOperationToken(raw: string | undefined): OwnerQuoteLockOperation | null {
  return raw === "update" || raw === "init" || raw === "repair" || raw === "reset" ? raw : null;
}

function parseHolderRecord(raw: string): { readonly pid: number; readonly operation: OwnerQuoteLockOperation } | null {
  const match = HOLDER_RECORD_RE.exec(raw.trim());
  const pidText = match?.[1];
  const op = parseOperationToken(match?.[2]);
  if (pidText === undefined || op === null) return null;
  const pid = Number.parseInt(pidText, 10);
  return Number.isSafeInteger(pid) && pid > 0 ? { pid, operation: op } : null;
}

function holderFilePrefix(dbPath: string): string {
  return `.${basename(dbPath)}.holder.`;
}

function parseHolderFilenamePid(fileName: string, prefix: string): number | null {
  if (!fileName.startsWith(prefix)) return null;
  const pidSegment = fileName.slice(prefix.length).split(".")[0] ?? "";
  if (!POSITIVE_PID_RE.test(pidSegment)) return null;
  const pid = Number.parseInt(pidSegment, 10);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function removeFileQuietly(filePath: string): void {
  try { rmSync(filePath, { force: true }); } catch (err: unknown) { if (!(err instanceof Error)) throw err; }
}

function closeFdQuietly(fd: number): void {
  try { closeSync(fd); } catch (err: unknown) { if (!(err instanceof Error)) throw err; }
}

function readHolderFileQuietly(filePath: string): { readonly pid: number; readonly operation: OwnerQuoteLockOperation } | null {
  try {
    return parseHolderRecord(readFileSync(filePath, "utf8"));
  } catch (err: unknown) {
    if (getErrorCode(err) === "ENOENT") return null;
    if (!(err instanceof Error)) throw err;
    return null;
  }
}

function listDirEntriesQuietly(dirPath: string): readonly string[] {
  try { return readdirSync(dirPath); } catch (err: unknown) { if (!(err instanceof Error)) throw err; return []; }
}

export function cleanupStaleHolderFiles(dbPath: string): void {
  const dir = dirname(dbPath);
  const prefix = holderFilePrefix(dbPath);
  for (const name of listDirEntriesQuietly(dir)) {
    const pid = parseHolderFilenamePid(name, prefix);
    if (pid !== null && !isPidAlive(pid)) removeFileQuietly(join(dir, name));
  }
}

function hasWaitingUnacquiredProcess(dbPath: string): boolean {
  const dir = dirname(dbPath);
  const prefix = holderFilePrefix(dbPath);
  let hasWaiter = false;
  for (const name of listDirEntriesQuietly(dir)) {
    const pid = parseHolderFilenamePid(name, prefix);
    if (pid === null || pid === process.pid) continue;
    const fullPath = join(dir, name);
    if (!isPidAlive(pid)) { removeFileQuietly(fullPath); continue; }
    if (readHolderFileQuietly(fullPath) !== null) return false;
    hasWaiter = true;
  }
  return hasWaiter;
}

export function yieldToPendingWriteWaiters(dbPath: string): void {
  for (let step = 0; step < YIELD_MAX_STEPS; step += 1) {
    if (!hasWaitingUnacquiredProcess(dbPath)) return;
    Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, LOCK_SPIN_SLEEP_MS);
  }
}

function inspectActiveLockHolder(dbPath: string, resetLockFileName: string = RESET_LOCK_FILENAME): OwnerQuoteLockHolder {
  const dir = dirname(dbPath);
  const resetHolder = readHolderFileQuietly(join(dir, resetLockFileName));
  if (resetHolder !== null && isPidAlive(resetHolder.pid)) {
    return { kind: "toolchain", pid: resetHolder.pid, operation: resetHolder.operation };
  }
  const prefix = holderFilePrefix(dbPath);
  for (const name of listDirEntriesQuietly(dir)) {
    if (!name.startsWith(prefix)) continue;
    const fullPath = join(dir, name);
    const parsed = readHolderFileQuietly(fullPath);
    if (parsed === null) continue;
    if (isPidAlive(parsed.pid)) return { kind: "toolchain", pid: parsed.pid, operation: parsed.operation };
    removeFileQuietly(fullPath);
  }
  return { kind: "unregistered" };
}

export function toCacheIoError(err: unknown, dbPath?: string, resetLockFileName: string = RESET_LOCK_FILENAME): OwnerQuoteCacheError {
  if (err instanceof OwnerQuoteCacheError) {
    if (err.lockHolder === null && dbPath !== undefined && isSqliteLockErrorCode(err.fsCode)) {
      return new OwnerQuoteCacheError(err.code, err.fsCode, inspectActiveLockHolder(dbPath, resetLockFileName));
    }
    return err;
  }
  const safeCode = extractSafeCacheErrorCode(err);
  const holder = dbPath !== undefined && isSqliteLockErrorCode(safeCode) ? inspectActiveLockHolder(dbPath, resetLockFileName) : null;
  return new OwnerQuoteCacheError("cache_io_error", safeCode, holder);
}

export function acquireWriteLockWithHolder(dbPath: string, operation: OwnerQuoteLockOperation, acquire: () => void): () => void {
  nextHolderSeq += 1;
  const holderPath = join(dirname(dbPath), `${holderFilePrefix(dbPath)}${String(process.pid)}.${String(nextHolderSeq)}`);
  let fd: number;
  try {
    fd = openSync(holderPath, "wx", 0o600);
    fchmodSync(fd, 0o600);
  } catch (err: unknown) {
    throw toCacheIoError(err, dbPath);
  }
  let fdOpen = true;
  try {
    acquire();
    writeSync(fd, `${String(process.pid)}:${operation}:${String(Date.now())}\n`, 0, "utf8");
    closeSync(fd);
    fdOpen = false;
  } catch (err: unknown) {
    if (fdOpen) closeFdQuietly(fd);
    removeFileQuietly(holderPath);
    throw toCacheIoError(err, dbPath);
  }
  return () => { removeFileQuietly(holderPath); };
}

export function ensureCacheDirWritable(cacheDir: string): void {
  try {
    const createdRoot = mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    if (!statSync(cacheDir).isDirectory()) throw new OwnerQuoteCacheError("cache_dir_unavailable", "ENOTDIR");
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

export function ensureDbFileCreatedPrivate(dbPath: string): void {
  try {
    const fd = openSync(dbPath, "wx", 0o600);
    try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
  } catch (err: unknown) {
    if (getErrorCode(err) === "EEXIST") { tightenDbFilePermissions(dbPath); return; }
    if (err instanceof OwnerQuoteCacheError) throw err;
    throw new OwnerQuoteCacheError("cache_io_error", getErrorCode(err) ?? null);
  }
}

export function removeDbFiles(dbPath: string): void {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) removeFileQuietly(`${dbPath}${suffix}`);
}

function tryClearStaleResetLock(lockPath: string): void {
  try {
    const ageMs = Date.now() - statSync(lockPath).mtimeMs;
    if (ageMs > STALE_RESET_LOCK_MS) { removeFileQuietly(lockPath); return; }
    if (ageMs <= DEAD_PID_GRACE_MS) return;
    const parsed = readHolderFileQuietly(lockPath);
    if (parsed !== null && !isPidAlive(parsed.pid)) removeFileQuietly(lockPath);
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
  }
}

function tryOpenResetLockFile(lockPath: string): number | null {
  let fd: number | null = null;
  try {
    fd = openSync(lockPath, "wx", 0o600);
    fchmodSync(fd, 0o600);
    writeSync(fd, `${String(process.pid)}:reset:${String(Date.now())}\n`, 0, "utf8");
    return fd;
  } catch (err: unknown) {
    if (fd !== null) closeFdQuietly(fd);
    if (getErrorCode(err) === "EEXIST") return null;
    throw new OwnerQuoteCacheError("cache_io_error", getErrorCode(err) ?? null);
  }
}

export function withResetFileLock<T>(dbPath: string, timeoutMs: number, fn: () => T, lockFileName: string = RESET_LOCK_FILENAME): T {
  const lockPath = join(dirname(dbPath), lockFileName);
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let lockFd = tryOpenResetLockFile(lockPath);
  while (lockFd === null) {
    tryClearStaleResetLock(lockPath);
    if (Date.now() >= deadline) throw new OwnerQuoteCacheError("cache_io_error", "SQLITE_BUSY", inspectActiveLockHolder(dbPath, lockFileName));
    Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, LOCK_SPIN_SLEEP_MS);
    lockFd = tryOpenResetLockFile(lockPath);
  }
  try { return fn(); } finally { closeFdQuietly(lockFd); removeFileQuietly(lockPath); }
}
