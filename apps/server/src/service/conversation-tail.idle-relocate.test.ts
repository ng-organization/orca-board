// #1108 验收测试（预写）：本地空闲 AI 会话在网页打开期间停止高频进程重定位与重复写库。
// 只认外面看得到的行为：
//   - 假定位器被调用的次数（真机上每调一次就是一轮 ps，agy 还要跑 lsof）；
//   - 真实 SQLite 文件里 conversation_sessions 表的写入次数（表触发器记账，任何插入、改写、删除都算）；
//   - 该会话的 last_activity_at；
//   - 订阅对话流收到的事件。
// 不看跟读内部字段，也不绑新加参数的名字：无论是暂停本地空闲重定位、把重定位周期拉长到 30 秒以上，
// 还是暂停本地空闲轮询靠终端生命周期事件 / 发送后 nudge 唤醒，都按同一组测试判。
// 时间全用假时钟推进，Date（服务的 now）跟着走：一旦误写库，last_activity_at 会被改成更晚的时刻，能直接抓到。
import { OutboundMessageIdSchema, type Identity } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AGENT, PAGE_OPENED_AT, REAL_LAST_ACTIVITY, SEEDED_TITLE, S_BRAND_NEW, S_IDLE, S_KNOWN_OLD,
  advance, advanceUntil, appendLines, hasBlockWithText, lineOf, makeIdleHarness, openConversationPage, useIdleClock,
  type IdleHarness, type IdleProvider, type OpenedPage,
} from "./conversation-tail-idle-test-fixture.ts";

const PROVIDERS: readonly IdleProvider[] = ["agy", "claude_code"];
const OWNER: Identity = { kind: "owner" };
/** 验收 1 的静置时长。 */
const IDLE_MS = 30_000;
/** 旧代码每 5 次无增长轮询（300ms × 5）就重定位一次，30 秒约 20 次；拉长周期的做法 30 秒内最多 1 次。 */
const MAX_LOCATES_WHILE_IDLE = 1;
/** 打开页面后先让初次定位与首轮跟读走完，再开始记基线。 */
const OPEN_SETTLE_MS = 300;
/** 验收 2「原有延迟标准」：本地跟读原来 300ms 一轮，事件到网页不超过 1 秒。 */
const LIVE_WITHIN_MS = 1_000;
/** AI 开工后过一会儿才往会话文件里写：内容必须靠工作态下的跟读拿到，而不是碰巧赶上唤醒那一轮。 */
const WRITE_LAG_MS = 200;

const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(() => { useIdleClock(); });

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.useRealTimers();
});

function startIdleTerminal(provider: IdleProvider): IdleHarness {
  const h = makeIdleHarness(provider);
  cleanups.push(() => { h.close(); });
  return h;
}

function openPage(h: IdleHarness): OpenedPage {
  const page = openConversationPage(h);
  cleanups.push(() => page.close());
  return page;
}

/** 浏览器打开会话页（拉会话列表、拉对话首页、订阅对话流），等初次定位走完后静置 30 秒。 */
async function openThenIdle(h: IdleHarness): Promise<OpenedPage> {
  await h.service.listSessions(OWNER, AGENT);
  await h.service.getConversation(OWNER, { agentId: AGENT });
  const page = openPage(h);
  await advance(OPEN_SETTLE_MS + IDLE_MS);
  return page;
}

function snapshot(h: IdleHarness): { readonly locates: number; readonly writes: number; readonly lastActivityAt: string | undefined } {
  return { locates: h.locateCalls(), writes: h.writes(), lastActivityAt: h.row(S_IDLE)?.lastActivityAt };
}

// ---- 验收 1 ----

it.each(PROVIDERS)("验收 1：打开本地空闲 %s 会话页静置 30 秒，不再每 1.5 秒重定位（ps/lsof），conversation_sessions 零写入，last_activity_at 不变", async (provider) => {
  const h = startIdleTerminal(provider);
  await h.service.listSessions(OWNER, AGENT);
  await h.service.getConversation(OWNER, { agentId: AGENT });
  const page = openPage(h);
  await advance(OPEN_SETTLE_MS);
  expect(h.locateCalls(), "打开页面时应已完成初次定位").toBeGreaterThan(0);
  const base = snapshot(h);
  await advance(IDLE_MS);
  const after = snapshot(h);
  expect(Date.now() - PAGE_OPENED_AT.getTime(), "假时钟（服务的 now）确实往后走了 30 秒以上").toBeGreaterThan(IDLE_MS);
  expect.soft(after.locates - base.locates, "静置 30 秒内的重定位次数（旧代码约 20 次）").toBeLessThanOrEqual(MAX_LOCATES_WHILE_IDLE);
  expect.soft(after.writes - base.writes, "静置 30 秒内 conversation_sessions 的写入次数").toBe(0);
  expect.soft(after.lastActivityAt, "last_activity_at 保持真实最后活动时间").toBe(base.lastActivityAt);
  expect(h.row(S_IDLE)).toMatchObject({ isCurrent: true, title: SEEDED_TITLE, filePath: h.files.idle });
  expect(page.events.filter((ev) => ev.kind === "conversation_reset" || ev.kind === "conversation_session_switched")).toEqual([]);
});

