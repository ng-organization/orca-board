// #1588 同一个终端的读屏连接：画面变了要拿到新画面，关连接慢时不卡住读屏，终端不答时不越堆越多连接。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startSlowScreenTerminal } from "./herdr-slow-screen-test-fixture.ts";

const RPC_TIMEOUT_MS = 10_000;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("画面变了以后才要的读屏，拿到的一定是新画面，不搭变之前那次的车", async () => {
  const terminal = startSlowScreenTerminal(100);
  const early = terminal.read({});
  await vi.advanceTimersByTimeAsync(50);
  const queued = terminal.read({});
  await vi.advanceTimersByTimeAsync(100);
  terminal.show("after");
  const late = terminal.read({});
  await vi.advanceTimersByTimeAsync(1_000);
  expect([await early, await queued, await late]).toEqual(["before", "before", "after"]);
});

it("卡住的那条连接关得慢（真的要等到 1 秒后强杀）时，读屏到点就走", async () => {
  const terminal = startSlowScreenTerminal(null, 1_000);
  const settledAt = vi.fn<() => void>();
  const read = Promise.allSettled([terminal.read({})]).then(settledAt);
  await vi.advanceTimersByTimeAsync(RPC_TIMEOUT_MS + 100);
  expect(settledAt).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000);
  await read;
});

it("终端一直不答时，反复读屏不会越堆越多连接", async () => {
  const terminal = startSlowScreenTerminal(null);
  const reads: Promise<PromiseSettledResult<string>[]>[] = [];
  let mostOpen = 0;
  for (let round = 0; round < 20; round += 1) {
    reads.push(Promise.allSettled([terminal.read({})]));
    await vi.advanceTimersByTimeAsync(100);
    mostOpen = Math.max(mostOpen, terminal.openNow());
  }
  await vi.advanceTimersByTimeAsync(60_000);
  const outcomes = (await Promise.all(reads)).flat().map(({ status }) => status);
  expect(new Set(outcomes)).toEqual(new Set(["rejected"]));
  expect(mostOpen).toBe(1);
  expect(terminal.openNow()).toBe(0);
});
