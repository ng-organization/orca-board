import { randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";

export const LOCK_DIR_NAME = "quota.lock";
const RECLAIM_LOCK_DIR_NAME = "reclaim.lock";
const LOCK_OWNER_FILE_NAME = "owner.toml";
const SYNC_RELEASE_MAX_ATTEMPTS = 60;
const SYNC_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export interface QuotaMutexDeps {
  readonly pid: number;
  readonly now: () => number;
  readonly isPidAlive: (pid: number) => boolean;
  readonly writeNotice: (text: string) => void;
  readonly lockStaleMs: number;
  readonly lockRetryMs: number;
}

interface LockOwner {
  readonly pid: number;
  readonly acquiredAt: number;
  readonly token: string | null;
}

interface LockSnapshot {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
  readonly mtimeNs: bigint;
  readonly owner: LockOwner | null;
  readonly stale: boolean;
}

export function getErrnoCode(err: unknown): string | null {
  return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : null;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = getErrnoCode(err);
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw err;
  }
}

function sleepSyncMs(ms: number): void {
  Atomics.wait(SYNC_WAIT_BUFFER, 0, 0, Math.max(1, ms));
}

export function shouldWakeOnWatchEvent(
  targetFileName: string | undefined,
  filename: string | null,
): boolean {
  return targetFileName === undefined || filename === null || filename === targetFileName;
}

export function waitForDirectoryChange(
  quotaDir: string,
  intervalMs: number,
  targetFileName?: string,
): Promise<void> {
  return new Promise<void>((resolvePromise) => {
    let settled = false;
    let watcher: ReturnType<typeof watch> | null = null;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (watcher !== null) {
        watcher.close();
        watcher = null;
      }
      resolvePromise();
    };
    const onWatchEvent = (eventType: string, filename: string | null): void => {
      if (eventType.length > 0 && shouldWakeOnWatchEvent(targetFileName, filename)) {
        finish();
      }
    };
    const timer = setTimeout(finish, Math.max(10, intervalMs));
    try {
      watcher = watch(quotaDir, { persistent: false }, onWatchEvent);
      watcher.on("error", finish);
    } catch (err: unknown) {
      const code = getErrnoCode(err);
      if (code !== "ENOENT" && code !== "EMFILE" && code !== "ENOSPC") {
        clearTimeout(timer);
        throw err;
      }
    }
  });
}

