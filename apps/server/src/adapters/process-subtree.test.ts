import { expect, it } from "vitest";
import type { BoundedCommandResult, RunBoundedCommandOptions } from "./bounded-command.ts";
import {
  extractLinuxClaudeConfigDir,
  listLinuxSubtreeProcesses,
  readLinuxClaudeConfigDir,
  type LinuxProcFsDeps,
} from "./process-subtree-linux.ts";
import { extractPosixClaudeConfigDir, readPosixClaudeConfigDir } from "./process-tree.ts";
import {
  isBareShellProcessStatus,
  isLocalPidAlive,
  isProcessCommandFailure,
  listPosixSubtreeProcesses,
  parsePsPidPpidStatCommOutput,
} from "./process-subtree.ts";

function fakeStat(pid: number, ppid: number, comm = "proc", state = "S"): string {
  const fields = Array.from({ length: 20 }, () => "0");
  fields[0] = state;
  fields[1] = String(ppid);
  fields[19] = String(pid * 10);
  return `${String(pid)} (${comm}) ${fields.join(" ")}`;
}

function makeFakeLinuxFs(params: {
  readonly stats: Readonly<Record<number, string>>;
  readonly children?: Readonly<Record<number, string>>;
  readonly missingChildren?: boolean;
}): LinuxProcFsDeps {
  return {
    readDir: (path) => {
      if (path === "/proc") return Promise.resolve(Object.keys(params.stats));
      const taskMatch = /^\/proc\/(\d+)\/task$/u.exec(path);
      if (taskMatch !== null) return Promise.resolve([taskMatch[1] ?? "0"]);
      return Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    },
    readText: (path) => {
      const statMatch = /^\/proc\/(\d+)\/stat$/u.exec(path);
      if (statMatch !== null) {
        const val = params.stats[Number(statMatch[1])];
        return val !== undefined ? Promise.resolve(val) : Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
      }
      const childMatch = /^\/proc\/(\d+)\/task\/\d+\/children$/u.exec(path);
      if (childMatch !== null) {
        if (params.missingChildren === true) return Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
        return Promise.resolve(params.children?.[Number(childMatch[1])] ?? "");
      }
      return Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    },
  };
}

it("parsePsPidPpidStatCommOutput, isBareShellProcessStatus, isLocalPidAlive, and isProcessCommandFailure", () => {
  expect(
    parsePsPidPpidStatCommOutput(["100 1 Ss+ zsh", "101 100 S Claude Code Helper", "102 100 Z+ defunct", "103 100 X dead", "bad line"].join("\n")),
  ).toEqual([
    { pid: 100, ppid: 1, startTimeTicks: null, comm: "zsh" },
    { pid: 101, ppid: 100, startTimeTicks: null, comm: "Claude Code Helper" },
  ]);
  expect(isBareShellProcessStatus({ alive: true, comm: "-zsh", argv: ["-zsh"] })).toBe(true);
  expect(isBareShellProcessStatus({ alive: true, comm: "bash", argv: ["bash", "-c", "sleep 1"] })).toBe(false);
  expect(isBareShellProcessStatus({ alive: true, comm: "node", argv: ["node"] })).toBe(false);
  expect(isLocalPidAlive(process.pid)).toBe(true);
  expect(isLocalPidAlive(0)).toBe(false);
  expect(isLocalPidAlive(2_147_480_001)).toBe(false);
  expect(isProcessCommandFailure(Object.assign(new Error("killed"), { killed: true }))).toBe(true);
  expect(isProcessCommandFailure(Object.assign(new Error("enoent"), { code: "ENOENT" }))).toBe(false);
  expect(isProcessCommandFailure(new TypeError("bug"))).toBe(false);
});

it("Linux subtree falls back to full /proc scan when children files are missing, handles cycles, and logs truncation", async () => {
  const debugEvents: string[] = [];
  const logger = { debug: (event: string) => { debugEvents.push(event); } };

  const fallback = await listLinuxSubtreeProcesses([10], 128, {
    fs: makeFakeLinuxFs({ stats: { 10: fakeStat(10, 1), 99: fakeStat(99, 1) }, missingChildren: true }),
    logger,
  });
  expect(fallback.map((n) => n.pid).sort((a, b) => a - b)).toEqual([10, 99]);

  const cyclic = await listLinuxSubtreeProcesses([10], 128, {
    fs: makeFakeLinuxFs({ stats: { 10: fakeStat(10, 1), 20: fakeStat(20, 10) }, children: { 10: "20", 20: "10" } }),
    logger,
  });
  expect(cyclic.map((n) => n.pid)).toEqual([10, 20]);

  const stats: Record<number, string> = {};
  const children: Record<number, string> = {};
  for (let i = 1; i <= 5; i += 1) {
    stats[i] = fakeStat(i, i - 1);
    children[i] = i < 5 ? String(i + 1) : "";
  }
  const truncated = await listLinuxSubtreeProcesses([1], 3, { fs: makeFakeLinuxFs({ stats, children }), logger });
  expect(truncated.map((n) => n.pid)).toEqual([1, 2, 3]);
  expect(debugEvents).toContain("process_subtree_truncated");
});

