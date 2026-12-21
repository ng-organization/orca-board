import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";

const LOCK_DIR_NAME = "quota.lock";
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

export function getErrnoCode(err: unknown): string | null {
  if (err instanceof Error && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return null;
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

export function waitForDirectoryChange(quotaDir: string, intervalMs: number): Promise<void> {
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
    const timer = setTimeout(finish, Math.max(10, intervalMs));
    try {
      watcher = watch(quotaDir, { persistent: false }, finish);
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

function parseLockOwnerPid(raw: string): number | null {
  const doc = parseToml(raw);
  const pid = doc["pid"];
  const acquiredAt = doc["acquired_at"];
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
  return pid;
}

function isLockStale(lockDir: string, deps: QuotaMutexDeps): boolean {
  const ownerFile = join(lockDir, LOCK_OWNER_FILE_NAME);
  try {
    const raw = readFileSync(ownerFile, "utf8");
    const ownerPid = parseLockOwnerPid(raw);
    if (ownerPid !== null) {
      return !deps.isPidAlive(ownerPid);
    }
  } catch (err: unknown) {
    const code = getErrnoCode(err);
    if (code !== null && code !== "ENOENT" && code !== "ENOTDIR") {
      throw err;
    }
  }
  const stat = statSync(lockDir, { throwIfNoEntry: false });
  if (stat === undefined) return false;
  return deps.now() - stat.mtimeMs >= deps.lockStaleMs;
}

function tryReclaimStaleLock(quotaDir: string, lockDir: string, deps: QuotaMutexDeps): void {
  if (!isLockStale(lockDir, deps)) return;
  const staleTarget = join(
    quotaDir,
    `stale-lock-${String(deps.pid)}-${randomBytes(4).toString("hex")}`,
  );
  try {
    renameSync(lockDir, staleTarget);
  } catch (err: unknown) {
    const code = getErrnoCode(err);
    if (code === "ENOENT" || code === "EEXIST" || code === "ENOTEMPTY") return;
    throw err;
  }
  rmSync(staleTarget, { recursive: true, force: true });
}

function tryAcquireMutexOnce(
  quotaDir: string,
  lockDir: string,
  deps: QuotaMutexDeps,
): boolean {
  mkdirSync(quotaDir, { recursive: true, mode: 0o700 });
  try {
    mkdirSync(lockDir, { mode: 0o700 });
  } catch (err: unknown) {
    if (getErrnoCode(err) !== "EEXIST") throw err;
    tryReclaimStaleLock(quotaDir, lockDir, deps);
    return false;
  }
  const ownerContent = `pid = ${String(deps.pid)}\nacquired_at = ${String(deps.now())}\n`;
  writeFileSync(join(lockDir, LOCK_OWNER_FILE_NAME), ownerContent, {
    encoding: "utf8",
    mode: 0o600,
  });
  return true;
}

function releaseMutex(lockDir: string): void {
  rmSync(lockDir, { recursive: true, force: true });
}

export async function withQuotaMutexAsync<T>(
  quotaDir: string,
  deps: QuotaMutexDeps,
  waitTurn: (dir: string, ms: number) => Promise<void>,
  fn: () => T,
): Promise<T> {
  const lockDir = join(quotaDir, LOCK_DIR_NAME);
  while (!tryAcquireMutexOnce(quotaDir, lockDir, deps)) {
    await waitTurn(quotaDir, deps.lockRetryMs);
  }
  try {
    return fn();
  } finally {
    releaseMutex(lockDir);
  }
}

export function withQuotaMutexBestEffortSync(
  quotaDir: string,
  deps: QuotaMutexDeps,
  fn: () => void,
): void {
  const lockDir = join(quotaDir, LOCK_DIR_NAME);
  for (let attempt = 0; attempt < SYNC_RELEASE_MAX_ATTEMPTS; attempt += 1) {
    if (tryAcquireMutexOnce(quotaDir, lockDir, deps)) {
      try {
        fn();
      } finally {
        releaseMutex(lockDir);
      }
      return;
    }
    sleepSyncMs(deps.lockRetryMs);
  }
  deps.writeNotice(
    `[test-concurrency] 警告：释放本机测试名额时等待互斥锁超时（PID ${String(deps.pid)}），进程退出后将由后续运行自动回收。\n`,
  );
}
