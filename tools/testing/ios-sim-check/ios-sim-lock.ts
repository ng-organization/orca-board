import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveXdgCacheHome } from "@orca-board/host-runtime";

const LOCK_FILE_NAME = "ios-sim-check.lock";

export interface SingletonLock {
  readonly lockPath: string;
  readonly release: () => void;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") {
      return false;
    }
    if (err instanceof Error && "code" in err && err.code === "EPERM") {
      return true;
    }
    throw err;
  }
}

function isEexistError(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "EEXIST";
}

function readLockPid(lockPath: string): { readonly kind: "empty" } | { readonly kind: "missing" } | { readonly kind: "pid"; readonly pid: number } {
  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf8").trim();
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return { kind: "missing" };
    }
    throw err;
  }
  if (raw.length === 0) return { kind: "empty" };
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) return { kind: "empty" };
  return { kind: "pid", pid: parsed };
}

function tryAtomicLinkLock(lockPath: string, ownerPid: number): boolean {
  const tmpPath = `${lockPath}.${String(ownerPid)}.${String(Date.now())}.${String(Math.random()).slice(2)}.tmp`;
  const fd = openSync(tmpPath, "wx");
  try {
    writeFileSync(fd, `${String(ownerPid)}\n`, "utf8");
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmpPath, lockPath);
    return true;
  } catch (err: unknown) {
    if (isEexistError(err)) return false;
    throw err;
  } finally {
    if (existsSync(tmpPath)) {
      unlinkSync(tmpPath);
    }
  }
}

function createLockHandle(lockPath: string, ownerPid: number): SingletonLock {
  let released = false;
  return {
    lockPath,
    release: () => {
      if (released) return;
      released = true;
      const current = readLockPid(lockPath);
      if (current.kind === "pid" && current.pid === ownerPid) {
        unlinkSync(lockPath);
      }
    },
  };
}

function tryReclaimStaleLock(lockPath: string, stalePid: number): boolean {
  const current = readLockPid(lockPath);
  if (current.kind !== "pid" || current.pid !== stalePid || isPidAlive(stalePid)) {
    return false;
  }
  try {
    unlinkSync(lockPath);
  } catch (err: unknown) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
      throw err;
    }
  }
  return true;
}

export function acquireSingletonLock(
  env: Readonly<Record<string, string | undefined>>,
  lockPathOverride?: string,
): { readonly ok: true; readonly lock: SingletonLock } | { readonly ok: false; readonly reason: string } {
  const lockPath =
    lockPathOverride ?? join(resolveXdgCacheHome({ env }), "orca-board", LOCK_FILE_NAME);
  mkdirSync(join(lockPath, ".."), { recursive: true });
  const ownerPid = process.pid;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (tryAtomicLinkLock(lockPath, ownerPid)) {
      return { ok: true, lock: createLockHandle(lockPath, ownerPid) };
    }
    const existing = readLockPid(lockPath);
    if (existing.kind === "missing") continue;
    if (existing.kind === "empty") {
      return { ok: false, reason: "已有另一个 iOS 模拟器检查进程正在创建锁文件，模拟器一次只能跑一个。" };
    }
    if (isPidAlive(existing.pid)) {
      return {
        ok: false,
        reason: `已有另一个 iOS 模拟器检查进程在运行（PID ${String(existing.pid)}），模拟器一次只能跑一个。`,
      };
    }
    if (attempt === 0) {
      tryReclaimStaleLock(lockPath, existing.pid);
    }
  }
  return { ok: false, reason: "获取 iOS 模拟器检查单例锁失败（存在并发竞争）。" };
}