it.each(PROVIDERS)("验收 1（幂等短路）：%s 会话各字段没变、也没读到新对话内容时，反复定位（列会话、订阅初次定位、终端状态推送唤醒的重定位）都不写库，last_activity_at 仍是真实最后活动时间", async (provider) => {
  const h = startIdleTerminal(provider);
  const before = h.writes();
  await h.service.listSessions(OWNER, AGENT);
  await h.service.listSessions(OWNER, AGENT);
  openPage(h);
  await advance(OPEN_SETTLE_MS);
  for (let i = 0; i < 3; i += 1) {
    h.terminalUpdated("idle");
    await advance(OPEN_SETTLE_MS);
  }
  expect(h.locateCalls(), "确实发生了多次无变化的定位").toBeGreaterThanOrEqual(3);
  expect(h.writes() - before, "无变化定位期间 conversation_sessions 的写入次数").toBe(0);
  expect(h.row(S_IDLE)).toMatchObject({ lastActivityAt: REAL_LAST_ACTIVITY, isCurrent: true, title: SEEDED_TITLE });
  expect(h.row(S_KNOWN_OLD)).toMatchObject({ isCurrent: false });
});

it("验收 1（幂等短路不误伤）：会话字段真的变了（标题、文件路径、新会话插入、切换当前会话）时照常写库", () => {
  const h = startIdleTerminal("agy");
  const idle = h.sessionOf(S_IDLE);
  const upsert = (over: { readonly sessionId?: typeof S_IDLE; readonly filePath?: string; readonly title?: string }): void => {
    h.store.upsertConversationSession({
      agentId: AGENT, sessionId: idle.sessionId, provider: "agy", filePath: idle.filePath, fullFilePath: idle.fullFilePath,
      nowIso: new Date().toISOString(), markCurrent: true, ...over,
    });
  };
  const wrote = (act: () => void): number => { const w0 = h.writes(); act(); return h.writes() - w0; };
  expect(wrote(() => { upsert({ title: "renamed title" }); }), "标题变化").toBeGreaterThan(0);
  expect(h.row(S_IDLE)?.title).toBe("renamed title");
  expect(wrote(() => { upsert({ filePath: `${h.files.idle}.moved` }); }), "文件路径变化").toBeGreaterThan(0);
  expect(h.row(S_IDLE)?.filePath).toBe(`${h.files.idle}.moved`);
  expect(wrote(() => { upsert({ sessionId: S_BRAND_NEW, filePath: h.files.brandNew }); }), "新会话插入并成为当前会话").toBeGreaterThan(0);
  expect([h.row(S_BRAND_NEW)?.isCurrent, h.row(S_IDLE)?.isCurrent]).toEqual([true, false]);
  expect(wrote(() => { upsert({ filePath: `${h.files.idle}.moved`, title: "renamed title" }); }), "其余字段不变、只切回当前会话").toBeGreaterThan(0);
  expect([h.row(S_BRAND_NEW)?.isCurrent, h.row(S_IDLE)?.isCurrent]).toEqual([false, true]);
});

// ---- 验收 2 ----

