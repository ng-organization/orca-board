import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { acquireWriteLockWithHolder, removeDbFiles } from "./sqlite-cache-error.ts";
import {
  PROCESS_HOLDER_TAG,
  cleanupStaleHolderFiles,
  inspectActiveLockHolder,
  yieldToPendingWriteWaiters,
} from "./sqlite-lock-holder.ts";

const TEST_DB_NAME = "owner-quote.sqlite";
const tempDirs: string[] = [];

function makeTempCacheDir(prefix: string): {
  readonly cacheDir: string;
  readonly dbPath: string;
} {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  const cacheDir = join(dir, "cache");
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  return { cacheDir, dbPath: join(cacheDir, TEST_DB_NAME) };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("handles leftover same-PID holder files without EEXIST and cleans dead PIDs", () => {
  const { cacheDir, dbPath } = makeTempCacheDir("oq-holder-pid-");
  const pid = String(process.pid);
  const legacySamePid = join(cacheDir, `.${TEST_DB_NAME}.holder.${pid}.1`);
  const staleTagSamePid = join(cacheDir, `.${TEST_DB_NAME}.holder.${pid}.deadbeef.1`);
  const exactCollision = join(cacheDir, `.${TEST_DB_NAME}.holder.${pid}.${PROCESS_HOLDER_TAG}.1`);
  const deadForeignPid = join(cacheDir, `.${TEST_DB_NAME}.holder.999999999.cafebabe.1`);

  for (const p of [legacySamePid, staleTagSamePid, exactCollision, deadForeignPid]) {
    writeFileSync(p, `${pid}:update:1\n`, { mode: 0o600 });
  }
  cleanupStaleHolderFiles(dbPath);
  expect([
    existsSync(legacySamePid),
    existsSync(staleTagSamePid),
    existsSync(deadForeignPid),
  ]).toEqual([false, false, false]);

  let preAcquireHolder = inspectActiveLockHolder(dbPath);
  const release = acquireWriteLockWithHolder(dbPath, "repair", () => {
    preAcquireHolder = inspectActiveLockHolder(dbPath);
  });
  try {
    expect(preAcquireHolder).toEqual({ kind: "unregistered" });
    expect(inspectActiveLockHolder(dbPath)).toEqual({
      kind: "toolchain",
      pid: process.pid,
      operation: "repair",
    });
  } finally {
    release();
  }
  expect(inspectActiveLockHolder(dbPath)).toEqual({ kind: "unregistered" });
});

it("yields only to live unacquired waiter files and cleans dead waiter files", () => {
  const { cacheDir, dbPath } = makeTempCacheDir("oq-holder-yield-");
  const deadWaiter = join(cacheDir, `.${TEST_DB_NAME}.holder.999999999.dead0001.1`);
  writeFileSync(deadWaiter, "", { mode: 0o600 });

  expect(yieldToPendingWriteWaiters(dbPath)).toBe(0);
  expect(existsSync(deadWaiter)).toBe(false);

  const parentPid = process.ppid;
  expect(parentPid).toBeGreaterThan(1);
  expect(parentPid).not.toBe(process.pid);

  const liveAcquired = join(cacheDir, `.${TEST_DB_NAME}.holder.${String(parentPid)}.live01.1`);
  writeFileSync(liveAcquired, `${String(parentPid)}:update:1\n`, { mode: 0o600 });
  expect(yieldToPendingWriteWaiters(dbPath)).toBe(0);
  rmSync(liveAcquired, { force: true });

  const liveWaiter = join(cacheDir, `.${TEST_DB_NAME}.holder.${String(parentPid)}.live01.2`);
  writeFileSync(liveWaiter, "", { mode: 0o600 });
  expect(statSync(liveWaiter).mode & 0o777).toBe(0o600);
  expect(yieldToPendingWriteWaiters(dbPath)).toBeGreaterThan(0);
  rmSync(liveWaiter, { force: true });
});

it("removes WAL, SHM, and journal sidecars cleanly alongside main DB file", () => {
  const { dbPath } = makeTempCacheDir("oq-remove-order-");
  const paths = [`${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`, dbPath];
  for (const filePath of paths) {
    writeFileSync(filePath, "stub", { mode: 0o600 });
  }
  removeDbFiles(dbPath);
  expect(paths.map((filePath) => existsSync(filePath))).toEqual([false, false, false, false]);
});
