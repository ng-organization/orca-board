import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  bridgeEnv,
  collectRun,
  makeBridgeDirs,
  removeBridgeDirs,
  runBridge,
  spawnBridge,
  writePreload,
} from "./statusline-bridge.integration-helper.ts";

afterEach(removeBridgeDirs);

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") return false;
    throw err;
  }
};

const readPids = (pidFile: string): readonly number[] =>
  existsSync(pidFile) ? readFileSync(pidFile, "utf8").split("\n").filter((line) => /^\d+$/u.test(line)).map(Number) : [];

const killLeftovers = (pids: readonly number[]): void => {
  for (const pid of pids.filter(isAlive)) process.kill(pid, "SIGKILL");
};

it("prevCmd longer than 255 bytes without slash does not fail with ENAMETOOLONG", async () => {
  const dirs = await makeBridgeDirs();
  const prevCmd = `echo hi # ${"x".repeat(300)}`;
  const run = await runBridge({ env: bridgeEnv(dirs, prevCmd), stdin: "" });
  expect({
    code: run.code,
    signal: run.signal,
    stdout: run.stdout.toString("utf8"),
    stderr: run.stderr.toString("utf8"),
  }).toEqual({
    code: 0,
    signal: null,
    stdout: "hi\n",
    stderr: "",
  });
});

it("SIGTERM while downstream ignores TERM exits with 143 and reaps process group", async () => {
  const dirs = await makeBridgeDirs();
  const pidFile = join(dirs.root, "downstream.pids");
  const prevCmd = `trap '' TERM; echo $$ > '${pidFile}'; sleep 30 & echo $! >> '${pidFile}'; wait`;
  const child = spawnBridge({ env: bridgeEnv(dirs, prevCmd), stdin: "" });
  const done = collectRun(child, "");
  let pids: readonly number[] = [];
  try {
    await vi.waitFor(() => {
      pids = readPids(pidFile);
      expect(pids).toHaveLength(2);
    }, { timeout: 3_000, interval: 20 });
    expect(child.kill("SIGTERM")).toBe(true);
    const run = await done;
    expect({
      code: run.code,
      signal: run.signal,
      stderr: run.stderr.toString("utf8"),
    }).toEqual({
      code: 143,
      signal: null,
      stderr: "",
    });
    expect(pids.filter(isAlive)).toEqual([]);
  } finally {
    killLeftovers(pids);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

it("SIGTERM while stdin stays open exits cleanly with 143 and leaves no downstream orphan", async () => {
  const dirs = await makeBridgeDirs();
  const pidFile = join(dirs.root, "downstream-open-stdin.pids");
  const prevCmd = `echo $$ > '${pidFile}'; sleep 30 & echo $! >> '${pidFile}'; wait`;
  const child = spawnBridge({ env: bridgeEnv(dirs, prevCmd), stdin: "" });
  const stderrChunks: Buffer[] = [];
  child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
  let pids: readonly number[] = [];
  try {
    await vi.waitFor(() => {
      pids = readPids(pidFile);
      expect(pids).toHaveLength(2);
    }, { timeout: 3_000, interval: 20 });
    expect(child.kill("SIGTERM")).toBe(true);
    await vi.waitFor(() => {
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    }, { timeout: 2_000, interval: 10 });
    expect({
      code: child.exitCode,
      signal: child.signalCode,
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
    }).toEqual({
      code: 143,
      signal: null,
      stderr: "",
    });
    expect(pids.filter(isAlive)).toEqual([]);
  } finally {
    killLeftovers(pids);
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

it("SIGTERM without downstream while stdin stays open exits cleanly with 143", async () => {
  const dirs = await makeBridgeDirs();
  const marker = join(dirs.root, "ready");
  const preload = await writePreload(
    dirs,
    "signal-ready.mjs",
    `import { writeFileSync } from "node:fs"; setImmediate(() => writeFileSync(${JSON.stringify(marker)}, "ready"));\n`,
  );
  const child = spawnBridge({ env: bridgeEnv(dirs, ""), stdin: "", preload });
  const stderrChunks: Buffer[] = [];
  child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
  try {
    await vi.waitFor(() => {
      expect(existsSync(marker)).toBe(true);
    }, { timeout: 3_000, interval: 10 });
    expect(child.kill("SIGTERM")).toBe(true);
    await vi.waitFor(() => {
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    }, { timeout: 2_000, interval: 10 });
    expect({
      code: child.exitCode,
      signal: child.signalCode,
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
    }).toEqual({
      code: 143,
      signal: null,
      stderr: "",
    });
  } finally {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});
