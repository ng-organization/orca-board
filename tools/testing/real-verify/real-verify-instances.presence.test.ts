// #1776 打回的验收测试：盖掉、删掉记录之前问的那一句「还在不在」。只要还有一样东西在或认不清，就不许答「没了」。
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DEFAULTS_TOML_PATH, deriveIsolatedPort } from "@orca-board/host-runtime";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  TERMINATE_GRACE_MS,
  judgeInstancePresence,
  waitForInstanceGone,
  writeInstanceRecord,
  type InstanceDeps,
  type InstanceRecord,
} from "./real-verify-instances.ts";

const PORT = 23_456;
let dir = "";

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "orca-rv-presence-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

interface World {
  readonly identity?: ReturnType<NonNullable<InstanceDeps["inspectProcess"]>>;
  readonly alivePids?: readonly number[];
  readonly openPort?: number;
}

async function judge(world: World, overrides: Partial<InstanceRecord> = {}): Promise<string> {
  const at = "2026-12-21T00:00:00.000Z";
  await writeInstanceRecord(dir, {
    instanceName: basename(dir), hcSession: "orca-verify-presence", pid: 1001, cliPid: 1002, serverPid: 1003, cwd: "/virtual/worktree",
    ownedRuntimeDir: null, xdgStateHome: null, xdgRuntimeDir: null, startedAt: at, updatedAt: at, port: PORT, ...overrides,
  });
  const presence = await judgeInstancePresence(dir, {
    checkPidAlive: (pid) => (world.alivePids ?? []).includes(pid),
    inspectProcess: () => world.identity ?? "match",
    isPortListening: (port) => Promise.resolve(port === world.openPort),
  });
  return presence.state;
}

it("#1776 3 三层进程任一个还活着、认不清，或端口还开着，都不答没了", async () => {
  for (const pid of [1001, 1002, 1003]) {
    expect(await judge({ alivePids: [pid] }), `${String(pid)} 是自己的`).toBe("present");
    expect(await judge({ alivePids: [pid], identity: "unknown" }), `${String(pid)} 认不清`).toBe("unknown");
  }
  expect(await judge({ openPort: PORT }), "只剩端口").toBe("present");
  expect(await judge({}, { instanceName: "someone-else" }), "别的实例的记录").toBe("unknown");
});

it("#1776 3 旧格式记录没写端口时查本实例的默认端口；写明没有固定端口的不查", async () => {
  const openPort = deriveIsolatedPort(dir);
  expect(await judge({ openPort }, { port: undefined })).toBe("present");
  expect(await judge({ openPort }, { port: null })).toBe("gone");
});

it("#1776 1、2 进程都没了或号被别的程序占用、端口也放了，才答没了", async () => {
  expect(await judge({})).toBe("gone");
  expect(await judge({ alivePids: [1001, 1002, 1003], identity: "mismatch" })).toBe("gone");
});

it("TERMINATE_GRACE_MS 严格大于 defaults.toml 里的 shutdown_grace_ms", () => {
  const match = /^\s*shutdown_grace_ms\s*=\s*(\d+)\s*$/mu.exec(readFileSync(DEFAULTS_TOML_PATH, "utf8"));
  const shutdownGraceMs = Number(match?.[1]);
  expect(Number.isInteger(shutdownGraceMs) && shutdownGraceMs > 0).toBe(true);
  expect(TERMINATE_GRACE_MS).toBeGreaterThan(shutdownGraceMs);
});

it("waitForInstanceGone 会轮询直到端口释放，而不是只问一次", async () => {
  const at = "2026-12-21T00:00:00.000Z";
  await writeInstanceRecord(dir, {
    instanceName: basename(dir), hcSession: "orca-verify-presence", pid: 1001, cliPid: 1002, serverPid: 1003, cwd: "/virtual/worktree",
    ownedRuntimeDir: null, xdgStateHome: null, xdgRuntimeDir: null, startedAt: at, updatedAt: at, port: PORT,
  });
  let clock = 0;
  let checks = 0;
  const presence = await waitForInstanceGone(dir, 500, {
    nowMs: () => clock,
    waitMs: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    checkPidAlive: () => false,
    isPortListening: () => {
      checks += 1;
      return Promise.resolve(checks < 3);
    },
  });
  expect(presence).toEqual({ state: "gone" });
  expect(checks).toBe(3);
});
