import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  acquireUpgradeLock,
  clearUpgradeState,
  hasUpgradeStateFile,
  readUpgradeState,
  resolveUpgradeLockPath,
  resolveUpgradeStatePath,
  writeUpgradeStateAtomic,
} from "./upgrade-lock-state.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-upgrade-lock-"));
  tempDirs.push(dir);
  return join(dir, "state");
}

it("acquires exclusive upgrade.lock with 0600 permissions, blocks live holder without mutating lock, and reclaims dead PID lock", async () => {
  const stateDir = makeStateDir();
  const first = await acquireUpgradeLock({
    stateDir,
    pid: 1001,
    nowIso: "2026-12-19T00:00:00.000Z",
    isProcessAlive: (pid) => pid === 1001,
  });
  expect(first.ok).toBe(true);
  if (!first.ok) throw new Error("expected first lock");
  const lockPath = resolveUpgradeLockPath(stateDir);
  expect(statSync(lockPath).mode & 0o777).toBe(0o600);
  const originalContent = readFileSync(lockPath, "utf8");

  const blocked = await acquireUpgradeLock({
    stateDir,
    pid: 2002,
    nowIso: "2026-12-19T00:01:00.000Z",
    isProcessAlive: (pid) => pid === 1001,
  });
  expect(blocked).toEqual({
    ok: false,
    lockPath,
    holderPid: 1001,
    startedAt: "2026-12-19T00:00:00.000Z",
  });
  expect(readFileSync(lockPath, "utf8")).toBe(originalContent);

  const reclaimed = await acquireUpgradeLock({
    stateDir,
    pid: 3003,
    nowIso: "2026-12-19T00:02:00.000Z",
    isProcessAlive: (pid) => pid === 3003,
  });
  expect(reclaimed.ok).toBe(true);
  if (!reclaimed.ok) throw new Error("expected reclaimed lock");
  expect(reclaimed.reclaimedDeadPid).toBe(1001);

  first.release();
  expect(existsSync(lockPath)).toBe(true);

  reclaimed.release();
  expect(existsSync(lockPath)).toBe(false);
});

it("does not let a stale release remove a replacement lock with the same pid and startedAt", async () => {
  const stateDir = makeStateDir();
  const lockPath = resolveUpgradeLockPath(stateDir);
  const first = await acquireUpgradeLock({
    stateDir,
    pid: 1001,
    nowIso: "2026-12-19T00:00:00.000Z",
    isProcessAlive: () => false,
  });
  expect(first.ok).toBe(true);
  if (!first.ok) throw new Error("expected first lock");

  const replacement = await acquireUpgradeLock({
    stateDir,
    pid: 1001,
    nowIso: "2026-12-19T00:00:00.000Z",
    isProcessAlive: () => false,
  });
  expect(replacement.ok).toBe(true);
  if (!replacement.ok) throw new Error("expected replacement lock");

  first.release();
  expect(existsSync(lockPath)).toBe(true);

  replacement.release();
  expect(existsSync(lockPath)).toBe(false);
});

it("atomically writes, reads, and clears upgrade-state.json with 0600 permissions", async () => {
  const stateDir = makeStateDir();
  expect(hasUpgradeStateFile(stateDir)).toBe(false);
  expect((await readUpgradeState(stateDir)).ok).toBe(false);

  const backupPath = join(stateDir, "..", "backups", "upgrade-before-0.9.0-2026-12-19T00-00-00-000Z.sqlite");
  const statePath = writeUpgradeStateAtomic(stateDir, {
    phase: "verifying",
    fromVersion: "0.9.0",
    toVersion: "0.10.0",
    toReleaseSeq: 10,
    toBuildId: "build-877-new",
    installMethod: "official-script",
    backupPath,
    previousPid: 4242,
    startedAt: "2026-12-19T00:00:00.000Z",
  });
  expect(statePath).toBe(resolveUpgradeStatePath(stateDir));
  expect(statSync(statePath).mode & 0o777).toBe(0o600);
  expect(hasUpgradeStateFile(stateDir)).toBe(true);

  const loaded = await readUpgradeState(stateDir);
  expect(loaded).toEqual({
    ok: true,
    path: statePath,
    state: {
      phase: "verifying",
      fromVersion: "0.9.0",
      toVersion: "0.10.0",
      toReleaseSeq: 10,
      toBuildId: "build-877-new",
      installMethod: "official-script",
      backupPath,
      previousPid: 4242,
      startedAt: "2026-12-19T00:00:00.000Z",
    },
  });

  writeFileSync(statePath, "{broken", "utf8");
  expect(await readUpgradeState(stateDir)).toMatchObject({ ok: false, kind: "invalid" });

  clearUpgradeState(stateDir);
  expect(hasUpgradeStateFile(stateDir)).toBe(false);
});
