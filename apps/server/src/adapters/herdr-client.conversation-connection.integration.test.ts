// #1356 读对话那条连接怎么收尾：断线重连后旧的关掉、下一次读开新的；关后台时命令正在路上也不被拖住，进程不留。
// 真的 HerdrClient、真的子进程，假 herdr-core 由 startFakeHerdrServer 起。
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startFakeHerdrServer, type FakeHerdrServerHandle } from "../testing/fake-herdr-server.ts";
import { createHerdrClient } from "./herdr-client.ts";
import { fakeHcExecWireResult } from "./herdr-exec-test-fixture.ts";
import type { HerdrClientPort, RemoteExecParams } from "./herdr-types.ts";
import { createNoopLogger } from "./logger.ts";

const GIT: RemoteExecParams = { machineName: "box", argv: ["git", "status"], timeoutSeconds: 10 };
const READ: RemoteExecParams = { machineName: "box", argv: ["sh", "-c", "read"], timeoutSeconds: 10, channel: "conversation" };

let dir = "";
let core: FakeHerdrServerHandle;
let client: HerdrClientPort;
let answersRead = false;
let readsStarted = 0;

const pids = (): number[] => {
  const file = join(dir, "spawns.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "").map(Number) : [];
};

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") return false;
    throw err;
  }
}

function isRead(params: unknown): boolean {
  return typeof params === "object" && params !== null && "argv" in params && Array.isArray(params.argv) && params.argv[0] === "sh";
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "orca-conv-conn-"));
  answersRead = false;
  readsStarted = 0;
  core = await startFakeHerdrServer({
    relay: { pidFile: join(dir, "spawns.log") },
    handlers: {
      "machine.exec": (params) => {
        if (!isRead(params)) return fakeHcExecWireResult({ stdout: "git" });
        readsStarted += 1;
        return answersRead ? fakeHcExecWireResult({ stdout: "read" }) : new Promise<never>(() => undefined);
      },
    },
  });
  client = createHerdrClient({
    bin: core.hcBin, reconnectInitialMs: 20, reconnectMaxMs: 100, heartbeatTimeoutMs: 400, logger: createNoopLogger(),
  });
});

afterEach(async () => {
  await client.close();
  await core.close();
  rmSync(dir, { recursive: true, force: true });
});

/** 发一条一直不回的读，返回它的结局和它那条连接的进程号。 */
async function hangingRead(): Promise<{ readonly outcome: Promise<string>; readonly pid: number }> {
  const before = new Set(pids());
  const outcome = client.execOnMachine(READ).then(() => "读完了", (err: unknown) => `失败：${String(err)}`);
  await vi.waitFor(() => { expect(readsStarted).toBe(1); });
  const [pid] = pids().filter((p) => !before.has(p));
  if (pid === undefined) throw new Error("expected the read to open its own process");
  return { outcome, pid };
}

it("herdr-core 没了心跳、断线重连：读到一半的那条当场失败、进程关掉，认项目那条不动，下一次读开新的", async () => {
  await client.execOnMachine(GIT);
  const gitPids = pids();
  const read = await hangingRead();
  await client.start({ onSnapshot: () => undefined, onEvent: () => undefined });
  expect(await read.outcome).toMatch(/^失败：.*closed/u);
  await vi.waitFor(() => { expect(isAlive(read.pid)).toBe(false); });
  expect(gitPids.every(isAlive)).toBe(true);
  answersRead = true;
  expect((await client.execOnMachine(READ)).stdout.toString("utf8")).toBe("read");
  expect((await client.execOnMachine(GIT)).stdout.toString("utf8")).toBe("git");
});

it("关后台时读对话的命令正在路上：不等它，它当场失败，进程一个不留，之后也不再开新的", async () => {
  const read = await hangingRead();
  const startedAt = performance.now();
  await client.close();
  expect(performance.now() - startedAt, "关后台等了多少毫秒").toBeLessThan(5_000);
  expect(await read.outcome).toMatch(/^失败：.*closed/u);
  const spawned = pids();
  expect(spawned.filter(isAlive)).toEqual([]);
  await expect(client.execOnMachine(READ)).rejects.toThrow();
  expect(pids()).toEqual(spawned);
});
