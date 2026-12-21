// #1036 验收测试：对话定位不再每次全量扫进程（验收第 1、2 条）。
// 只测外面看得到的行为：经 createHttpApp 打开对话（实时跟读 SSE + 读首屏）、发话，看假的本机进程探测器上
// 「列进程」（listProcesses）、「查打开文件」（listOpenFiles）各被调了几次，以及跟读帧里的换会话分界线、读首屏载荷里是哪段对话。
// 时间用假时钟推进，实现里的轮询跟着走。第 3 条见 session-locate-cache-exit.integration.test.ts；第 4 条是真机观察项，不在这里测。
// 进程号：活着的进程用当前测试进程和它的父进程（真活着，实现直接问系统也看得到），子代理用永远不会活着的进程号。
// 「AI 状态变化」按真看板的做法给：改看板上的状态并发一次 updated 生命周期事件。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeHost, type ProbeCounts } from "./session-locate-cache-host-test-fixture.ts";
import { createCacheHarness, createTempRoot, type CacheHarness, type HttpReply, type IdleOrWorking, type StreamFrame } from "./session-locate-cache-test-fixture.ts";
import { AgyWorld, ClaudeWorld, NEVER_ALIVE_PID, agyTurn, claudeTurn } from "./session-locate-cache-world-test-fixture.ts";

const OPEN_SETTLE_MS = 1_000;
const IDLE_MS = 30_000;
const PARENT = "conv-1036-parent";
const CHILD = "conv-1036-child";
const NEXT = "conv-1036-next";
const FIRST = "sess-1036-first";
const CLEARED = "sess-1036-cleared";
const NO_CALLS: ProbeCounts = { listProcesses: 0, listOpenFiles: 0 };

const opened: CacheHarness[] = [];

beforeEach(() => { vi.useFakeTimers(); });

afterEach(async () => {
  for (const harness of opened.splice(0)) await harness.close();
  vi.useRealTimers();
});

function delta(before: ProbeCounts, after: ProbeCounts): ProbeCounts {
  return { listProcesses: after.listProcesses - before.listProcesses, listOpenFiles: after.listOpenFiles - before.listOpenFiles };
}

function track(harness: CacheHarness): CacheHarness {
  opened.push(harness);
  return harness;
}

function setUpAgy(withSubagent: boolean): { readonly world: AgyWorld; readonly h: CacheHarness } {
  const world = new AgyWorld(new FakeHost(), createTempRoot(), { wrapper: process.ppid, agy: process.pid, subagent: NEVER_ALIVE_PID });
  world.openSession(PARENT, agyTurn("owner asks parent", "PARENT_MARK_FIRST"));
  if (withSubagent) world.startSubagent(CHILD, agyTurn("subagent task", "CHILD_MARK"));
  return { world, h: track(createCacheHarness(world.harnessSpec())) };
}

function setUpClaude(): { readonly world: ClaudeWorld; readonly h: CacheHarness } {
  const world = new ClaudeWorld(new FakeHost(), createTempRoot(), { shell: process.ppid, claude: process.pid });
  world.useSession(FIRST, claudeTurn("owner asks first", "FIRST_MARK"));
  return { world, h: track(createCacheHarness(world.harnessSpec())) };
}

async function openAndSettle(h: CacheHarness): Promise<HttpReply> {
  const page = await h.open();
  await h.advance(OPEN_SETTLE_MS);
  return page;
}

/** 打开后空闲 30 秒：两种调用次数都不增加（说明记住的会话在用，不是每轮重找）。 */
async function expectQuietWhileIdle(h: CacheHarness): Promise<void> {
  const before = h.counts();
  await h.advance(IDLE_MS);
  const idle = delta(before, h.counts());
  expect(idle, `probe calls while idle: ${JSON.stringify(idle)}`).toEqual(NO_CALLS);
}

/** 状态变一次后再走 30 秒，返回这一次变化带来的调用次数。 */
async function changeStatusAndWait(h: CacheHarness, status: IdleOrWorking): Promise<ProbeCounts> {
  const before = h.counts();
  h.setStatus(status);
  await h.advance(IDLE_MS);
  return delta(before, h.counts());
}

interface SwitchSeen {
  readonly previousSessionId: string | null | undefined;
  readonly sessionId: string | null | undefined;
  readonly dividerKind: string | undefined;
  readonly dividerSessionId: string | undefined;
}

