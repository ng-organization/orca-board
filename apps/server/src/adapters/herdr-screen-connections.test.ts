// #1588 同一个终端同时有几处在读屏：拉题那处只肯等一小会儿，它到点不能连累肯等的（按键前后核对、看终端画面）。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startSlowScreenTerminal } from "./herdr-slow-screen-test-fixture.ts";

const PULL_MS = 500;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("拉题正在读这个终端、到点放弃时，排在后面肯等的读屏照样读得到", async () => {
  const terminal = startSlowScreenTerminal(800);
  const settled = Promise.allSettled([terminal.read({ timeoutMs: PULL_MS }), terminal.read({}), terminal.read({ lines: 0 })]);
  await vi.advanceTimersByTimeAsync(5_000);
  const [, pressCheck, view] = await settled;
  expect({ pressCheck, view }).toEqual({
    pressCheck: { status: "fulfilled", value: "before" }, view: { status: "fulfilled", value: "before" },
  });
});

it("拉题先排上队、肯等的读屏并进同一次时，不跟着用拉题的短时限", async () => {
  const terminal = startSlowScreenTerminal(800);
  const settled = Promise.allSettled([terminal.read({ lines: 0 }), terminal.read({ timeoutMs: PULL_MS }), terminal.read({})]);
  await vi.advanceTimersByTimeAsync(5_000);
  const [view, , pressCheck] = await settled;
  expect({ view, pressCheck }).toEqual({
    view: { status: "fulfilled", value: "before" }, pressCheck: { status: "fulfilled", value: "before" },
  });
});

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

it("卡住的那条连接关得慢（真的要等到 1 秒后强杀）时，拉题照样到点就走", async () => {
  const terminal = startSlowScreenTerminal(null, 1_000);
  const settledAt = vi.fn<() => void>();
  const pull = Promise.allSettled([terminal.read({ timeoutMs: PULL_MS })]).then(settledAt);
  await vi.advanceTimersByTimeAsync(PULL_MS + 100);
  expect(settledAt).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000);
  await pull;
});

it("终端一直不答时，反复拉题不会越堆越多连接", async () => {
  const terminal = startSlowScreenTerminal(null);
  const pulls: Promise<PromiseSettledResult<string>[]>[] = [];
  let mostOpen = 0;
  for (let round = 0; round < 20; round += 1) {
    pulls.push(Promise.allSettled([terminal.read({ timeoutMs: PULL_MS })]));
    await vi.advanceTimersByTimeAsync(100);
    mostOpen = Math.max(mostOpen, terminal.openNow());
  }
  await vi.advanceTimersByTimeAsync(60_000);
  const outcomes = (await Promise.all(pulls)).flat().map(({ status }) => status);
  expect(new Set(outcomes)).toEqual(new Set(["rejected"]));
  expect(mostOpen).toBe(1);
  expect(terminal.openNow()).toBe(0);
});
