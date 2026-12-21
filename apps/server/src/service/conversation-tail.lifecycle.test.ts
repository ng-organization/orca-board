// #1043 第 2 轮审查返工：订阅流在首次 next() 前被关掉也要摘除订阅者、停掉轮询；pollOnce 同步结束后不能卡死。
import { AgentIdSchema } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { ConversationOutputStore } from "./conversation-output-store.ts";
import { DeliveryMatcher } from "./delivery-matcher.ts";
import { ActiveConversationTail, type ConversationTailDeps } from "./conversation-tail.ts";
import { AGENT, advance, makeIdleHarness, useIdleClock, type IdleHarness } from "./conversation-tail-idle-test-fixture.ts";

const cleanups: (() => void)[] = [];
beforeEach(() => { useIdleClock(); });
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); vi.useRealTimers(); });

it("订阅后不调 next() 直接 return()：订阅者摘除、空 tail 被回收、轮询定时器停止", async () => {
  const h: IdleHarness = makeIdleHarness("claude_code");
  cleanups.push(() => { h.close(); });
  const ac = new AbortController();
  const sub = h.service.subscribeConversation(AGENT, undefined, ac.signal);
  if (!sub.ok) throw new Error("subscribe failed");
  await sub.stream.return(undefined);
  await advance(2_000);
  const locatesAfterClose = h.locateCalls();
  await advance(5_000);
  expect(h.locateCalls()).toBe(locatesAfterClose);
  expect(vi.getTimerCount()).toBe(0);
});

it("订阅后不调 next() 直接 throw()：同样清理干净", async () => {
  const h: IdleHarness = makeIdleHarness("claude_code");
  cleanups.push(() => { h.close(); });
  const sub = h.service.subscribeConversation(AGENT, undefined, new AbortController().signal);
  if (!sub.ok) throw new Error("subscribe failed");
  await expect(sub.stream.throw(new Error("boom"))).rejects.toThrow("boom");
  await advance(2_000);
  expect(vi.getTimerCount()).toBe(0);
});

it("已中止的 signal 订阅：不创建驻留的空 tail", async () => {
  const h: IdleHarness = makeIdleHarness("claude_code");
  cleanups.push(() => { h.close(); });
  const ac = new AbortController();
  ac.abort();
  const sub = h.service.subscribeConversation(AGENT, undefined, ac.signal);
  if (!sub.ok) throw new Error("subscribe failed");
  expect((await sub.stream.next()).done).toBe(true);
  await advance(2_000);
  expect(h.locateCalls()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("pollOnce 一轮同步抛错结束后，下一次 pollOnce 仍会真正执行", async () => {
  const getRuntime = vi.fn((): never => { throw new Error("runtime lookup failed"); });
  const deps: ConversationTailDeps = {
    agentId: AgentIdSchema.parse("m1:t1043"), getRuntime, logger: createNoopLogger(), outputStore: new ConversationOutputStore(),
    deliveryMatcher: new DeliveryMatcher(), now: () => new Date(),
    locateSession: () => Promise.resolve({ kind: "empty" }), getFileReader: () => null, getProviderReader: () => null,
    persistSession: vi.fn(), snapshotKnownSessionIds: () => [], onConversationSeqAdvanced: vi.fn(), onEmpty: vi.fn(),
  };
  const tail = new ActiveConversationTail(deps);
  await tail.pollOnce();
  await tail.pollOnce();
  expect(getRuntime).toHaveBeenCalledTimes(2);
});
