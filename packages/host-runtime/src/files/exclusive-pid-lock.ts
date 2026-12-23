import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

const STALE_RECLAIM_GUARD_MS = 5_000;

export interface OwnedFileLock {
  readonly ino: number;
  readonly payload: string;
}

export interface ObservedRawFileLock {
  readonly ino: number;
  readonly mtimeMs: number;
  readonly raw: string;
}

export function isFsErrnoCode(err: unknown, code: string): boolean {
  return err instanceof Error && "code" in err && err.code === code;
}

export function syncDirectoryFd(dirPath: string): void {
  const fd = openSync(dirPath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function isReadableRegularFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) {
      return false;
    }
    accessSync(filePath, fsConstants.R_OK);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err) {
      return false;
    }
    throw err;
  }
}

function buildPidLockPayload(pid: number, startedAt: string): string {
  const lockId = randomBytes(16).toString("hex");
  return `${JSON.stringify({ pid, startedAt, lockId })}\n`;
}

export function tryCreateExclusivePidLock(
  lockPath: string,
  pid: number,
  startedAt: string,
): OwnedFileLock | null {
  const payload = buildPidLockPayload(pid, startedAt);
  let fd: number | null = null;
  let created = false;
  try {
    fd = openSync(lockPath, "wx", 0o600);
    created = true;
    writeSync(fd, payload, 0, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    syncDirectoryFd(dirname(lockPath));
    return { ino: statSync(lockPath).ino, payload };
  } catch (err: unknown) {
    if (fd !== null) {
      closeSync(fd);
    }
    if (created) {
      rmSync(lockPath, { force: true });
    }
    if (isFsErrnoCode(err, "EEXIST")) {
      return null;
    }
    throw err;
  }
}

export function readRawLockSnapshot(lockPath: string): ObservedRawFileLock | null {
  try {
    const info = statSync(lockPath);
    const raw = readFileSync(lockPath, "utf8");
    return { ino: info.ino, mtimeMs: info.mtimeMs, raw };
  } catch (err: unknown) {
    if (isFsErrnoCode(err, "ENOENT")) {
      return null;
    }
    throw err;
  }
}

export function createOwnedLockReleaseCallback(
  lockPath: string,
  owned: OwnedFileLock,
): () => void {
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    try {
      if (
        statSync(lockPath).ino === owned.ino &&
        readFileSync(lockPath, "utf8") === owned.payload
      ) {
        rmSync(lockPath, { force: true });
      }
    } catch (err: unknown) {
      if (!isFsErrnoCode(err, "ENOENT")) {
        throw err;
      }
    }
  };
}

async function tryAcquireReclaimSidecar(
  reclaimPath: string,
  ownerPid: number,
  isProcessAlive: (pid: number) => boolean | Promise<boolean>,
): Promise<(() => void) | null> {
  const token = `${String(ownerPid)}:${randomBytes(8).toString("hex")}`;
  try {
    const fd = openSync(reclaimPath, "wx", 0o600);
    writeSync(fd, token, 0, "utf8");
    closeSync(fd);
    return () => {
      try {
        if (readFileSync(reclaimPath, "utf8") === token) {
          rmSync(reclaimPath, { force: true });
        }
      } catch (err: unknown) {
        if (!isFsErrnoCode(err, "ENOENT")) {
          throw err;
        }
      }
    };
  } catch (err: unknown) {
    if (!isFsErrnoCode(err, "EEXIST")) {
      throw err;
    }
  }
  try {
    const info = statSync(reclaimPath);
    const guardPid = Number.parseInt(readFileSync(reclaimPath, "utf8").split(":")[0] ?? "", 10);
    const dead = Number.isInteger(guardPid) && guardPid > 0 && !(await isProcessAlive(guardPid));
    if (
      (dead || Date.now() - info.mtimeMs > STALE_RECLAIM_GUARD_MS) &&
      statSync(reclaimPath).ino === info.ino
    ) {
      rmSync(reclaimPath, { force: true });
    }
  } catch (err: unknown) {
    if (!isFsErrnoCode(err, "ENOENT")) {
      throw err;
    }
  }
  return null;
}

export async function tryAtomicallyReplaceStalePidLock(params: {
  readonly lockPath: string;
  readonly lockFileName: string;
  readonly observed: ObservedRawFileLock;
  readonly ownerPid: number;
  readonly startedAt: string;
  readonly isProcessAlive: (pid: number) => boolean | Promise<boolean>;
}): Promise<OwnedFileLock | null> {
  const releaseGuard = await tryAcquireReclaimSidecar(
    `${params.lockPath}.reclaim`,
    params.ownerPid,
    params.isProcessAlive,
  );
  if (releaseGuard === null) {
    return null;
  }
  const tmpPath = join(
    dirname(params.lockPath),
    `.${params.lockFileName}.${randomBytes(5).toString("hex")}.tmp`,
  );
  let fd: number | null = null;
  try {
    if (
      statSync(params.lockPath).ino !== params.observed.ino ||
      readFileSync(params.lockPath, "utf8") !== params.observed.raw
    ) {
      return null;
    }
    const payload = buildPidLockPayload(params.ownerPid, params.startedAt);
    fd = openSync(tmpPath, "w", 0o600);
    writeSync(fd, payload, 0, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, params.lockPath);
    syncDirectoryFd(dirname(params.lockPath));
    return { ino: statSync(params.lockPath).ino, payload };
  } catch (err: unknown) {
    if (fd !== null) {
      closeSync(fd);
    }
    rmSync(tmpPath, { force: true });
    if (isFsErrnoCode(err, "ENOENT")) {
      return null;
    }
    throw err;
  } finally {
    releaseGuard();
  }
}