/** 跟读帧里的换会话帧：从哪段换到哪段，带的分界线是哪段。 */
function switchFrames(h: CacheHarness): readonly SwitchSeen[] {
  return h.streamFrames()
    .filter((frame: StreamFrame) => frame.kind === "conversation_session_switched")
    .map((frame) => ({ previousSessionId: frame.previousSessionId, sessionId: frame.sessionId, dividerKind: frame.divider?.kind, dividerSessionId: frame.divider?.sessionId }));
}

function expectSwitch(previousSessionId: string, sessionId: string): SwitchSeen {
  return { previousSessionId, sessionId, dividerKind: "divider", dividerSessionId: sessionId };
}

it("#1036 第 1 条：打开一段 agy 对话（实时跟读和读首屏同时开），「列进程」最多 1 次、「查打开文件」最多 2 次", async () => {
  const { h } = setUpAgy(false);
  const page = await openAndSettle(h);
  expect(page.status).toBe(200);
  expect(page.text).toContain("PARENT_MARK_FIRST");
  const counts = h.counts();
  expect(counts.listProcesses, JSON.stringify(counts)).toBeLessThanOrEqual(1);
  expect(counts.listOpenFiles, JSON.stringify(counts)).toBeLessThanOrEqual(2);
});

it("#1036 第 1 条：agy 对话开着空闲 30 秒，「列进程」「查打开文件」次数都不增加，之后新写的内容照样跟读到", async () => {
  const { world, h } = setUpAgy(false);
  await openAndSettle(h);
  await expectQuietWhileIdle(h);
  world.append(PARENT, agyTurn("owner asks again", "PARENT_MARK_AFTER_IDLE"));
  await h.advance(OPEN_SETTLE_MS);
  expect(h.streamText()).toContain("PARENT_MARK_AFTER_IDLE");
});

it("#1036 第 1 条：对话文件从在长变成不长，只在变的那一刻最多复查一次，之后再空闲 30 秒次数不再增加", async () => {
  const { world, h } = setUpAgy(false);
  await openAndSettle(h);
  const before = h.counts();
  for (const mark of ["PARENT_MARK_GROW_1", "PARENT_MARK_GROW_2", "PARENT_MARK_GROW_3"]) {
    world.append(PARENT, agyTurn("owner keeps asking", mark));
    await h.advance(600);
  }
  await h.advance(IDLE_MS);
  const settled = h.counts();
  const recheck = delta(before, settled);
  expect(recheck.listProcesses, JSON.stringify(recheck)).toBeLessThanOrEqual(1);
  expect(recheck.listOpenFiles, JSON.stringify(recheck)).toBeLessThanOrEqual(2);
  await h.advance(IDLE_MS);
  expect(delta(settled, h.counts()), "probe calls after the file stopped growing").toEqual(NO_CALLS);
  expect(h.streamText()).toContain("PARENT_MARK_GROW_3");
});

it.each<[IdleOrWorking, IdleOrWorking]>([["idle", "working"], ["working", "idle"]])(
  "#1036 第 1 条：AI 状态变化一次（%s → %s），「列进程」「查打开文件」最多各加 1 次",
  async (from, to) => {
    const { h } = setUpAgy(false);
    if (from !== "idle") h.setStatus(from);
    await openAndSettle(h);
    const change = await changeStatusAndWait(h, to);
    expect(change.listProcesses, JSON.stringify(change)).toBeLessThanOrEqual(1);
    expect(change.listOpenFiles, JSON.stringify(change)).toBeLessThanOrEqual(1);
  },
);

it("#1036 第 1 条：agy 已有记住的会话时发话，不再全量「列进程」；打开加发话「查打开文件」合计最多 2 次", async () => {
  const { h } = setUpAgy(false);
  await openAndSettle(h);
  const before = h.counts();
  const sent = await h.postMessage("owner follow-up");
  await h.advance(OPEN_SETTLE_MS);
  expect(sent.status).toBe(200);
  expect(h.sendToTerminal).toHaveBeenCalledTimes(1);
  expect(delta(before, h.counts()).listProcesses, JSON.stringify(h.counts())).toBe(0);
  expect(h.counts().listOpenFiles, JSON.stringify(h.counts())).toBeLessThanOrEqual(2);
});

it("#1036 第 1 条：Claude 已有记住的会话时发话，不再全量「列进程」", async () => {
  const { h } = setUpClaude();
  await openAndSettle(h);
  const before = h.counts();
  const sent = await h.postMessage("owner follow-up");
  await h.advance(OPEN_SETTLE_MS);
  expect(sent.status).toBe(200);
  expect(h.sendToTerminal).toHaveBeenCalledTimes(1);
  expect(delta(before, h.counts()).listProcesses, JSON.stringify(h.counts())).toBe(0);
});

