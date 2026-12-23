import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tryCreateExclusivePidLock } from "./exclusive-pid-lock.ts";
import { acquireUpgradeLock, resolveUpgradeLockPath } from "../release/upgrade-lock-state.ts";

const tempRoots: string[] = [];

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("exclusive-pid-lock concurrent dead-PID & corrupt-lock reclamation", () => {
  it("reclaims a dead-PID lock concurrently without deleting the winner's new lock", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "orca-lock-race-"));
    tempRoots.push(stateDir);
    const lockPath = resolveUpgradeLockPath(stateDir);
    writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: 999_991, startedAt: "2026-01-01T00:00:00.000Z" })}\n`,
      "utf8",
    );

    let enteredCount = 0;
    let releaseBarrier: (() => void) | null = null;
    const bothSawDeadPid = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const isProcessAlive = async (pid: number): Promise<boolean> => {
      if (pid === 999_991) {
        enteredCount += 1;
        if (enteredCount >= 2 && releaseBarrier !== null) releaseBarrier();
        await bothSawDeadPid;
        return false;
      }
      return pid === 2001 || pid === 2002;
    };

    const [first, second] = await Promise.all([
      acquireUpgradeLock({ stateDir, pid: 2001, isProcessAlive }),
      acquireUpgradeLock({ stateDir, pid: 2002, isProcessAlive }),
    ]);

    expect([first, second].filter((r) => r.ok)).toHaveLength(1);
    const winner = first.ok ? first : second;
    const loser = first.ok ? second : first;
    const winnerPid = first.ok ? 2001 : 2002;
    expect(loser).toMatchObject({ ok: false, holderPid: winnerPid });

    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, "utf8")).toContain(`"pid":${String(winnerPid)}`);

    if (winner.ok) winner.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it("reclaims empty and corrupt lock files once older than the short write grace window", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "orca-lock-corrupt-"));
    tempRoots.push(stateDir);
    const lockPath = resolveUpgradeLockPath(stateDir);
    const pastDate = new Date(Date.now() - 10_000);

    for (const badPayload of ["", "{corrupt-json"]) {
      writeFileSync(lockPath, badPayload, "utf8");
      utimesSync(lockPath, pastDate, pastDate);

      const acquired = await acquireUpgradeLock({
        stateDir,
        pid: 3301,
        isProcessAlive: () => true,
      });
      expect(acquired.ok).toBe(true);
      expect(existsSync(lockPath)).toBe(true);
      if (acquired.ok) acquired.release();
      expect(existsSync(lockPath)).toBe(false);
    }
  });
});

it("removes the lock file it just created when it cannot finish writing it", () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-lock-unfinished-"));
  tempRoots.push(dir);
  // Creating files works, but the directory cannot be opened to flush the new entry to disk.
  chmodSync(dir, 0o300);
  try {
    expect(() => tryCreateExclusivePidLock(join(dir, "x.lock"), 2001, "2026-01-01T00:00:00.000Z")).toThrow(/EACCES/u);
  } finally {
    chmodSync(dir, 0o700);
  }
  expect(readdirSync(dir)).toEqual([]);
});
