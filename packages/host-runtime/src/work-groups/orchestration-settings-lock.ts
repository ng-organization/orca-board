import { join } from "node:path";
import { ORCHESTRATION_OVERRIDE_FILE_NAME } from "../config/orchestration-config.ts";
import {
  createOwnedLockReleaseCallback,
  isFsErrnoCode,
  readRawLockSnapshot,
  tryAtomicallyReplaceStalePidLock,
  tryCreateExclusivePidLock,
  type ObservedRawFileLock,
} from "../files/exclusive-pid-lock.ts";

const LOCK_FILE_NAME = `.${ORCHESTRATION_OVERRIDE_FILE_NAME}.lock`;
const MAX_ATTEMPTS = 200;
const RETRY_DELAY_MS = 50;
const UNREADABLE_GRACE_MS = 1_000;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (isFsErrnoCode(err, "ESRCH")) return false;
    if (isFsErrnoCode(err, "EPERM")) return true;
    throw err;
  }
}

function isAbandoned(observed: ObservedRawFileLock): boolean {
  const pid = Number(/"pid":(\d+)/u.exec(observed.raw)?.[1] ?? "0");
  return pid > 0 ? !isProcessAlive(pid) : Date.now() - observed.mtimeMs > UNREADABLE_GRACE_MS;
}

function sleepBeforeRetry(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, RETRY_DELAY_MS);
  });
}

export async function acquireSettingsLock(configDir: string, wait: () => Promise<void> = sleepBeforeRetry): Promise<(() => void) | null> {
  const lockPath = join(configDir, LOCK_FILE_NAME);
  const startedAt = new Date().toISOString();
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const created = tryCreateExclusivePidLock(lockPath, process.pid, startedAt);
    if (created !== null) return createOwnedLockReleaseCallback(lockPath, created);
    const observed = readRawLockSnapshot(lockPath);
    if (observed === null) continue;
    const takenOver = isAbandoned(observed)
      ? await tryAtomicallyReplaceStalePidLock({
          lockPath, lockFileName: LOCK_FILE_NAME, observed, ownerPid: process.pid, startedAt, isProcessAlive,
        })
      : null;
    if (takenOver !== null) return createOwnedLockReleaseCallback(lockPath, takenOver);
    await wait();
  }
  return null;
}
