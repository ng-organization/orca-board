// 密码请求后台：过期、了结后只留编号一小会儿、等得最久的排前。时间全走假时钟，不真等。
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  FAKE_CLOCK, TTL_MS, cleanupAskpass, deniedEvents, isWiped, loadAskpassModules, notPending, outcomeEvent, startAskpass,
} from "./askpass-test-fixture.ts";

const T0 = Date.parse("2026-12-22T08:00:00.000Z");
const KEEP_OUTCOME_MS = 60_000;
const passwordBytes = (): Buffer => Buffer.from("假密码-Pa ss$1", "utf8");

beforeAll(loadAskpassModules);
beforeEach(() => { vi.useFakeTimers({ toFake: [...FAKE_CLOCK], now: T0 }); });
afterEach(async () => {
  await cleanupAskpass();
  vi.useRealTimers();
});

it("标准 4：从 claim 起满 ttlMs 才过期，两端都收到 expired，迟到的批准被拒、清零、一个字节都不写出", async () => {
  const env = await startAskpass();
  const { client: initiator, sessionToken } = await env.open();
  await vi.advanceTimersByTimeAsync(50_000);
  const askpass = await env.claim(sessionToken);
  expect(askpass.expiresAt).toBe(T0 + 50_000 + TTL_MS);
  await vi.advanceTimersByTimeAsync(TTL_MS - 1);
  expect((await env.service.listPending()).requests).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect((await env.service.listPending()).requests).toEqual([]);
  const late = passwordBytes();
  expect(await env.service.approve(askpass.requestId, late)).toEqual(notPending("expired"));
  expect(isWiped(late)).toBe(true);
  expect(await askpass.client.drain()).toEqual(deniedEvents("expired"));
  expect(await initiator.next()).toEqual(outcomeEvent(askpass.requestId, "expired"));
  // 发起端紧接着收到的是下一条请求的结果，说明迟到的密码没有写到这条连接上。
  const next = await env.claim(sessionToken);
  await env.service.reject(next.requestId);
  expect(await initiator.next()).toEqual(outcomeEvent(next.requestId, "rejected"));
});

it("标准 4：定时器晚到（电脑睡过去再醒）时，按时间已经过期的请求也批不了", async () => {
  const env = await startAskpass();
  const { sessionToken } = await env.open();
  const askpass = await env.claim(sessionToken);
  vi.setSystemTime(T0 + TTL_MS + 1);
  const late = passwordBytes();
  expect(await env.service.approve(askpass.requestId, late)).toEqual(notPending("expired"));
  expect(isWiped(late)).toBe(true);
  await vi.advanceTimersByTimeAsync(TTL_MS);
  expect(await askpass.client.drain()).toEqual(deniedEvents("expired"));
});

it("标准 4：过期时间由调用方给的 ttlMs 定", async () => {
  const env = await startAskpass({ ttlMs: 5_000 });
  const { sessionToken } = await env.open();
  const askpass = await env.claim(sessionToken);
  expect(askpass.expiresAt).toBe(T0 + 5_000);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await askpass.client.drain()).toEqual(deniedEvents("expired"));
});

it("标准 8：了结后 60 秒内答得出为什么不行，过了 60 秒连编号也不留", async () => {
  const env = await startAskpass();
  const { sessionToken } = await env.open();
  const rejected = await env.claim(sessionToken);
  await env.service.reject(rejected.requestId);
  const approved = await env.claim(sessionToken);
  await env.service.approve(approved.requestId, passwordBytes());
  await vi.advanceTimersByTimeAsync(KEEP_OUTCOME_MS - 1_000);
  expect(await env.service.approve(rejected.requestId, passwordBytes())).toEqual(notPending("rejected"));
  expect(await env.service.reject(approved.requestId)).toEqual(notPending("approved"));
  await vi.advanceTimersByTimeAsync(1_001);
  const forgotten = passwordBytes();
  expect(await env.service.approve(rejected.requestId, forgotten)).toEqual(notPending("unknown"));
  expect(isWiped(forgotten)).toBe(true);
  expect(await env.service.reject(approved.requestId)).toEqual(notPending("unknown"));
});

it("对外的样子：listPending() 等得最久的排前，带后台现在的时间", async () => {
  const env = await startAskpass();
  const sessions = [await env.open(), await env.open(), await env.open()];
  const claimed: string[] = [];
  for (const { sessionToken } of sessions.toReversed()) {
    claimed.push((await env.claim(sessionToken)).requestId);
    await vi.advanceTimersByTimeAsync(1_000);
  }
  const { serverTime, requests } = await env.service.listPending();
  expect(serverTime).toBe(T0 + 3_000);
  expect(requests.map((request) => request.requestId)).toEqual(claimed);
  expect(requests.map((request) => request.requestedAt)).toEqual([T0, T0 + 1_000, T0 + 2_000]);
});
