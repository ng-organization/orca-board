import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFakeGh } from "./github-cli-test-fixture.ts";
import { isProcessAlive } from "../testing/host-process-inspection-test-fixture.ts";
import { runGhRawProcess } from "./github-cli-process.ts";

const tempDirs: string[] = [];
const trackedPids: number[] = [];

function getErrorCode(err: unknown): string | undefined {
  return err instanceof Error && "code" in err && typeof err.code === "string"
    ? err.code
    : undefined;
}

function isProcessGroupGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (err: unknown) {
    if (getErrorCode(err) === "ESRCH") return true;
    throw err;
  }
}

function forceKillIfAlive(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch (err: unknown) {
      const code = getErrorCode(err);
      if (code !== "ESRCH" && code !== "EPERM") throw err;
    }
  }
}

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeExecutableScript(filePath: string, source: string): void {
  writeFileSync(filePath, source, { encoding: "utf8", mode: 0o755 });
  chmodSync(filePath, 0o755);
}

async function waitForPidPair(filePath: string, timeoutMs: number): Promise<readonly [number, number]> {
  return await vi.waitFor(
    () => {
      expect(existsSync(filePath)).toBe(true);
      const pids = readFileSync(filePath, "utf8")
        .trim()
        .split("\n")
        .map((line) => Number.parseInt(line.trim(), 10))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
      expect(pids).toHaveLength(2);
      const leaderPid = pids[0];
      const grandchildPid = pids[1];
      if (leaderPid === undefined || grandchildPid === undefined) {
        throw new Error("Expected leader and grandchild PIDs");
      }
      return [leaderPid, grandchildPid] as const;
    },
    { timeout: timeoutMs, interval: 20 },
  );
}

function writeLeaderAndStubbornGrandchild(options: {
  readonly leaderIgnoresSigterm: boolean;
  readonly grandchildStdio: "ignore" | "inherit";
}): { readonly ghCommand: string; readonly pidFile: string } {
  const dir = makeTempDir("orca-gh-proc-group-");
  const ghCommand = join(dir, "gh");
  const grandchildScript = join(dir, "grandchild.cjs");
  const pidFile = join(dir, "pids.txt");
  const tempPidFile = `${pidFile}.tmp`;

  writeFileSync(
    grandchildScript,
    [
      `const fs = require("node:fs");`,
      `process.on("SIGTERM", () => {});`,
      `const leaderPid = process.argv[2];`,
      `fs.writeFileSync(${JSON.stringify(tempPidFile)}, leaderPid + "\\n" + String(process.pid), "utf8");`,
      `fs.renameSync(${JSON.stringify(tempPidFile)}, ${JSON.stringify(pidFile)});`,
      `setInterval(() => {}, 1000);`,
    ].join("\n"),
    "utf8",
  );

  const leaderSigtermBody = options.leaderIgnoresSigterm ? "" : "process.exit(0);";
  writeExecutableScript(
    ghCommand,
    [
      `#!${process.execPath}`,
      `const { spawn } = require("node:child_process");`,
      `process.on("SIGTERM", () => { ${leaderSigtermBody} });`,
      `spawn(process.execPath, [${JSON.stringify(grandchildScript)}, String(process.pid)], { stdio: ${JSON.stringify(options.grandchildStdio)} });`,
      `setInterval(() => {}, 1000);`,
    ].join("\n"),
  );

  return { ghCommand, pidFile };
}

function writeOverflowFakeGh(): { readonly ghCommand: string; readonly pidFile: string } {
  const dir = makeTempDir("orca-gh-overflow-");
  const ghCommand = join(dir, "gh");
  const pidFile = join(dir, "leader.pid");
  writeExecutableScript(
    ghCommand,
    [
      `#!${process.execPath}`,
      `const fs = require("node:fs");`,
      `process.on("SIGTERM", () => {});`,
      `const temp = ${JSON.stringify(pidFile)} + "." + process.pid + ".tmp";`,
      `fs.writeFileSync(temp, String(process.pid), "utf8");`,
      `fs.renameSync(temp, ${JSON.stringify(pidFile)});`,
      `const chunk = Buffer.alloc(1024 * 1024, "a");`,
      `let written = 0;`,
      `function pump() {`,
      `  while (written < 18) {`,
      `    written += 1;`,
      `    if (!process.stdout.write(chunk)) {`,
      `      process.stdout.once("drain", pump);`,
      `      return;`,
      `    }`,
      `  }`,
      `}`,
      `pump();`,
      `setInterval(() => {}, 1000);`,
    ].join("\n"),
  );
  return { ghCommand, pidFile };
}

