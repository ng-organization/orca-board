// #1036 验收测试：AI 进程退回 shell 后发话照旧被拦下（验收第 3 条），且记住会话以后发话不靠每次全量列进程。
// 做法：先打开对话、正常发过一句（会话已记在内存里，这句没再全量「列进程」），之后 AI 进程真的退出，
// 看板上的终端信息还没跟上（仍报空着、活跃进程号仍是原来那个），这时再发话必须被拦下：不是 200、不是 5xx 内部错误、没往终端里打字；
// 这次发话最多全量「列进程」1 次。
// AI 进程用测试自己起的子进程（sleep）充当：活着时真活着，退出后真没了，实现不管查假进程表、读会话文件 / 锁文件，还是直接问系统，看到的都一致。
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeHost } from "./session-locate-cache-host-test-fixture.ts";
import { createCacheHarness, createTempRoot, type CacheHarness } from "./session-locate-cache-test-fixture.ts";
import { AgyWorld, ClaudeWorld, NEVER_ALIVE_PID, agyTurn, claudeTurn } from "./session-locate-cache-world-test-fixture.ts";

const SETTLE_MS = 1_000;
const opened: CacheHarness[] = [];
const standIns: ChildProcess[] = [];

beforeEach(() => { vi.useFakeTimers(); });

afterEach(async () => {
  for (const harness of opened.splice(0)) await harness.close();
  vi.useRealTimers();
  for (const child of standIns.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

/** 起一个真活着的子进程当 AI 进程，返回它的进程号。 */
async function spawnStandIn(): Promise<{ readonly child: ChildProcess; readonly pid: number }> {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  standIns.push(child);
  await once(child, "spawn");
  if (child.pid === undefined) throw new Error("stand-in AI process has no pid");
  return { child, pid: child.pid };
}

async function stopStandIn(child: ChildProcess): Promise<void> {
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

/** 打开对话（实时跟读 + 读首屏），再正常发一句：这句发出去了，且没再全量列进程。 */
async function openAndSendOnce(h: CacheHarness, mark: string): Promise<void> {
  const page = await h.open();
  await h.advance(SETTLE_MS);
  expect(page.text).toContain(mark);
  const before = h.counts().listProcesses;
  const sent = await h.postMessage("owner follow-up");
  await h.advance(SETTLE_MS);
  expect(sent.status).toBe(200);
  expect(h.sendToTerminal).toHaveBeenCalledTimes(1);
  expect(h.counts().listProcesses - before, "listProcesses during a send with a remembered session").toBe(0);
}

/** AI 进程没了之后再发：被拦下，没往终端里打字，这次发话最多全量列进程 1 次。 */
async function expectBlockedSend(h: CacheHarness): Promise<void> {
  await h.advance(SETTLE_MS);
  const before = h.counts().listProcesses;
  const blocked = await h.postMessage("echo this-must-not-run-in-a-shell");
  expect(blocked.status, blocked.text).not.toBe(200);
  expect(blocked.status, blocked.text).toBeLessThan(500);
  expect(h.sendToTerminal).toHaveBeenCalledTimes(1);
  expect(h.counts().listProcesses - before, "listProcesses during the blocked send").toBeLessThanOrEqual(1);
}

it("#1036 第 3 条：Claude 进程退出退回 shell（终端信息还没跟上）后再发话，照旧被拦下", async () => {
  const ai = await spawnStandIn();
  const world = new ClaudeWorld(new FakeHost(), createTempRoot(), { shell: process.pid, claude: ai.pid });
  world.useSession("sess-1036-exit", claudeTurn("owner asks", "CLAUDE_EXIT_MARK"));
  const h = createCacheHarness(world.harnessSpec());
  opened.push(h);
  await openAndSendOnce(h, "CLAUDE_EXIT_MARK");
  await stopStandIn(ai.child);
  world.exitToShell();
  await expectBlockedSend(h);
  expect(h.sendToTerminal, "only the send made before the exit reached the terminal").toHaveBeenCalledTimes(1);
});

it("#1036 第 3 条：agy 进程退出（锁文件也没了，终端里只剩外层包装进程，终端信息还没跟上）后再发话，照旧被拦下", async () => {
  const ai = await spawnStandIn();
  const world = new AgyWorld(new FakeHost(), createTempRoot(), { wrapper: process.pid, agy: ai.pid, subagent: NEVER_ALIVE_PID });
  world.openSession("conv-1036-exit", agyTurn("owner asks", "AGY_EXIT_MARK"));
  const h = createCacheHarness(world.harnessSpec());
  opened.push(h);
  await openAndSendOnce(h, "AGY_EXIT_MARK");
  await stopStandIn(ai.child);
  world.agyExits();
  await expectBlockedSend(h);
  expect(h.sendToTerminal, "only the send made before the exit reached the terminal").toHaveBeenCalledTimes(1);
});
