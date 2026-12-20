import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  BRIDGE_REL,
  REPO_ROOT,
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

const expectNoOrphans = async (pids: readonly number[]): Promise<void> => {
  await vi.waitFor(() => {
    expect(pids.filter(isAlive)).toEqual([]);
  }, { timeout: 1_000, interval: 20 });
};

const waitForChildExit = (
  child: { readonly exitCode: number | null; readonly signalCode: NodeJS.Signals | null; readonly once: (event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void) => unknown },
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> => {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => {
    child.once("close", (code, signal) => {
      resolve({ code, signal });
    });
  });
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
    await expectNoOrphans(pids);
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
    await expectNoOrphans(pids);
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

it.each([
  { label: "/dev/null", stdinPath: () => "/dev/null" },
  {
    label: "regular file",
    stdinPath: (root: string) => {
      const filePath = join(root, "stdin.json");
      writeFileSync(filePath, "{}\n", "utf8");
      return filePath;
    },
  },
])("SIGTERM with $label as stdin exits with 143, empty stderr, and no downstream orphan", async ({ stdinPath }) => {
  const dirs = await makeBridgeDirs();
  const pidFile = join(dirs.root, "downstream-file-stdin.pids");
  const prevCmd = `echo $$ > '${pidFile}'; sleep 30 & echo $! >> '${pidFile}'; wait`;
  const stdinFd = openSync(stdinPath(dirs.root), "r");
  const child = spawn(process.execPath, [join(REPO_ROOT, BRIDGE_REL)], {
    env: bridgeEnv(dirs, prevCmd),
    stdio: [stdinFd, "pipe", "pipe"],
  });
  closeSync(stdinFd);
  const stderrChunks: Buffer[] = [];
  if (child.stderr === null) throw new Error("expected piped stderr");
  child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
  let pids: readonly number[] = [];
  try {
    await vi.waitFor(() => {
      pids = readPids(pidFile);
      expect(pids).toHaveLength(2);
    }, { timeout: 3_000, interval: 20 });
    const exited = waitForChildExit(child);
    expect(child.kill("SIGTERM")).toBe(true);
    const result = await exited;
    expect({
      code: result.code,
      signal: result.signal,
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
    }).toEqual({
      code: 143,
      signal: null,
      stderr: "",
    });
    await expectNoOrphans(pids);
  } finally {
    killLeftovers(pids);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

it("SIGTERM delivered immediately after spawn returns cleans up downstream process group", async () => {
  const dirs = await makeBridgeDirs();
  const pidFile = join(dirs.root, "downstream-race.pids");
  const prevCmd = `trap '' TERM; echo $$ > '${pidFile}'; sleep 30 & echo $! >> '${pidFile}'; wait`;
  const preload = await writePreload(
    dirs,
    "sigterm-after-spawn.mjs",
    [
      'import childProcess from "node:child_process";',
      'import { existsSync, readFileSync } from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      `const pidFile = ${JSON.stringify(pidFile)};`,
      "const sleepBuf = new Int32Array(new SharedArrayBuffer(4));",
      "const readPids = () =>",
      '  existsSync(pidFile) ? readFileSync(pidFile, "utf8").split("\\n").filter((l) => /^\\d+$/u.test(l)).map(Number) : [];',
      "const originalSpawn = childProcess.spawn;",
      "let fired = false;",
      "childProcess.spawn = function patchedSpawn(...args) {",
      "  const child = originalSpawn.apply(this, args);",
      "  if (!fired) {",
      "    fired = true;",
      "    const deadline = Date.now() + 3_000;",
      "    while (readPids().length < 2 && Date.now() < deadline) {",
      "      Atomics.wait(sleepBuf, 0, 0, 10);",
      "    }",
      '    process.kill(process.pid, "SIGTERM");',
      "  }",
      "  return child;",
      "};",
      "syncBuiltinESMExports();",
      "",
    ].join("\n"),
  );
  const child = spawnBridge({ env: bridgeEnv(dirs, prevCmd), stdin: "", preload });
  const done = collectRun(child, "");
  let pids: readonly number[] = [];
  try {
    const run = await done;
    pids = readPids(pidFile);
    expect(pids).toHaveLength(2);
    expect({
      code: run.code,
      signal: run.signal,
      stderr: run.stderr.toString("utf8"),
    }).toEqual({
      code: 143,
      signal: null,
      stderr: "",
    });
    await expectNoOrphans(pids);
  } finally {
    killLeftovers(pids);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});
