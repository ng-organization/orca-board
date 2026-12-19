import { randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { getErrorCode } from "./types.ts";

export const RESET_LOCK_FILENAME = ".owner-quote-reset.lock";
export const PROCESS_HOLDER_TAG = randomBytes(4).toString("hex");

const STALE_RESET_LOCK_MS = 120_000;
const DEAD_PID_GRACE_MS = 100;
const LOCK_SPIN_SLEEP_MS = 10;
const YIELD_MAX_STEPS = 12;
const MAX_HOLDER_OPEN_ATTEMPTS = 8;
const HOLDER_RECORD_RE = /^([1-9][0-9]{0,11}):(update|init|repair|reset):([0-9]{1,16})$/u;
const POSITIVE_PID_RE = /^[1-9][0-9]{0,11}$/u;
const SLEEP_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

let nextHolderSeq = 0;

export type OwnerQuoteLockOperation = "update" | "init" | "repair" | "reset";

export type OwnerQuoteLockHolder =
  | { readonly kind: "toolchain"; readonly pid: number; readonly operation: OwnerQuoteLockOperation }
  | { readonly kind: "unregistered" };

interface ParsedHolderFileName {
  readonly pid: number;
  readonly tag: string | null;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return getErrorCode(err) === "EPERM";
  }
}

function parseOperationToken(raw: string | undefined): OwnerQuoteLockOperation | null {
  if (raw === "update" || raw === "init" || raw === "repair" || raw === "reset") return raw;
  return null;
}

function parseHolderRecord(
  raw: string,
): { readonly pid: number; readonly operation: OwnerQuoteLockOperation } | null {
  const match = HOLDER_RECORD_RE.exec(raw.trim());
  const pidText = match?.[1];
  const operation = parseOperationToken(match?.[2]);
  if (pidText === undefined || operation === null) return null;
  const pid = Number.parseInt(pidText, 10);
  return Number.isSafeInteger(pid) && pid > 0 ? { pid, operation } : null;
}

function holderFilePrefix(dbPath: string): string {
  return `.${basename(dbPath)}.holder.`;
}

function parseHolderFileName(fileName: string, prefix: string): ParsedHolderFileName | null {
  if (!fileName.startsWith(prefix)) return null;
  const segments = fileName.slice(prefix.length).split(".");
  const pidSegment = segments[0] ?? "";
  if (!POSITIVE_PID_RE.test(pidSegment)) return null;
  const pid = Number.parseInt(pidSegment, 10);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const tag = segments.length >= 3 ? (segments[1] ?? null) : null;
  return { pid, tag };
}

function isStaleHolderEntry(entry: ParsedHolderFileName): boolean {
  if (entry.pid === process.pid) return entry.tag !== PROCESS_HOLDER_TAG;
  return !isPidAlive(entry.pid);
}

export function removeFileQuietly(filePath: string): void {
  try {
    rmSync(filePath, { force: true });
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
  }
}

export function closeFdQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
  }
}

function readHolderFileQuietly(
  filePath: string,
): { readonly pid: number; readonly operation: OwnerQuoteLockOperation } | null {
  try {
    return parseHolderRecord(readFileSync(filePath, "utf8"));
  } catch (err: unknown) {
    if (getErrorCode(err) === "ENOENT") return null;
    if (!(err instanceof Error)) throw err;
    return null;
  }
}

function listDirEntriesQuietly(dirPath: string): readonly string[] {
  try {
    return readdirSync(dirPath);
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
    return [];
  }
}

export function cleanupStaleHolderFiles(dbPath: string): void {
  const dir = dirname(dbPath);
  const prefix = holderFilePrefix(dbPath);
  for (const name of listDirEntriesQuietly(dir)) {
    const parsed = parseHolderFileName(name, prefix);
    if (parsed !== null && isStaleHolderEntry(parsed)) {
      removeFileQuietly(join(dir, name));
    }
  }
}

function hasWaitingUnacquiredProcess(dbPath: string): boolean {
  const dir = dirname(dbPath);
  const prefix = holderFilePrefix(dbPath);
  let hasWaiter = false;
  for (const name of listDirEntriesQuietly(dir)) {
    const parsed = parseHolderFileName(name, prefix);
    if (parsed === null || parsed.pid === process.pid) continue;
    const fullPath = join(dir, name);
    if (!isPidAlive(parsed.pid)) {
      removeFileQuietly(fullPath);
      continue;
    }
    if (readHolderFileQuietly(fullPath) !== null) return false;
    hasWaiter = true;
  }
  return hasWaiter;
}

