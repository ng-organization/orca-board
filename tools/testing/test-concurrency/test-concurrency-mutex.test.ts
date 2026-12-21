import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  shouldWakeOnWatchEvent,
  withQuotaMutexAsync,
  withQuotaMutexBestEffortSync,
  type QuotaMutexDeps,
} from "./test-concurrency-mutex.ts";

const tempDirs: string[] = [];

function createTempQuotaDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-concurrency-mutex-"));
  tempDirs.push(dir);
  return dir;
}

function writeOwnerToml(lockDir: string, pid: number, acquiredAt: number): void {
  writeFileSync(
    join(lockDir, "owner.toml"),
    `pid = ${String(pid)}\nacquired_at = ${String(acquiredAt)}\n`,
    "utf8",
  );
}

function readLockIno(lockDir: string): bigint | null {
  const stat = lstatSync(lockDir, { bigint: true, throwIfNoEntry: false });
  return stat === undefined ? null : stat.ino;
}

function readOwnerText(lockDir: string): string | null {
  const ownerPath = join(lockDir, "owner.toml");
  const stat = lstatSync(ownerPath, { throwIfNoEntry: false });
  return stat === undefined ? null : readFileSync(ownerPath, "utf8");
}

function replaceDirWithOwner(lockDir: string, pid: number, acquiredAt: number): bigint | null {
  rmSync(lockDir, { recursive: true, force: true });
  mkdirSync(lockDir, { mode: 0o700 });
  writeOwnerToml(lockDir, pid, acquiredAt);
  return readLockIno(lockDir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("withQuotaMutexAsync：B 判定旧锁已死后 A 先回收并建新锁时，B 绝不误删 A 的新锁也不双进临界区", async () => {
  const quotaDir = createTempQuotaDir();
  const lockDir = join(quotaDir, "quota.lock");
  mkdirSync(lockDir, { recursive: true });
  writeOwnerToml(lockDir, 99999, 1);

  let aTookOver = false;
  let aHoldingLock = false;
  let aLockIno: bigint | null = null;
  let lockIntactAtFirstWait = false;
  let ownerTextAtFirstWait: string | null = null;
  let enteredWhileAHolding = false;
  let bEnteredCount = 0;
  let waitCalls = 0;

  const depsB: QuotaMutexDeps = {
    pid: 2002,
    now: () => 10_000,
    isPidAlive: (pid) => {
      if (pid === 99999 && !aTookOver) {
        aTookOver = true;
        aLockIno = replaceDirWithOwner(lockDir, 2001, 10_000);
        aHoldingLock = true;
      }
      return pid === 2001 ? aHoldingLock : false;
    },
    writeNotice: () => undefined,
    lockStaleMs: 5_000,
    lockRetryMs: 10,
  };

  await withQuotaMutexAsync(
    quotaDir,
    depsB,
    () => {
      waitCalls += 1;
      if (waitCalls === 1) {
        lockIntactAtFirstWait = aLockIno !== null && readLockIno(lockDir) === aLockIno;
        ownerTextAtFirstWait = readOwnerText(lockDir);
      } else if (waitCalls === 2) {
        rmSync(lockDir, { recursive: true, force: true });
        aHoldingLock = false;
      }
      return Promise.resolve();
    },
    () => {
      bEnteredCount += 1;
      enteredWhileAHolding = aHoldingLock;
    },
  );

  expect(aTookOver).toBe(true);
  expect(lockIntactAtFirstWait).toBe(true);
  expect(ownerTextAtFirstWait).toContain("pid = 2001");
  expect(enteredWhileAHolding).toBe(false);
  expect(bEnteredCount).toBe(1);
  expect(waitCalls).toBe(2);
});

it("withQuotaMutexAsync：回收锁本身因前序回收者崩溃遗留时，可安全自愈并继续回收主锁", async () => {
  const quotaDir = createTempQuotaDir();
  const lockDir = join(quotaDir, "quota.lock");
  const reclaimDir = join(quotaDir, "reclaim.lock");
  mkdirSync(lockDir, { recursive: true });
  mkdirSync(reclaimDir, { recursive: true });
  writeOwnerToml(lockDir, 99999, 1);
  writeOwnerToml(reclaimDir, 88888, 2);

  let entered = false;
  await withQuotaMutexAsync(
    quotaDir,
    {
      pid: 3001,
      now: () => 10_000,
      isPidAlive: (pid) => pid === 3001,
      writeNotice: () => undefined,
      lockStaleMs: 5_000,
      lockRetryMs: 10,
    },
    () => Promise.resolve(),
    () => {
      entered = true;
    },
  );

  expect(entered).toBe(true);
  expect(readLockIno(lockDir)).toBeNull();
  expect(readLockIno(reclaimDir)).toBeNull();
});

it("withQuotaMutexAsync：自愈已死回收锁时遇到并发换主，绝不误删新回收者的回收锁", async () => {
  const quotaDir = createTempQuotaDir();
  const lockDir = join(quotaDir, "quota.lock");
  const reclaimDir = join(quotaDir, "reclaim.lock");
  mkdirSync(lockDir, { recursive: true });
  mkdirSync(reclaimDir, { recursive: true });
  writeOwnerToml(lockDir, 99999, 1);
  writeOwnerToml(reclaimDir, 88888, 2);

  let aTookReclaim = false;
  let aHoldingReclaim = false;
  let aReclaimIno: bigint | null = null;
  let reclaimIntactAtFirstWait = false;
  let waitCalls = 0;

  await withQuotaMutexAsync(
    quotaDir,
    {
      pid: 3002,
      now: () => 10_000,
      isPidAlive: (pid) => {
        if (pid === 88888 && !aTookReclaim) {
          aTookReclaim = true;
          aReclaimIno = replaceDirWithOwner(reclaimDir, 2003, 10_000);
          aHoldingReclaim = true;
        }
        return pid === 2003 ? aHoldingReclaim : pid === 3002;
      },
      writeNotice: () => undefined,
      lockStaleMs: 5_000,
      lockRetryMs: 10,
    },
    () => {
      waitCalls += 1;
      if (waitCalls === 1) {
        reclaimIntactAtFirstWait =
          aReclaimIno !== null && readLockIno(reclaimDir) === aReclaimIno;
        rmSync(reclaimDir, { recursive: true, force: true });
        aHoldingReclaim = false;
      }
      return Promise.resolve();
    },
    () => undefined,
  );

  expect(aTookReclaim).toBe(true);
  expect(reclaimIntactAtFirstWait).toBe(true);
});

it("withQuotaMutexBestEffortSync：同步路径同样在二次核对后拒绝删除已被接管的新锁", () => {
  const quotaDir = createTempQuotaDir();
  const lockDir = join(quotaDir, "quota.lock");
  mkdirSync(lockDir, { recursive: true });
  writeOwnerToml(lockDir, 99999, 1);

  let aTookOver = false;
  let aHoldingLock = false;
  let aLockIno: bigint | null = null;
  let checksAfterTakeover = 0;
  let enteredWhileAHolding = false;
  let entered = false;

  withQuotaMutexBestEffortSync(
    quotaDir,
    {
      pid: 4002,
      now: () => 10_000,
      isPidAlive: (pid) => {
        if (pid === 99999 && !aTookOver) {
          aTookOver = true;
          aLockIno = replaceDirWithOwner(lockDir, 4001, 10_000);
          aHoldingLock = true;
          return false;
        }
        if (pid === 4001 && aHoldingLock) {
          checksAfterTakeover += 1;
          if (checksAfterTakeover >= 2) {
            rmSync(lockDir, { recursive: true, force: true });
            aHoldingLock = false;
            return false;
          }
          return true;
        }
        return false;
      },
      writeNotice: () => undefined,
      lockStaleMs: 5_000,
      lockRetryMs: 1,
    },
    () => {
      entered = true;
      enteredWhileAHolding = aHoldingLock;
    },
  );

  expect(aTookOver).toBe(true);
  expect(aLockIno).not.toBeNull();
  expect(checksAfterTakeover).toBeGreaterThanOrEqual(2);
  expect(enteredWhileAHolding).toBe(false);
  expect(entered).toBe(true);
});

it("shouldWakeOnWatchEvent：仅在账本变更或无文件名兜底时唤醒，忽略锁目录与临时文件抖动", () => {
  expect(shouldWakeOnWatchEvent("leases.toml", "leases.toml")).toBe(true);
  expect(shouldWakeOnWatchEvent("leases.toml", null)).toBe(true);
  expect(shouldWakeOnWatchEvent("leases.toml", "quota.lock")).toBe(false);
  expect(shouldWakeOnWatchEvent("leases.toml", "reclaim.lock")).toBe(false);
  expect(shouldWakeOnWatchEvent("leases.toml", "release-lock-1-abcd")).toBe(false);
  expect(shouldWakeOnWatchEvent("leases.toml", "leases.toml.1.abcd.tmp")).toBe(false);
  expect(shouldWakeOnWatchEvent(undefined, "anything")).toBe(true);
});
