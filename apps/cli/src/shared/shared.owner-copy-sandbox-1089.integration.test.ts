import * as childProcess from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import { delimiter, isAbsolute, join, sep } from "node:path";
import { resolveTailscaleCommand, type ResolvedTailscaleCommand } from "@orca-board/host-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createGuardSandbox,
  listFiles,
  runNode,
  seatbeltMark,
  seatbeltSince,
  writeExecutable,
  type GuardSandbox,
} from "./owner-copy-sandbox.e2e-helper.ts";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: vi.fn(real.spawn),
    spawnSync: vi.fn(real.spawnSync),
    fork: vi.fn(real.fork),
    execFileSync: vi.fn(real.execFileSync),
    execSync: vi.fn(real.execSync),
  };
});

const INITIAL_SETTLE_GRACE_MS = 2_000;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function sandbox(): Promise<GuardSandbox> {
  const sb = await createGuardSandbox();
  cleanups.push(sb.cleanup);
  return sb;
}

function processLaunches(): number {
  return [
    childProcess.spawn,
    childProcess.spawnSync,
    childProcess.fork,
    childProcess.execFileSync,
    childProcess.execSync,
  ].reduce((sum, fn) => sum + vi.mocked(fn).mock.calls.length, 0);
}

async function sandboxCountingLaunches(): Promise<{ readonly sb: GuardSandbox; readonly launches: number }> {
  const before = processLaunches();
  const sb = await sandbox();
  return { sb, launches: processLaunches() - before };
}

function firstPathDir(env: Readonly<Record<string, string>>): string {
  return (env["PATH"] ?? "").split(delimiter)[0] ?? "";
}

interface CommandRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly killedAfterGrace: boolean;
}

function runWithin(bin: string, args: readonly string[], env: Readonly<Record<string, string | undefined>>, limitMs: number): Promise<CommandRun> {
  const limit = AbortSignal.timeout(limitMs);
  return new Promise((done, fail) => {
    const child = childProcess.spawn(bin, [...args], { env: { ...env }, stdio: ["ignore", "pipe", "pipe"], signal: limit, killSignal: "SIGKILL" });
    let stdout = "";
    let exitedInTime = false;
    const killed = (): void => { done({ code: null, stdout, killedAfterGrace: true }); };
    child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
    child.once("error", (err) => { if (limit.aborted) killed(); else fail(err); });
    child.once("exit", () => { if (limit.aborted) killed(); else exitedInTime = true; });
    child.once("close", (code) => { done({ code: exitedInTime ? code : null, stdout, killedAfterGrace: !exitedInTime }); });
  });
}

async function lookupEnvWithTrap(sb: GuardSandbox): Promise<{ readonly env: Record<string, string>; readonly trapLog: string; readonly trapDir: string }> {
  const trapDir = join(sb.root, "trap-1089");
  await mkdir(trapDir, { recursive: true });
  const trapLog = join(trapDir, "calls");
  const trap = await writeExecutable(join(trapDir, "tailscale"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${trapLog}'\nexit 0\n`);
  return { env: { ...sb.env, ORCA_TAILSCALE_APP_BIN: trap }, trapLog, trapDir };
}

interface TailscaleLookup {
  readonly resolved: ResolvedTailscaleCommand;
  readonly found: { readonly source: string; readonly bin: string; readonly fakebinInSandbox: boolean; readonly pointsOutsideSandboxTo: string | null };
  readonly expected: TailscaleLookup["found"];
}

async function lookUpTailscale(sb: GuardSandbox, env: Readonly<Record<string, string>>): Promise<TailscaleLookup> {
  const fakebin = firstPathDir(sb.env);
  const resolved = resolveTailscaleCommand({ env, platform: process.platform });
  const target = isAbsolute(resolved.bin) ? await realpath(resolved.bin) : resolved.bin;
  const insideRoot = target.startsWith(`${await realpath(sb.root)}${sep}`);
  return {
    resolved,
    found: { source: resolved.source, bin: resolved.bin, fakebinInSandbox: fakebin.startsWith(`${sb.root}${sep}`), pointsOutsideSandboxTo: insideRoot ? null : target },
    expected: { source: "path", bin: join(fakebin, "tailscale"), fakebinInSandbox: true, pointsOutsideSandboxTo: null },
  };
}

describe("#1089 根因 1：沙箱的假命令目录里有确定性的假 tailscale", () => {
  it("#1089 沙箱 PATH 找到的 tailscale 是沙箱假命令目录里自带的可执行文件，不是宿主的真 tailscale", async () => {
    const sb = await sandbox();
    const { found, expected } = await lookUpTailscale(sb, (await lookupEnvWithTrap(sb)).env);
    expect(found).toEqual(expected);
  });

  it("#1089 假 tailscale 跑 `status --json` 在后台 2 秒初始宽限内自己退出，两次结果一样，没落到别的 tailscale 上", async () => {
    const sb = await sandbox();
    const { env, trapLog, trapDir } = await lookupEnvWithTrap(sb);
    const { resolved, found, expected } = await lookUpTailscale(sb, env);
    expect(found, "not the sandbox's own tailscale; not running it").toEqual(expected);
    const first = await runWithin(resolved.bin, ["status", "--json"], resolved.env, INITIAL_SETTLE_GRACE_MS);
    expect(first.killedAfterGrace, "fake tailscale did not exit within the 2s initial settle grace").toBe(false);
    expect(first.code, "fake tailscale was ended by a signal").not.toBeNull();
    const second = await runWithin(resolved.bin, ["status", "--json"], resolved.env, INITIAL_SETTLE_GRACE_MS);
    expect({ code: second.code, stdout: second.stdout, killedAfterGrace: second.killedAfterGrace })
      .toEqual({ code: first.code, stdout: first.stdout, killedAfterGrace: false });
    expect(await listFiles(trapDir), trapLog).toEqual(["tailscale"]);
  });
});

describe("#1089 根因 2：同一进程里不每建一个沙箱就重跑一遍安全带自检", () => {
  it("#1089 头一个沙箱之后再建两个沙箱，都不再起任何子进程；每个沙箱里起的 node 照样预装它自己的安全带", async () => {
    await sandbox();
    const second = await sandboxCountingLaunches();
    const third = await sandboxCountingLaunches();
    expect([second.launches, third.launches], "child processes started while creating the 2nd and 3rd sandbox").toEqual([0, 0]);
    for (const { sb } of [second, third]) {
      const since = await seatbeltMark(sb);
      const run = await runNode(["-e", "process.exitCode = 0;"], sb.env);
      expect(run.code, run.stderr).toBe(0);
      expect(await seatbeltSince(sb, since)).toEqual({ loads: 1, violations: [] });
    }
  });
});
