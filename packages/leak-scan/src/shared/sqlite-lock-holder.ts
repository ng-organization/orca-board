import { randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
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
/**
 * A held record is `<pid>:<operation>:<ms>`; a queued one carries the `waiting:` prefix.
 * Releases that predate the prefix accept only the held form, so they read a queued record
 * exactly like the empty file they used to write while waiting: a waiter, never a holder.
 */
const WAITING_PREFIX = "waiting:";
const HOLDER_RECORD_RE = /^(waiting:)?([1-9][0-9]{0,11}):(update|init|repair|reset):([0-9]{1,16})$/u;
const POSITIVE_PID_RE = /^[1-9][0-9]{0,11}$/u;
const SLEEP_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

let nextHolderSeq = 0;

export type OwnerQuoteLockOperation = "update" | "init" | "repair" | "reset";

export interface OwnerQuoteLockProcess {
  readonly pid: number;
  readonly operation: OwnerQuoteLockOperation;
}

/**
 * `unconfirmed`: nobody has a held record, but these live toolchain processes registered as
 * waiting. One of them may have just taken the lock, or an unregistered process may hold it.
 */
export type OwnerQuoteLockHolder =
  | ({ readonly kind: "toolchain" } & OwnerQuoteLockProcess)
  | { readonly kind: "unconfirmed"; readonly candidates: readonly OwnerQuoteLockProcess[] }
  | { readonly kind: "unregistered" };

interface HolderRecord extends OwnerQuoteLockProcess {
  readonly state: "held" | "waiting";
}

export interface LockRegistration extends OwnerQuoteLockProcess {
  readonly holderPath: string;
}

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

function parseHolderRecord(raw: string): HolderRecord | null {
  const match = HOLDER_RECORD_RE.exec(raw.trim());
  const pidText = match?.[2];
  const operation = parseOperationToken(match?.[3]);
  if (pidText === undefined || operation === null) return null;
  const pid = Number.parseInt(pidText, 10);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return { state: match?.[1] === undefined ? "held" : "waiting", pid, operation };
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

function readHolderFileQuietly(filePath: string): HolderRecord | null {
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
    if (readHolderFileQuietly(fullPath)?.state === "held") return false;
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

/** Records of other live processes; the inspecting process is never its own suspect. */
function listOtherLiveRecords(dbPath: string): readonly HolderRecord[] {
  const dir = dirname(dbPath);
  const prefix = holderFilePrefix(dbPath);
  const records: HolderRecord[] = [];
  for (const name of listDirEntriesQuietly(dir)) {
    const entry = parseHolderFileName(name, prefix);
    if (entry === null) continue;
    const fullPath = join(dir, name);
    if (isStaleHolderEntry(entry)) {
      removeFileQuietly(fullPath);
      continue;
    }
    const record = readHolderFileQuietly(fullPath);
    if (record === null || record.pid === process.pid) continue;
    if (isPidAlive(record.pid)) records.push(record);
    else removeFileQuietly(fullPath);
  }
  return records;
}

function readOtherLiveResetHolder(lockPath: string): OwnerQuoteLockProcess | null {
  const record = readHolderFileQuietly(lockPath);
  if (record === null || record.pid === process.pid || !isPidAlive(record.pid)) return null;
  return { pid: record.pid, operation: record.operation };
}

export function inspectActiveLockHolder(
  dbPath: string,
  resetLockFileName: string = RESET_LOCK_FILENAME,
): OwnerQuoteLockHolder {
  const resetHolder = readOtherLiveResetHolder(join(dirname(dbPath), resetLockFileName));
  const records = listOtherLiveRecords(dbPath);
  const waiting = new Map<number, OwnerQuoteLockProcess>();
  for (const { state, pid, operation } of records) {
    if (state === "waiting") waiting.set(pid, { pid, operation });
  }
  // A process resetting the database can itself be queued for the SQLite write lock.
  if (resetHolder !== null && !waiting.has(resetHolder.pid)) {
    return { kind: "toolchain", ...resetHolder };
  }
  const held = records.find((record) => record.state === "held");
  if (held !== undefined) return { kind: "toolchain", pid: held.pid, operation: held.operation };
  if (waiting.size > 0) return { kind: "unconfirmed", candidates: [...waiting.values()] };
  return { kind: "unregistered" };
}

/**
 * Publishes `line` at `holderPath` by renaming a finished file over it, so a process stopped at
 * any point leaves either the previous record or the new one, never a partial one. The temporary
 * name still parses as a holder file, which lets every release clean it up once its owner dies.
 */
function publishHolderRecord(holderPath: string, line: string): void {
  const tempPath = `${holderPath}.next`;
  removeFileQuietly(tempPath);
  try {
    const fd = openSync(tempPath, "wx", 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeSync(fd, line, 0, "utf8");
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, holderPath);
  } catch (err: unknown) {
    removeFileQuietly(tempPath);
    throw err;
  }
}

function formatHeldRecord(pid: number, operation: OwnerQuoteLockOperation): string {
  return `${String(pid)}:${operation}:${String(Date.now())}\n`;
}

/** Call before trying to take the write lock: from here on others can name this process. */
export function registerLockWaiter(
  dbPath: string,
  operation: OwnerQuoteLockOperation,
): LockRegistration {
  const { pid } = process;
  nextHolderSeq += 1;
  const fileName = `${holderFilePrefix(dbPath)}${String(pid)}.${PROCESS_HOLDER_TAG}.${String(nextHolderSeq)}`;
  const holderPath = join(dirname(dbPath), fileName);
  publishHolderRecord(holderPath, `${WAITING_PREFIX}${formatHeldRecord(pid, operation)}`);
  return { holderPath, pid, operation };
}

/** Call once the write lock is actually held. */
export function markLockHeld(registration: LockRegistration): void {
  publishHolderRecord(
    registration.holderPath,
    formatHeldRecord(registration.pid, registration.operation),
  );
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
    writeSync(fd, formatHeldRecord(process.pid, "reset"), 0, "utf8");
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
      const resetHolder = readOtherLiveResetHolder(lockPath);
      const holder: OwnerQuoteLockHolder =
        resetHolder !== null
          ? { kind: "toolchain", ...resetHolder }
          : inspectActiveLockHolder(dbPath, lockFileName);
      return { kind: "timeout", holder };
    }
    Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, LOCK_SPIN_SLEEP_MS);
    lockFd = tryOpenResetLockFd(lockPath);
  }
  return { kind: "acquired", fd: lockFd, lockPath };
}
