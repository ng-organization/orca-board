// #1089 验收预写：守卫沙箱（owner-copy-sandbox.e2e-helper.ts）里让 serve-command.owner-copy-guard.e2e.test.ts 偶发超时的两处根因。
// 根因 1：沙箱的假命令目录（PATH 第一段，fakebin）里没有假 tailscale。后台按 PATH、再按本机 Tailscale.app 找 tailscale，
//   落到宿主真的 tailscale 上，`tailscale status --json` 要查守护进程，后台启动多等最多 2 秒初始宽限。
//   要求：沙箱 PATH 找到的 tailscale 是沙箱自带的可执行假桩，跑 `status --json` 自己很快退出、每次结果一样，不碰真的 Tailscale。
// 根因 2：每建一个沙箱都另起一个冷 Node 子进程，把同一套安全带自检再跑一遍。
//   要求：同一进程里头一个沙箱真跑过自检后，再建沙箱不再起任何子进程；建出来的沙箱里起的 node 照样预装着各自的安全带。
//   （头一次自检仍真跑、拦不住的安全带建不出沙箱，见 shared.owner-copy-seatbelt-1089.integration.test.ts。）
// 起子进程的几个函数换成计数的原样转发，只为数清建沙箱时起了几个进程；不改它们的行为。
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

/** tailscale-host-resolver.ts DEFAULT_INITIAL_SETTLE_GRACE_MS: how long backend startup waits for the first `tailscale status --json`. */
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

/** Creates one more sandbox and reports how many child processes that took. */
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

/**
 * Runs a command; if it has not exited within `limitMs` it is killed and reported as such right away
 * (without waiting for its output pipes, which a grandchild may still hold open).
 */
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

/**
 * Environment the backend would hand to its tailscale lookup inside the sandbox, except that the macOS app
 * fallback points at a trap in the sandbox: if PATH finds no tailscale, the lookup lands on the trap, never on a real Tailscale.app.
 */
async function lookupEnvWithTrap(sb: GuardSandbox): Promise<{ readonly env: Record<string, string>; readonly trapLog: string; readonly trapDir: string }> {
  const trapDir = join(sb.root, "trap-1089");
  await mkdir(trapDir, { recursive: true });
  const trapLog = join(trapDir, "calls");
  const trap = await writeExecutable(join(trapDir, "tailscale"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${trapLog}'\nexit 0\n`);
  return { env: { ...sb.env, ORCA_TAILSCALE_APP_BIN: trap }, trapLog, trapDir };
}

interface TailscaleLookup {
  readonly resolved: ResolvedTailscaleCommand;
  /** What the lookup found; on a correct sandbox this equals `expected`. */
  readonly found: { readonly source: string; readonly bin: string; readonly fakebinInSandbox: boolean; readonly pointsOutsideSandboxTo: string | null };
  readonly expected: TailscaleLookup["found"];
}

/**
 * Resolves `tailscale` the way the backend does inside the sandbox. Expected: the sandbox's own executable in its
 * fake-command dir (first PATH entry), not pointing (e.g. by symlink) anywhere outside the sandbox. Nothing is run here.
 */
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