function parseLockOwner(raw: string): LockOwner | null {
  let doc: Record<string, unknown>;
  try {
    doc = parseToml(raw);
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
  const pid = doc["pid"];
  const acquiredAt = doc["acquired_at"];
  const rawToken = doc["token"];
  if (
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    typeof acquiredAt !== "number" ||
    !Number.isSafeInteger(acquiredAt) ||
    acquiredAt < 0
  ) {
    return null;
  }
  const token = typeof rawToken === "string" && rawToken.length > 0 ? rawToken : null;
  return { pid, acquiredAt, token };
}

function readLockOwner(lockDir: string): LockOwner | null {
  try {
    return parseLockOwner(readFileSync(join(lockDir, LOCK_OWNER_FILE_NAME), "utf8"));
  } catch (err: unknown) {
    const code = getErrnoCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

function writeLockOwner(lockDir: string, pid: number, acquiredAt: number, token: string): void {
  const content =
    `pid = ${String(pid)}\nacquired_at = ${String(acquiredAt)}\ntoken = ${JSON.stringify(token)}\n`;
  writeFileSync(join(lockDir, LOCK_OWNER_FILE_NAME), content, { encoding: "utf8", mode: 0o600 });
}

function inspectLock(lockDir: string, deps: QuotaMutexDeps): LockSnapshot | null {
  const statBefore = lstatSync(lockDir, { bigint: true, throwIfNoEntry: false });
  if (statBefore === undefined) return null;
  const owner = readLockOwner(lockDir);
  const statAfter = lstatSync(lockDir, { bigint: true, throwIfNoEntry: false });
  if (
    statAfter === undefined ||
    statAfter.dev !== statBefore.dev ||
    statAfter.ino !== statBefore.ino ||
    statAfter.birthtimeNs !== statBefore.birthtimeNs
  ) {
    return null;
  }
  const stale =
    owner !== null
      ? !deps.isPidAlive(owner.pid)
      : deps.now() - Number(statAfter.mtimeMs) >= deps.lockStaleMs;
  return {
    dev: statAfter.dev,
    ino: statAfter.ino,
    birthtimeNs: statAfter.birthtimeNs,
    mtimeNs: statAfter.mtimeNs,
    owner,
    stale,
  };
}

function isSameLockSnapshot(a: LockSnapshot, b: LockSnapshot): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.birthtimeNs === b.birthtimeNs &&
    a.mtimeNs === b.mtimeNs &&
    a.owner?.pid === b.owner?.pid &&
    a.owner?.acquiredAt === b.owner?.acquiredAt &&
    a.owner?.token === b.owner?.token
  );
}

function moveAndRemoveLockDir(quotaDir: string, lockDir: string, prefix: string, pid: number): void {
  const target = join(quotaDir, `${prefix}-${String(pid)}-${randomBytes(4).toString("hex")}`);
  try {
    renameSync(lockDir, target);
  } catch (err: unknown) {
    const code = getErrnoCode(err);
    if (code === "ENOENT" || code === "EEXIST" || code === "ENOTEMPTY") return;
    throw err;
  }
  rmSync(target, { recursive: true, force: true });
}

function tryAcquireDirLock(dirPath: string, deps: QuotaMutexDeps): string | null {
  try {
    mkdirSync(dirPath, { mode: 0o700 });
  } catch (err: unknown) {
    if (getErrnoCode(err) === "EEXIST") return null;
    throw err;
  }
  const token = randomBytes(8).toString("hex");
  writeLockOwner(dirPath, deps.pid, deps.now(), token);
  return token;
}

function releaseDirLock(quotaDir: string, dirPath: string, expectedToken: string, pid: number): void {
  const owner = readLockOwner(dirPath);
  if (owner !== null && owner.token !== expectedToken) return;
  moveAndRemoveLockDir(quotaDir, dirPath, "release-lock", pid);
}

function tryHealStaleReclaimLock(quotaDir: string, reclaimLockDir: string, deps: QuotaMutexDeps): void {
  const before = inspectLock(reclaimLockDir, deps);
  if (before === null || !before.stale) return;
  const healLockDir = join(quotaDir, `reclaim-heal-${String(before.dev)}-${String(before.ino)}.lock`);
  const healToken = tryAcquireDirLock(healLockDir, deps);
  if (healToken === null) {
    const healSnap = inspectLock(healLockDir, deps);
    if (healSnap !== null && healSnap.stale) {
      moveAndRemoveLockDir(quotaDir, healLockDir, "stale-heal", deps.pid);
    }
    return;
  }
  try {
    const after = inspectLock(reclaimLockDir, deps);
    if (after !== null && after.stale && isSameLockSnapshot(before, after)) {
      moveAndRemoveLockDir(quotaDir, reclaimLockDir, "stale-reclaim", deps.pid);
    }
  } finally {
    releaseDirLock(quotaDir, healLockDir, healToken, deps.pid);
  }
}

function tryReclaimStaleLock(quotaDir: string, lockDir: string, deps: QuotaMutexDeps): void {
  const before = inspectLock(lockDir, deps);
  if (before === null || !before.stale) return;
  const reclaimLockDir = join(quotaDir, RECLAIM_LOCK_DIR_NAME);
  const reclaimToken = tryAcquireDirLock(reclaimLockDir, deps);
  if (reclaimToken === null) {
    tryHealStaleReclaimLock(quotaDir, reclaimLockDir, deps);
    return;
  }
  try {
    const after = inspectLock(lockDir, deps);
    if (after !== null && after.stale && isSameLockSnapshot(before, after)) {
      moveAndRemoveLockDir(quotaDir, lockDir, "stale-lock", deps.pid);
    }
  } finally {
    releaseDirLock(quotaDir, reclaimLockDir, reclaimToken, deps.pid);
  }
}

function tryAcquireMutexOnce(quotaDir: string, lockDir: string, deps: QuotaMutexDeps): string | null {
  mkdirSync(quotaDir, { recursive: true, mode: 0o700 });
  const token = tryAcquireDirLock(lockDir, deps);
  if (token !== null) return token;
  tryReclaimStaleLock(quotaDir, lockDir, deps);
  return null;
}

export async function withQuotaMutexAsync<T>(
  quotaDir: string,
  deps: QuotaMutexDeps,
  waitTurn: (dir: string, ms: number) => Promise<void>,
  fn: () => T,
): Promise<T> {
  const lockDir = join(quotaDir, LOCK_DIR_NAME);
  let token = tryAcquireMutexOnce(quotaDir, lockDir, deps);
  while (token === null) {
    await waitTurn(quotaDir, deps.lockRetryMs);
    token = tryAcquireMutexOnce(quotaDir, lockDir, deps);
  }
  try {
    return fn();
  } finally {
    releaseDirLock(quotaDir, lockDir, token, deps.pid);
  }
}

export function withQuotaMutexBestEffortSync(
  quotaDir: string,
  deps: QuotaMutexDeps,
  fn: () => void,
): void {
  const lockDir = join(quotaDir, LOCK_DIR_NAME);
  for (let attempt = 0; attempt < SYNC_RELEASE_MAX_ATTEMPTS; attempt += 1) {
    const token = tryAcquireMutexOnce(quotaDir, lockDir, deps);
    if (token !== null) {
      try {
        fn();
      } finally {
        releaseDirLock(quotaDir, lockDir, token, deps.pid);
      }
      return;
    }
    sleepSyncMs(deps.lockRetryMs);
  }
  deps.writeNotice(
    `[test-concurrency] 警告：释放本机测试名额时等待互斥锁超时（PID ${String(deps.pid)}），进程退出后将由后续运行自动回收。\n`,
  );
}
