import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { acquireWriteLockWithHolder, removeDbFiles } from "./sqlite-cache-error.ts";
import {
  PROCESS_HOLDER_TAG,
  RESET_LOCK_FILENAME,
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

  const release = acquireWriteLockWithHolder(dbPath, "repair", () => undefined);
  release();
  expect(readdirSync(cacheDir)).toEqual([]);
});

// The only record shape that releases before the `waiting:` prefix accept as a lock holder.
const LEGACY_HOLDER_RECORD_RE = /^([1-9][0-9]{0,11}):(update|init|repair|reset):([0-9]{1,16})$/u;

it("registers as waiting before acquiring and as held after, readable by older releases, never naming itself", () => {
  const { cacheDir, dbPath } = makeTempCacheDir("oq-holder-states-");
  const snapshot = (): unknown =>
    readdirSync(cacheDir).map((name) => {
      const filePath = join(cacheDir, name);
      const text = readFileSync(filePath, "utf8").trim();
      return {
        text: text.replace(/[0-9]+$/u, "<ms>"),
        legacyHolder: LEGACY_HOLDER_RECORD_RE.test(text),
        mode: statSync(filePath).mode & 0o777,
        inspected: inspectActiveLockHolder(dbPath).kind,
      };
    });
  let whileWaiting: unknown;
  const release = acquireWriteLockWithHolder(dbPath, "update", () => {
    whileWaiting = snapshot();
  });
  const whileHeld = snapshot();
  release();
  const pid = String(process.pid);
  const common = { mode: 0o600, inspected: "unregistered" };
  expect({ whileWaiting, whileHeld, afterRelease: snapshot() }).toEqual({
    whileWaiting: [{ ...common, text: `waiting:${pid}:update:<ms>`, legacyHolder: false }],
    whileHeld: [{ ...common, text: `${pid}:update:<ms>`, legacyHolder: true }],
    afterRelease: [],
  });
});

it("removes its own registration when acquiring fails", () => {
  const { cacheDir, dbPath } = makeTempCacheDir("oq-holder-fail-");
  expect(() =>
    acquireWriteLockWithHolder(dbPath, "update", () => {
      throw new Error("not acquired");
    }),
  ).toThrow("cache_io_error");
  expect(readdirSync(cacheDir)).toEqual([]);
});

it.each([
  { name: "a waiter alone is only a candidate", waiter: "waiting:PID:repair:1", expected: "unconfirmed" },
  { name: "an unfinished waiting record is ignored", waiter: "waiting:PID:rep", expected: "unregistered" },
  { name: "a held record wins over a waiter", waiter: "waiting:PID:repair:1", held: "PID:update:1", expected: "toolchain" },
  { name: "a reset owner is the holder", reset: "PID:reset:1", expected: "toolchain" },
  { name: "a reset owner queued for the write lock is only a candidate", waiter: "waiting:PID:repair:1", reset: "PID:reset:1", expected: "unconfirmed" },
])("inspects other processes: $name", ({ waiter, held, reset, expected }) => {
  const { cacheDir, dbPath } = makeTempCacheDir("oq-holder-inspect-");
  const pid = String(process.ppid);
  const files = {
    [`.${TEST_DB_NAME}.holder.${pid}.live01.1`]: waiter,
    [`.${TEST_DB_NAME}.holder.${pid}.live02.1`]: held,
    [RESET_LOCK_FILENAME]: reset,
  };
  for (const [name, text] of Object.entries(files)) {
    if (text !== undefined) writeFileSync(join(cacheDir, name), text.replace("PID", pid), { mode: 0o600 });
  }
  const operation = reset !== undefined ? "reset" : "update";
  const outcomes: Readonly<Record<string, unknown>> = {
    unconfirmed: { kind: "unconfirmed", candidates: [{ pid: process.ppid, operation: "repair" }] },
    toolchain: { kind: "toolchain", pid: process.ppid, operation },
    unregistered: { kind: "unregistered" },
  };
  expect(inspectActiveLockHolder(dbPath)).toEqual(outcomes[expected]);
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