export function yieldToPendingWriteWaiters(dbPath: string): number {
  let yieldedSteps = 0;
  for (let step = 0; step < YIELD_MAX_STEPS; step += 1) {
    if (!hasWaitingUnacquiredProcess(dbPath)) return yieldedSteps;
    yieldedSteps += 1;
    Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, LOCK_SPIN_SLEEP_MS);
  }
  return yieldedSteps;
}

export function inspectActiveLockHolder(
  dbPath: string,
  resetLockFileName: string = RESET_LOCK_FILENAME,
): OwnerQuoteLockHolder {
  const dir = dirname(dbPath);
  const resetHolder = readHolderFileQuietly(join(dir, resetLockFileName));
  if (resetHolder !== null && isPidAlive(resetHolder.pid)) {
    return { kind: "toolchain", pid: resetHolder.pid, operation: resetHolder.operation };
  }
  const prefix = holderFilePrefix(dbPath);
  for (const name of listDirEntriesQuietly(dir)) {
    const entry = parseHolderFileName(name, prefix);
    if (entry === null) continue;
    const fullPath = join(dir, name);
    if (isStaleHolderEntry(entry)) {
      removeFileQuietly(fullPath);
      continue;
    }
    const record = readHolderFileQuietly(fullPath);
    if (record === null) continue;
    if (isPidAlive(record.pid)) {
      return { kind: "toolchain", pid: record.pid, operation: record.operation };
    }
    removeFileQuietly(fullPath);
  }
  return { kind: "unregistered" };
}

export function openHolderFileForWriteLock(
  dbPath: string,
): { readonly fd: number; readonly holderPath: string } {
  const dir = dirname(dbPath);
  const prefix = holderFilePrefix(dbPath);
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_HOLDER_OPEN_ATTEMPTS; attempt += 1) {
    nextHolderSeq += 1;
    const fileName = `${prefix}${String(process.pid)}.${PROCESS_HOLDER_TAG}.${String(nextHolderSeq)}`;
    const holderPath = join(dir, fileName);
    try {
      const fd = openSync(holderPath, "wx", 0o600);
      fchmodSync(fd, 0o600);
      return { fd, holderPath };
    } catch (err: unknown) {
      lastError = err;
      if (getErrorCode(err) === "EEXIST") {
        removeFileQuietly(holderPath);
        continue;
      }
      throw err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Unable to allocate lock holder file");
}

export function recordAndCloseAcquiredHolder(
  fd: number,
  operation: OwnerQuoteLockOperation,
): void {
  const line = `${String(process.pid)}:${operation}:${String(Date.now())}\n`;
  writeSync(fd, line, 0, "utf8");
  closeSync(fd);
}

function tryClearStaleResetLock(lockPath: string): void {
  try {
    const ageMs = Date.now() - statSync(lockPath).mtimeMs;
    if (ageMs > STALE_RESET_LOCK_MS) {
      removeFileQuietly(lockPath);
      return;
    }
    if (ageMs <= DEAD_PID_GRACE_MS) return;
    const parsed = readHolderFileQuietly(lockPath);
    if (parsed !== null && !isPidAlive(parsed.pid)) {
      removeFileQuietly(lockPath);
    }
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
  }
}

function tryOpenResetLockFd(lockPath: string): number | null {
  let fd: number | null = null;
  try {
    fd = openSync(lockPath, "wx", 0o600);
    fchmodSync(fd, 0o600);
    writeSync(fd, `${String(process.pid)}:reset:${String(Date.now())}\n`, 0, "utf8");
    return fd;
  } catch (err: unknown) {
    if (fd !== null) closeFdQuietly(fd);
    if (getErrorCode(err) === "EEXIST") return null;
    throw err;
  }
}

export function waitForResetLockFd(
  dbPath: string,
  timeoutMs: number,
  lockFileName: string = RESET_LOCK_FILENAME,
):
  | { readonly kind: "acquired"; readonly fd: number; readonly lockPath: string }
  | { readonly kind: "timeout"; readonly holder: OwnerQuoteLockHolder } {
  const lockPath = join(dirname(dbPath), lockFileName);
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let lockFd = tryOpenResetLockFd(lockPath);
  while (lockFd === null) {
    tryClearStaleResetLock(lockPath);
    if (Date.now() >= deadline) {
      return { kind: "timeout", holder: inspectActiveLockHolder(dbPath, lockFileName) };
    }
    Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, LOCK_SPIN_SLEEP_MS);
    lockFd = tryOpenResetLockFd(lockPath);
  }
  return { kind: "acquired", fd: lockFd, lockPath };
}