it.each(PROVIDERS)("验收 2：%s 静置 30 秒后从看板发出新消息，AI 开工后写入的内容 1 秒内流到网页，后续流式回复也 1 秒内到", async (provider) => {
  const h = startIdleTerminal(provider);
  const page = await openThenIdle(h);
  const wm = await h.service.capturePreSendWatermark(AGENT);
  h.service.trackOutboundMessage({
    agentId: AGENT, messageId: OutboundMessageIdSchema.parse("msg:idle1108send"), text: "please continue",
    stagedImagePaths: [], preSendSessionId: wm.sessionId, preSendByteOffset: wm.byteOffset,
  });
  h.terminalUpdated("working");
  await advance(WRITE_LAG_MS);
  appendLines(h.files.idle, lineOf(provider, "owner", "please continue"));
  expect(await advanceUntil(() => hasBlockWithText(page.events, S_IDLE, "please continue"), LIVE_WITHIN_MS), "新消息到网页的假时间（ms）").not.toBeNull();
  appendLines(h.files.idle, lineOf(provider, "reply", "streamed reply part 1"));
  expect(await advanceUntil(() => hasBlockWithText(page.events, S_IDLE, "streamed reply part 1"), LIVE_WITHIN_MS), "流式回复到网页的假时间（ms）").not.toBeNull();
  const row = h.row(S_IDLE);
  expect(row).toMatchObject({ sessionId: S_IDLE, isCurrent: true, filePath: h.files.idle, title: SEEDED_TITLE });
  const lastActivityMs = new Date(row?.lastActivityAt ?? "invalid").getTime();
  expect(lastActivityMs >= Date.parse(REAL_LAST_ACTIVITY) && lastActivityMs <= Date.now(), "有新内容后 last_activity_at 仍是合法时刻，且不早于原值、不晚于现在").toBe(true);
});

it.each(PROVIDERS)("验收 2：%s 静置 30 秒后在终端里开新会话，1 秒内收到会话切换分割线和新会话的流式消息块，库里新会话成为当前会话", async (provider) => {
  const h = startIdleTerminal(provider);
  const page = await openThenIdle(h);
  appendLines(h.files.brandNew, lineOf(provider, "owner", "brand new task"));
  h.setLocated(h.sessionOf(S_BRAND_NEW));
  h.terminalUpdated("working");
  expect(await advanceUntil(() => hasBlockWithText(page.events, S_BRAND_NEW, "brand new task"), LIVE_WITHIN_MS), "新会话首条消息到网页的假时间（ms）").not.toBeNull();
  const switchAt = page.events.findIndex((ev) => ev.kind === "conversation_session_switched");
  expect(page.events[switchAt]).toMatchObject({
    kind: "conversation_session_switched", previousSessionId: S_IDLE, sessionId: S_BRAND_NEW,
    divider: { kind: "divider", reason: "session_switched", previousSessionId: S_IDLE, sessionId: S_BRAND_NEW },
  });
  expect(switchAt, "分割线排在新会话的消息块之前").toBeLessThan(page.events.findIndex((ev) => hasBlockWithText([ev], S_BRAND_NEW, "brand new task")));
  appendLines(h.files.brandNew, lineOf(provider, "reply", "brand new reply"));
  expect(await advanceUntil(() => hasBlockWithText(page.events, S_BRAND_NEW, "brand new reply"), LIVE_WITHIN_MS), "新会话流式回复到网页的假时间（ms）").not.toBeNull();
  expect(h.row(S_BRAND_NEW)).toMatchObject({ isCurrent: true, filePath: h.files.brandNew });
  expect([h.row(S_IDLE)?.isCurrent, h.row(S_KNOWN_OLD)?.isCurrent]).toEqual([false, false]);
});

it.each(PROVIDERS)("验收 2：%s 静置 30 秒后在终端里切回以前的会话，1 秒内收到会话切换分割线，之后在该会话里发的新消息也 1 秒内流到网页", async (provider) => {
  const h = startIdleTerminal(provider);
  const page = await openThenIdle(h);
  h.setLocated(h.sessionOf(S_KNOWN_OLD));
  h.terminalUpdated("idle");
  const switched = (): boolean => page.events.some((ev) => ev.kind === "conversation_session_switched" && ev.sessionId === S_KNOWN_OLD);
  expect(await advanceUntil(switched, LIVE_WITHIN_MS), "切换分割线到网页的假时间（ms）").not.toBeNull();
  expect(page.events.find((ev) => ev.kind === "conversation_session_switched")).toMatchObject({
    previousSessionId: S_IDLE, sessionId: S_KNOWN_OLD, divider: { kind: "divider", reason: "session_switched", previousSessionId: S_IDLE },
  });
  h.terminalUpdated("working");
  await advance(WRITE_LAG_MS);
  appendLines(h.files.knownOld, lineOf(provider, "owner", "back on the old task"));
  expect(await advanceUntil(() => hasBlockWithText(page.events, S_KNOWN_OLD, "back on the old task"), LIVE_WITHIN_MS), "切回后新消息到网页的假时间（ms）").not.toBeNull();
  expect([h.row(S_KNOWN_OLD)?.isCurrent, h.row(S_IDLE)?.isCurrent]).toEqual([true, false]);
});