it("#1036 第 2 条：Claude 清空换会话（同一进程的 <pid>.json 换了会话编号），记住会话以后照样切到新文件并插分界线", async () => {
  const { world, h } = setUpClaude();
  await openAndSettle(h);
  await expectQuietWhileIdle(h);
  world.useSession(CLEARED, claudeTurn("owner starts fresh", "CLEARED_MARK"));
  const change = await changeStatusAndWait(h, "working");
  expect(change.listProcesses, JSON.stringify(change)).toBeLessThanOrEqual(1);
  expect(switchFrames(h)).toEqual([expectSwitch(FIRST, CLEARED)]);
  expect(h.streamText()).toContain("CLEARED_MARK");
  const page = await h.getConversation();
  expect(page.status).toBe(200);
  expect(page.text).toContain("CLEARED_MARK");
  expect(page.text).not.toContain("FIRST_MARK");
});

it("#1036 第 2 条：Claude 恢复旧会话（<pid>.json 换回旧编号），记住会话以后照样切回旧文件并插分界线", async () => {
  const { world, h } = setUpClaude();
  await openAndSettle(h);
  await expectQuietWhileIdle(h);
  world.useSession(CLEARED, claudeTurn("owner starts fresh", "CLEARED_MARK"));
  const toCleared = await changeStatusAndWait(h, "working");
  world.useSession(FIRST);
  const toFirst = await changeStatusAndWait(h, "idle");
  expect(Math.max(toCleared.listProcesses, toFirst.listProcesses), JSON.stringify([toCleared, toFirst])).toBeLessThanOrEqual(1);
  expect(switchFrames(h)).toEqual([expectSwitch(FIRST, CLEARED), expectSwitch(CLEARED, FIRST)]);
  world.append(FIRST, claudeTurn("owner resumes", "RESUMED_MARK"));
  await h.advance(OPEN_SETTLE_MS);
  expect(h.streamText()).toContain("RESUMED_MARK");
  const page = await h.getConversation();
  expect(page.text).toContain("FIRST_MARK");
  expect(page.text).toContain("RESUMED_MARK");
  expect(page.text).not.toContain("CLEARED_MARK");
});

it("#1036 第 2 条：agy 起子代理（同一棵进程树多一把锁），记住会话以后仍跟着主会话的文件，不切到子代理、不插分界线", async () => {
  const { world, h } = setUpAgy(false);
  await openAndSettle(h);
  await expectQuietWhileIdle(h);
  world.startSubagent(CHILD, agyTurn("subagent task", "CHILD_MARK"));
  world.append(PARENT, agyTurn("owner asks parent again", "PARENT_MARK_NEXT"));
  const change = await changeStatusAndWait(h, "working");
  expect(change.listProcesses, JSON.stringify(change)).toBeLessThanOrEqual(1);
  expect(switchFrames(h)).toEqual([]);
  expect(h.streamText()).toContain("PARENT_MARK_NEXT");
  expect(h.streamText()).not.toContain("CHILD_MARK");
  const page = await h.getConversation();
  expect(page.text).toContain("PARENT_MARK_NEXT");
  expect(page.text).not.toContain("CHILD_MARK");
});

it("#1036 第 2 条：agy 换了会话（主进程的锁文件变了）且子代理开着，记住会话以后照样切到主进程的新会话并插分界线", async () => {
  const { world, h } = setUpAgy(true);
  const first = await openAndSettle(h);
  expect(first.text).toContain("PARENT_MARK_FIRST");
  expect(first.text).not.toContain("CHILD_MARK");
  await expectQuietWhileIdle(h);
  world.openSession(NEXT, agyTurn("owner starts over", "NEXT_MARK"));
  const change = await changeStatusAndWait(h, "working");
  expect(change.listProcesses, JSON.stringify(change)).toBeLessThanOrEqual(1);
  expect(switchFrames(h)).toEqual([expectSwitch(PARENT, NEXT)]);
  expect(h.streamText()).toContain("NEXT_MARK");
  expect(h.streamText()).not.toContain("CHILD_MARK");
  const page = await h.getConversation();
  expect(page.text).toContain("NEXT_MARK");
  expect(page.text).not.toContain("PARENT_MARK_FIRST");
  expect(page.text).not.toContain("CHILD_MARK");
});
