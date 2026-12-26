// #1588 同一个终端的读屏连接：画面变了要拿到新画面，关连接慢时不卡住读屏，终端不答时不越堆越多连接。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHerdrClient } from "./herdr-client.ts";
import { startSlowScreenTerminal } from "./herdr-slow-screen-test-fixture.ts";
import type { ScreenReadLane } from "./herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "./logger.ts";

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

const LANES: readonly ScreenReadLane[] = ["view", "pull", "lookup", "recheck", "press"];

it.each(LANES)("终端一直不答时，%s 这一种用途反复读也只占一条连接", async (lane) => {
  const terminal = startSlowScreenTerminal(null);
  const reads: Promise<PromiseSettledResult<string>[]>[] = [];
  let mostOpen = 0;
  for (let round = 0; round < 20; round += 1) {
    reads.push(Promise.allSettled([terminal.read({ lane })]));
    await vi.advanceTimersByTimeAsync(100);
    mostOpen = Math.max(mostOpen, terminal.openNow());
  }
  await vi.advanceTimersByTimeAsync(60_000);
  await Promise.all(reads);
  expect(mostOpen).toBe(1);
  expect(terminal.openNow()).toBe(0);
});

it("各种用途各排各的队：同时读不互相等，连接最多一种用途一条", async () => {
  const terminal = startSlowScreenTerminal(100);
  const answered = vi.fn<() => void>();
  const reads = LANES.map((lane) => terminal.read({ lane }).then(answered));
  expect(terminal.openNow()).toBe(LANES.length);
  await vi.advanceTimersByTimeAsync(150);
  expect(answered).toHaveBeenCalledTimes(LANES.length);
  await Promise.all(reads);
});

it("读屏连接关不掉时，客户端的日志里记得下来", async () => {
  const debug = vi.fn<ServerLogger["debug"]>();
  const client = createHerdrClient({
    bin: "hc", reconnectInitialMs: 20, reconnectMaxMs: 100, heartbeatTimeoutMs: 10_000, logger: { ...createNoopLogger(), debug },
    openConnection: () => ({ call: () => Promise.reject(new Error("timed out")), isClosed: () => false, close: () => Promise.reject(new Error("still there")) }),
  });
  await expect(client.readTerminalScreen?.({ terminal: "t2" })).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(0);
  expect(debug).toHaveBeenCalledWith("herdr_screen_connection_close_failed", expect.anything());
});

it("同一个终端同一个 lines 的多次排队读屏合并成一次后续新读", async () => {
  let calls = 0;
  let releaseFirst: (() => void) | undefined;
  const reader = (await import("./herdr-screen-connections.ts")).createHerdrScreenReader(() => ({
    call: <T>(
      method: string,
      params: Record<string, unknown>,
      schema: { parse: (v: unknown) => T },
    ): Promise<T> => {
      expect(method).toBe("terminal.read");
      expect(params["terminal"]).toBe("t1");
      calls += 1;
      const num = calls;
      if (num === 1) {
        return new Promise<T>((resolve) => {
          releaseFirst = () => {
            resolve(schema.parse({ text: "first", complete: true, how: "screen" }));
          };
        });
      }
      return Promise.resolve(schema.parse({ text: `read-${String(num)}`, complete: true, how: "screen" }));
    },
    isClosed: () => false,
    close: () => Promise.resolve(),
  }));

  const p1 = reader({ terminal: "t1", lines: 20 });
  const p2 = reader({ terminal: "t1", lines: 20 });
  const p3 = reader({ terminal: "t1", lines: 20 });
  const p4 = reader({ terminal: "t1", lines: 20 });
  releaseFirst?.();
  const results = await Promise.all([p1, p2, p3, p4]);
  expect(calls).toBe(2);
  expect(results.map((r) => r.text)).toEqual(["first", "read-2", "read-2", "read-2"]);
});