afterEach(() => {
  for (const pid of trackedPids.splice(0)) {
    forceKillIfAlive(pid);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runGhRawProcess leader-exit SIGKILL escalation", () => {
  it("escalates to SIGKILL and waits for group exit when leader exits on SIGTERM but grandchild ignores SIGTERM", async () => {
    const { ghCommand, pidFile } = writeLeaderAndStubbornGrandchild({
      leaderIgnoresSigterm: false,
      grandchildStdio: "ignore",
    });

    const runPromise = runGhRawProcess({
      ghCommand,
      argv: [],
      timeoutMs: 500,
    });
    const [leaderPid, grandchildPid] = await waitForPidPair(pidFile, 3_000);
    trackedPids.push(leaderPid, grandchildPid);

    const result = await runPromise;
    expect(result.timedOut).toBe(true);
    expect(isProcessAlive(leaderPid)).toBe(false);
    expect(isProcessAlive(grandchildPid)).toBe(false);
    expect(isProcessGroupGone(leaderPid)).toBe(true);
  });

  it("escalates to SIGKILL and waits for group exit on dispose when leader exits on SIGTERM", async () => {
    const { ghCommand, pidFile } = writeLeaderAndStubbornGrandchild({
      leaderIgnoresSigterm: false,
      grandchildStdio: "ignore",
    });
    const activeCancels = new Set<() => void>();

    const runPromise = runGhRawProcess({
      ghCommand,
      argv: [],
      timeoutMs: 10_000,
      activeCancels,
    });
    const [leaderPid, grandchildPid] = await waitForPidPair(pidFile, 3_000);
    trackedPids.push(leaderPid, grandchildPid);

    expect(activeCancels.size).toBe(1);
    for (const cancel of [...activeCancels]) {
      cancel();
    }

    const result = await runPromise;
    expect(result.disposed).toBe(true);
    expect(isProcessAlive(leaderPid)).toBe(false);
    expect(isProcessAlive(grandchildPid)).toBe(false);
    expect(isProcessGroupGone(leaderPid)).toBe(true);
  });
});

describe("runGhRawProcess post-SIGKILL drain and stdout overflow escalation", () => {
  it("waits until process group drains after SIGKILL when both leader and stdio-ignored grandchild ignore SIGTERM", async () => {
    const { ghCommand, pidFile } = writeLeaderAndStubbornGrandchild({
      leaderIgnoresSigterm: true,
      grandchildStdio: "ignore",
    });

    const runPromise = runGhRawProcess({
      ghCommand,
      argv: [],
      timeoutMs: 500,
    });
    const [leaderPid, grandchildPid] = await waitForPidPair(pidFile, 3_000);
    trackedPids.push(leaderPid, grandchildPid);

    const result = await runPromise;
    expect(result.timedOut).toBe(true);
    expect(isProcessAlive(leaderPid)).toBe(false);
    expect(isProcessAlive(grandchildPid)).toBe(false);
    expect(isProcessGroupGone(leaderPid)).toBe(true);
  });

  it("escalates stdout overflow termination to SIGKILL when child ignores SIGTERM", async () => {
    const { ghCommand, pidFile } = writeOverflowFakeGh();
    const startedAt = Date.now();
    const result = await runGhRawProcess({
      ghCommand,
      argv: [],
      timeoutMs: 8_000,
      failOnStdoutOverflow: true,
    });
    const elapsedMs = Date.now() - startedAt;
    const leaderPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
    trackedPids.push(leaderPid);

    expect(result.stdoutOverflow).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(elapsedMs).toBeLessThan(3_000);
    expect(isProcessAlive(leaderPid)).toBe(false);
    expect(isProcessGroupGone(leaderPid)).toBe(true);
  });
});

/** 预加载进每个假 gh：改名前先报到，等齐 count 个进程才放行，保证几个进程的临时文件同时在场。 */
function writeRenameBarrier(count: number): { readonly preload: string } {
  const dir = makeTempDir("orca-gh-barrier-");
  const preload = join(dir, "barrier.cjs");
  writeFileSync(
    preload,
    [
      `const fs = require("node:fs");`,
      `const { join } = require("node:path");`,
      `const realRename = fs.renameSync;`,
      `fs.renameSync = (from, to) => {`,
      `  fs.appendFileSync(join(${JSON.stringify(dir)}, "ready-" + process.pid), "");`,
      `  const deadline = Date.now() + 3000;`,
      `  while (fs.readdirSync(${JSON.stringify(dir)}).filter((name) => name.startsWith("ready-")).length < ${String(count)}) {`,
      `    if (Date.now() > deadline) throw new Error("rename barrier timed out");`,
      `    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);`,
      `  }`,
      `  return realRename(from, to);`,
      `};`,
    ].join("\n"),
    "utf8",
  );
  return { preload };
}

describe("one fake gh started several times at once", () => {
  it("lets every process swap in its pid file and exit normally", async () => {
    const count = 4;
    const { preload } = writeRenameBarrier(count);
    using gh = writeFakeGh({ stdout: "ok" });
    vi.stubEnv("NODE_OPTIONS", `--require=${preload}`);
    try {
      const results = await Promise.all(
        Array.from({ length: count }, () => runGhRawProcess({ ghCommand: gh.command, argv: [], timeoutMs: 4_000 })),
      );
      expect(results.map((r) => ({ exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }))).toEqual(
        Array.from({ length: count }, () => ({ exitCode: 0, stdout: "ok", stderr: "" })),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