it("POSIX subtree caps pgrep concurrency, honors overall deadline, propagates ps timeout, and logs truncation", async () => {
  const debugEvents: string[] = [];
  const logger = { debug: (event: string) => { debugEvents.push(event); } };

  let activePgrep = 0;
  let peakPgrep = 0;
  const runConcurrently = async (opts: RunBoundedCommandOptions): Promise<BoundedCommandResult> => {
    if (opts.argv[0] === "ps") {
      const pids = (opts.argv[4] ?? "").split(",").map(Number);
      return { ok: true, exitCode: 0, stderr: "", stdout: pids.map((p) => `${String(p)} 1 S app`).join("\n") };
    }
    activePgrep += 1;
    peakPgrep = Math.max(peakPgrep, activePgrep);
    await Promise.resolve();
    activePgrep -= 1;
    if (opts.argv[2] === "1") {
      return { ok: true, exitCode: 0, stderr: "", stdout: "10\n11\n12\n13\n14\n15\n16\n17\n18\n19\n20\n21" };
    }
    return { ok: false, kind: "non_zero_exit", exitCode: 1, signal: null, stdout: "", stderr: "" };
  };
  const nodes = await listPosixSubtreeProcesses([1], { runCommand: runConcurrently, nowMs: () => 0, pgrepConcurrency: 4, maxNodes: 10, logger });
  expect(peakPgrep).toBeLessThanOrEqual(4);
  expect(nodes).toHaveLength(10);
  expect(debugEvents).toContain("process_subtree_truncated");

  let clock = 0;
  const timedOutFrontier = await listPosixSubtreeProcesses([1], {
    nowMs: () => clock,
    deadlineMs: 10,
    logger,
    runCommand: (opts) => {
      clock += 15;
      if (opts.argv[0] === "ps") return Promise.resolve({ ok: true, exitCode: 0, stderr: "", stdout: "1 0 S root" });
      return Promise.resolve({ ok: false, kind: "non_zero_exit", exitCode: 1, signal: null, stdout: "", stderr: "" });
    },
  });
  expect(timedOutFrontier.map((n) => n.pid)).toEqual([1]);

  await expect(
    listPosixSubtreeProcesses([1], {
      nowMs: () => 0,
      runCommand: () => Promise.resolve({ ok: false, kind: "timeout", exitCode: null, signal: "SIGTERM", stdout: "", stderr: "" }),
    }),
  ).rejects.toMatchObject({ killed: true });
});

it("extracts single CLAUDE_CONFIG_DIR across Linux environ and macOS ps boundaries without leaking other keys", async () => {
  const linuxBuf = Buffer.from(
    "OTHER_CLAUDE_CONFIG_DIR=/wrong\0ANTHROPIC_API_KEY=secret-1\0CLAUDE_CONFIG_DIR=/opt/cswap/acct 1\0OPENAI_API_KEY=secret-2\0",
  );
  expect(extractLinuxClaudeConfigDir(linuxBuf)).toBe("/opt/cswap/acct 1");
  expect(extractLinuxClaudeConfigDir(Buffer.from("CLAUDE_CONFIG_DIR=   \0NEXT=1"))).toBeNull();
  expect(await readLinuxClaudeConfigDir(42, () => Promise.resolve(linuxBuf))).toBe("/opt/cswap/acct 1");
  expect(
    await readLinuxClaudeConfigDir(42, () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))),
  ).toBeNull();

  const cmdOnly = "/opt/node -e const x='CLAUDE_CONFIG_DIR=/fake-arg'";
  const envOut = `${cmdOnly} OTHER_CLAUDE_CONFIG_DIR=/bad CLAUDE_CONFIG_DIR=/Users/Alice Smith/cswap 2 OPENAI_API_KEY=canary\n`;
  expect(extractPosixClaudeConfigDir(envOut, `${cmdOnly}\n`)).toBe("/Users/Alice Smith/cswap 2");
  expect(extractPosixClaudeConfigDir(`${cmdOnly}\n`, `${cmdOnly}\n`)).toBeNull();
  expect(extractPosixClaudeConfigDir("claude PATH=/bin CLAUDE_CONFIG_DIR= NEXT=1")).toBeNull();
  expect(
    await readPosixClaudeConfigDir(42, (opts) =>
      Promise.resolve({ ok: true, exitCode: 0, stderr: "", stdout: opts.argv.includes("-E") ? envOut : `${cmdOnly}\n` }),
    ),
  ).toBe("/Users/Alice Smith/cswap 2");
  expect(
    await readPosixClaudeConfigDir(42, () =>
      Promise.resolve({ ok: false, kind: "spawn_error", exitCode: null, signal: null, stdout: "", stderr: "EPERM" }),
    ),
  ).toBeNull();
});
