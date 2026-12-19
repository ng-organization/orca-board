import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runQuotaCommand } from "./quota-command.ts";

const tempDirs: string[] = [];
const spawnedPids: number[] = [];

function getErrorCode(err: unknown): string | undefined {
  return err instanceof Error && "code" in err && typeof err.code === "string"
    ? err.code
    : undefined;
}

function isPidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err: unknown) {
    if (getErrorCode(err) === "ESRCH") return true;
    throw err;
  }
}

async function waitForPidFile(filePath: string, timeoutMs: number): Promise<number> {
  return await vi.waitFor(
    () => {
      expect(existsSync(filePath)).toBe(true);
      const pid = Number.parseInt(readFileSync(filePath, "utf8").trim(), 10);
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      return pid;
    },
    { timeout: timeoutMs, interval: 25 },
  );
}

async function waitForEsrch(pid: number, timeoutMs: number): Promise<void> {
  await vi.waitFor(
    () => {
      expect(isPidGone(pid)).toBe(true);
    },
    { timeout: timeoutMs, interval: 25 },
  );
}

function writeLeaderWithStubbornGrandchild(pidFile: string): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-quota-kill-"));
  tempDirs.push(dir);
  const grandchildPath = join(dir, "grandchild.mjs");
  const leaderPath = join(dir, "leader.mjs");
  const grandchildScript = `
import { renameSync, writeFileSync } from "node:fs";

process.on("SIGTERM", () => {});
const tempPidFile = ${JSON.stringify(`${pidFile}.tmp`)};
writeFileSync(tempPidFile, String(process.pid));
renameSync(tempPidFile, ${JSON.stringify(pidFile)});
setInterval(() => {}, 1000);
`;
  const leaderScript = `
import { spawn } from "node:child_process";

spawn(process.execPath, [${JSON.stringify(grandchildPath)}], {
  stdio: "ignore",
  detached: false,
});
process.on("SIGTERM", () => {
  process.exit(0);
});
setInterval(() => {}, 1000);
`;
  writeFileSync(grandchildPath, grandchildScript, "utf8");
  writeFileSync(leaderPath, leaderScript, "utf8");
  return leaderPath;
}

afterEach(() => {
  for (const pid of spawnedPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (err: unknown) {
      if (getErrorCode(err) !== "ESRCH") throw err;
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runQuotaCommand process-group kill regression", () => {
  it("kills a SIGTERM-ignoring stdio-ignored grandchild when leader exits immediately on timeout", async () => {
    const pidDir = mkdtempSync(join(tmpdir(), "orca-quota-pid-"));
    tempDirs.push(pidDir);
    const pidFile = join(pidDir, "grandchild.pid");
    const scriptPath = writeLeaderWithStubbornGrandchild(pidFile);

    const runPromise = runQuotaCommand({
      argv: [process.execPath, scriptPath],
      timeoutMs: 600,
    });
    const grandchildPid = await waitForPidFile(pidFile, 3_000);
    spawnedPids.push(grandchildPid);

    const result = await runPromise;
    expect(result).toMatchObject({ ok: false, reason: "timeout" });
    await waitForEsrch(grandchildPid, 1_000);
  });

  it("kills a SIGTERM-ignoring stdio-ignored grandchild when leader exits immediately on dispose", async () => {
    const pidDir = mkdtempSync(join(tmpdir(), "orca-quota-pid-"));
    tempDirs.push(pidDir);
    const pidFile = join(pidDir, "grandchild.pid");
    const scriptPath = writeLeaderWithStubbornGrandchild(pidFile);
    const activeCancels = new Set<() => void>();

    const runPromise = runQuotaCommand({
      argv: [process.execPath, scriptPath],
      timeoutMs: 10_000,
      activeCancels,
    });
    const grandchildPid = await waitForPidFile(pidFile, 3_000);
    spawnedPids.push(grandchildPid);

    expect(activeCancels.size).toBe(1);
    for (const cancel of [...activeCancels]) {
      cancel();
    }

    const result = await runPromise;
    expect(result).toMatchObject({ ok: false, errorCategory: "disposed" });
    await waitForEsrch(grandchildPid, 1_000);
  });
});
