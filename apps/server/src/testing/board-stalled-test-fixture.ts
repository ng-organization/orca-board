// 看板「停住」与 watchdog.inspect 同一套判定的验收夹具。后台、假 herdr-core、屏幕与时钟沿用 watchdog-1168-test-fixture.ts，
// 挂着后台等候的屏幕与真进程树沿用 watchdog-parked-wait-test-fixture.ts。
//
// ── 对外约定 ─────────────────────────────────────────────────────────────────────────────────
// 1. 看板只从 GET /agents 的 anomaly.kind 和页面上看得见的东西读；巡检只从 watchdog.inspect 读。不碰内部函数。
// 2. 看板的标记要在设备轮询（config.toml [herdr] machine_poll_interval_ms，这里设 200 毫秒；测试另外直接调
//    boardService.pollMachinesOnce）之后几秒内跟上判定结果，不用等终端出新事件。
// 3. 屏幕读几次由 countScreenReads 数：用来确认「隔一轮还这样才算」。
// ─────────────────────────────────────────────────────────────────────────────────────────────
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import { sendProcessGroupSignal } from "../adapters/bounded-command.ts";
import type { RunningServer } from "../index.ts";
import {
  bootWatchdog, stopWatchdogScenes, type WatchdogBootOptions, type WatchdogRig, type WatchdogScene,
} from "./watchdog-1168-test-fixture.ts";
import { inspectByAddress, stopProcessTrees } from "./watchdog-parked-wait-test-fixture.ts";

const FAST_POLL_TOML = "[herdr]\nmachine_poll_interval_ms = 200\n";

const cleanups: (() => void)[] = [];

export async function stopStalledScenes(): Promise<void> {
  await stopWatchdogScenes();
  stopProcessTrees();
  while (cleanups.length > 0) cleanups.pop()?.();
}

/** 同 bootWatchdog，另把设备轮询调快。 */
export function bootStalledScene(opts: WatchdogBootOptions): Promise<WatchdogRig> {
  return bootWatchdog({
    ...opts,
    prepare: async (scene, configOptions) => {
      const configDir = join(configOptions.env["ORCA_HOME"] ?? "", "config");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, "config.toml"), FAST_POLL_TOML, "utf8");
      return opts.prepare === undefined ? {} : await opts.prepare(scene, configOptions);
    },
  });
}

/** 起一个正在等东西的 `orca-heavy` 脚本进程（不用 CPU、没有子进程），返回进程号。 */
export function spawnWaitCommand(): number {
  const dir = mkdtempSync(join(tmpdir(), "orca-board-stalled-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  execFileSync("mkfifo", [join(dir, "never")]);
  const script = join(dir, "orca-heavy");
  writeFileSync(script, `exec 3<>'${join(dir, "never")}'\nread line <&3\n`, "utf8");
  const child = spawn("/bin/sh", [script], { detached: true, stdio: "ignore" });
  const pid = child.pid;
  if (pid === undefined) throw new Error("failed to spawn the waiting command");
  child.unref();
  cleanups.push(() => { sendProcessGroupSignal(pid, "SIGKILL", true); });
  return pid;
}

const AgentsSchema = z.looseObject({
  projects: z.array(z.looseObject({ agents: z.array(z.looseObject({
    id: z.string(), terminalId: z.string(), status: z.string(), anomaly: z.looseObject({ kind: z.string() }).nullish(),
  })) })),
});

/** 看板接口眼下给终端 `address`（主控机 m1）的那个 AI。 */
export async function boardAgent(server: RunningServer, address: string): Promise<{ readonly id: string; readonly status: string; readonly anomaly: string | null }> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents`, {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` },
  });
  const agents = parseJson(await res.text(), AgentsSchema).projects.flatMap((project) => project.agents);
  const found = agents.find((agent) => agent.terminalId === `m1:${address}`);
  if (found === undefined) throw new Error(`board has no agent for terminal m1:${address}`);
  return { id: found.id, status: found.status, anomaly: found.anomaly?.kind ?? null };
}

/** inspect = 巡检给的原因（正常记 "healthy"）；board = 看板的异常标记（没有记 null）。 */
export interface BothSides {
  readonly inspect: string;
  readonly board: string | null;
}

export const FINE_BOTH: BothSides = { inspect: "healthy", board: null };
export const STALLED_BOTH: BothSides = { inspect: "silent_timeout", board: "stalled" };

async function readBoth(server: RunningServer, addresses: readonly string[]): Promise<Record<string, BothSides>> {
  await server.boardService.pollMachinesOnce();
  const verdictAt = await inspectByAddress(server);
  const entries = await Promise.all(addresses.map(async (address) => {
    const sides: BothSides = { inspect: verdictAt(address).reasonKind ?? "healthy", board: (await boardAgent(server, address)).anomaly };
    return [address, sides] as const;
  }));
  return Object.fromEntries(entries);
}

const SETTLE = { timeout: 5_000, interval: 200 } as const;

/** 等到看板和巡检两边都是 `expected` 写的那样。 */
export async function expectBothSides(server: RunningServer, expected: Readonly<Record<string, BothSides>>, message: string): Promise<void> {
  await vi.waitFor(async () => {
    expect(await readBoth(server, Object.keys(expected)), message).toEqual(expected);
  }, SETTLE);
}

/** 从现在起数每个终端的屏幕被读了几次；`textOf` 给第几次读（从 1 起）回什么。要在 prepare 里调。 */
export function countScreenReads(scene: WatchdogScene, textOf: (address: string, nth: number) => string): (address: string) => number {
  const reads = new Map<string, number>();
  Object.assign(scene.client, {
    readTerminalScreen: (params: { readonly terminal: string }) => {
      const address = params.terminal.replace(/^m1:/u, "");
      const nth = (reads.get(address) ?? 0) + 1;
      reads.set(address, nth);
      return Promise.resolve({ text: textOf(address, nth), complete: true, how: "fake-tail", why: null });
    },
  });
  return (address) => reads.get(address) ?? 0;
}
