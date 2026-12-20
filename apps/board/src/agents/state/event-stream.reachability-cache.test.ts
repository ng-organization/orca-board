// @vitest-environment happy-dom
// #963 第 4 条：断线时间长时每次重连都会重新探一次 /health。同一次断线内探测结果要沿用，
// 恢复连接（或换成非网络错误）后再清掉，下一次断线重新探。
// 用注入的 fetchHealth 和受控的 waitForReconnect 逐次推进重连，不用真定时器、不靠 sleep；
// 只看 fetchHealth 被调了几次、store 里的 hostUnreachable / connectionState，不看内部实现。
import { Segment5BoardEventSchema, type Segment5BoardEvent } from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardStore, type BoardStore } from "./board-store.ts";
import { startBoardEventStream } from "./event-stream.ts";

type FetchHealth = (init: RequestInit) => Promise<Response>;
type StreamStep = () => Promise<AsyncIterable<Segment5BoardEvent>>;

const networkError: StreamStep = () => Promise.reject(new TypeError("Failed to fetch"));
const backendUnavailable: StreamStep = () =>
  Promise.reject(new ORPCError("BACKEND_UNAVAILABLE", { status: 503 }));

afterEach(() => {
  vi.restoreAllMocks();
});

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 50; i += 1) {
    await Promise.resolve();
  }
}

/** 每次重连等待都停住，直到测试放行；可以等「第 n 次停住」。 */
function createControlledWaits(): {
  readonly waitForReconnect: (delayMs: number, signal: AbortSignal) => Promise<void>;
  readonly untilParked: (count: number) => Promise<void>;
  readonly release: () => void;
} {
  const parked: Array<() => void> = [];
  let parkedCount = 0;
  let wake: (() => void) | null = null;
  return {
    waitForReconnect: (...[, signal]) =>
      new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => { resolve(); }, { once: true });
        parked.push(resolve);
        parkedCount += 1;
        const notify = wake;
        wake = null;
        notify?.();
      }),
    untilParked: async (count) => {
      while (parkedCount < count) {
        await new Promise<void>((resolve) => { wake = resolve; });
      }
      await flushMicrotasks();
    },
    release: () => {
      const next = parked.shift();
      if (next === undefined) throw new Error("no reconnect wait is parked");
      next();
    },
  };
}

/** 连上后先给一条 snapshot，然后停在下一次读取，等测试用 breakWith 让流出错。 */
function createConnectedStream(): {
  readonly step: StreamStep;
  readonly awaitingNextRead: Promise<void>;
  readonly breakWith: (err: Error) => void;
} {
  let markAwaiting: () => void = () => undefined;
  const awaitingNextRead = new Promise<void>((resolve) => { markAwaiting = resolve; });
  let rejectRead: ((err: Error) => void) | null = null;
  let sentSnapshot = false;
  const snapshot = Segment5BoardEventSchema.parse({
    kind: "snapshot",
    seq: 1,
    serverTime: "2026-12-19T08:00:00.000Z",
    reason: "initial",
    projects: [],
  });
  const iterable: AsyncIterable<Segment5BoardEvent> = {
    [Symbol.asyncIterator]: () => ({
      next: (): Promise<IteratorResult<Segment5BoardEvent>> => {
        if (!sentSnapshot) {
          sentSnapshot = true;
          return Promise.resolve({ done: false, value: snapshot });
        }
        return new Promise<IteratorResult<Segment5BoardEvent>>((...[, reject]) => {
          rejectRead = reject;
          markAwaiting();
        });
      },
    }),
  };
  return {
    step: () => Promise.resolve(iterable),
    awaitingNextRead,
    breakWith: (err) => {
      const reject = rejectRead;
      rejectRead = null;
      if (reject === null) throw new Error("stream is not waiting for a read");
      reject(err);
    },
  };
}

function hangUntilAborted(signal: AbortSignal): Promise<AsyncIterable<Segment5BoardEvent>> {
  return new Promise((...[, reject]) => {
    signal.addEventListener("abort", () => { reject(new DOMException("aborted", "AbortError")); }, { once: true });
  });
}

function startHarness(steps: readonly StreamStep[], fetchHealth: FetchHealth): {
  readonly store: BoardStore;
  readonly waits: ReturnType<typeof createControlledWaits>;
  readonly subscribeCalls: () => number;
  readonly stop: () => Promise<void>;
} {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const store = createBoardStore();
  const waits = createControlledWaits();
  let calls = 0;
  const stream = startBoardEventStream({
    adapter: {
      subscribeEvents: (...[, options]) => {
        const step = steps[calls];
        calls += 1;
        return step !== undefined ? step() : hangUntilAborted(options.signal);
      },
    },
    store,
    onUnauthorized: () => undefined,
    onVersionMismatch: () => undefined,
    fetchHealth,
    waitForReconnect: waits.waitForReconnect,
  });
  return {
    store,
    waits,
    subscribeCalls: () => calls,
    stop: async () => {
      stream.stop();
      await stream.done;
    },
  };
}

/** 放行当前停住的等待，让下一次连接跑完并停在第 count 次等待。 */
async function retryUntilParked(waits: ReturnType<typeof createControlledWaits>, count: number): Promise<void> {
  waits.release();
  await waits.untilParked(count);
}

it("#963 第 4 条 场景 A：同一次断线内连续 5 次网络错误，首次探测判定连不上电脑，之后沿用结果，fetchHealth 只调 1 次", async () => {
  const fetchHealth = vi.fn<FetchHealth>(() => Promise.reject(new TypeError("Load failed")));
  const h = startHarness(Array.from({ length: 5 }, () => networkError), fetchHealth);
  try {
    await h.waits.untilParked(1);
    expect(fetchHealth).toHaveBeenCalledTimes(1);
    expect(h.store.getSnapshot().hostUnreachable).toBe(true);
    for (let n = 2; n <= 5; n += 1) {
      await retryUntilParked(h.waits, n);
      expect(h.store.getSnapshot().hostUnreachable, `第 ${String(n)} 次失败后仍判定连不上电脑`).toBe(true);
    }
    expect(h.subscribeCalls()).toBe(5);
    expect(fetchHealth).toHaveBeenCalledTimes(1);
  } finally {
    await h.stop();
  }
});

it("#963 第 4 条 场景 B：同一次断线内连续 5 次网络错误，首次探测回 HTTP 503（电脑连得上），之后沿用结果，fetchHealth 只调 1 次", async () => {
  const fetchHealth = vi.fn<FetchHealth>(() => Promise.resolve(new Response("unavailable", { status: 503 })));
  const h = startHarness(Array.from({ length: 5 }, () => networkError), fetchHealth);
  try {
    await h.waits.untilParked(1);
    expect(fetchHealth).toHaveBeenCalledTimes(1);
    expect(h.store.getSnapshot().hostUnreachable).toBe(false);
    for (let n = 2; n <= 5; n += 1) {
      await retryUntilParked(h.waits, n);
      expect(h.store.getSnapshot().hostUnreachable, `第 ${String(n)} 次失败后仍判定电脑连得上`).toBe(false);
    }
    expect(h.subscribeCalls()).toBe(5);
    expect(fetchHealth).toHaveBeenCalledTimes(1);
  } finally {
    await h.stop();
  }
});

it("#963 第 4 条 场景 C：恢复连接后清掉沿用的探测结果，下一次断线重新探一次（两次断线各 3 次失败，累计 fetchHealth 2 次）", async () => {
  const fetchHealth = vi.fn<FetchHealth>(() => Promise.reject(new TypeError("Load failed")));
  const live = createConnectedStream();
  // 第一次断线：3 次网络错误；第 4 次连上并收到 snapshot；流断开进入第二次断线，之后再 2 次网络错误
  const h = startHarness([networkError, networkError, networkError, live.step, networkError, networkError], fetchHealth);
  try {
    await h.waits.untilParked(1);
    await retryUntilParked(h.waits, 2);
    await retryUntilParked(h.waits, 3);
    expect(fetchHealth, "第一次断线内只探 1 次").toHaveBeenCalledTimes(1);
    expect(h.store.getSnapshot().hostUnreachable).toBe(true);

    h.waits.release();
    await live.awaitingNextRead;
    await flushMicrotasks();
    expect(h.store.getSnapshot().connectionState).toBe("connected");
    expect(h.store.getSnapshot().hostUnreachable).toBe(false);

    live.breakWith(new TypeError("Load failed"));
    await h.waits.untilParked(4);
    expect(fetchHealth, "恢复连接后的新一次断线要重新探").toHaveBeenCalledTimes(2);
    expect(h.store.getSnapshot().hostUnreachable).toBe(true);
    await retryUntilParked(h.waits, 5);
    await retryUntilParked(h.waits, 6);
    expect(h.subscribeCalls()).toBe(6);
    expect(fetchHealth, "第二次断线内也只探 1 次").toHaveBeenCalledTimes(2);
  } finally {
    await h.stop();
  }
});

it("#963 第 4 条 场景 D：中间换成非网络错误（BACKEND_UNAVAILABLE）会清掉沿用的结果，之后的网络错误重新探一次（累计 fetchHealth 2 次）", async () => {
  const fetchHealth = vi.fn<FetchHealth>(() => Promise.reject(new TypeError("Load failed")));
  const h = startHarness([networkError, networkError, backendUnavailable, networkError, networkError], fetchHealth);
  try {
    await h.waits.untilParked(1);
    await retryUntilParked(h.waits, 2);
    expect(fetchHealth, "前两次网络错误只探 1 次").toHaveBeenCalledTimes(1);
    expect(h.store.getSnapshot().hostUnreachable).toBe(true);

    await retryUntilParked(h.waits, 3);
    expect(h.store.getSnapshot().errorCode).toBe("BACKEND_UNAVAILABLE");
    expect(h.store.getSnapshot().hostUnreachable).toBe(false);

    await retryUntilParked(h.waits, 4);
    expect(fetchHealth, "非网络错误之后的网络错误要重新探").toHaveBeenCalledTimes(2);
    expect(h.store.getSnapshot().hostUnreachable).toBe(true);
    await retryUntilParked(h.waits, 5);
    expect(h.subscribeCalls()).toBe(5);
    expect(fetchHealth).toHaveBeenCalledTimes(2);
  } finally {
    await h.stop();
  }
});

it("#963 第 4 条 场景 E：首次探测还没回时又一次网络错误，不取消在途探测、不再发新探测", async () => {
  const inits: RequestInit[] = [];
  const fetchHealth = vi.fn<FetchHealth>((init) => {
    inits.push(init);
    return inits.length === 1
      ? new Promise<Response>(() => undefined)
      : Promise.resolve(new Response("unavailable", { status: 503 }));
  });
  const h = startHarness([networkError, networkError], fetchHealth);
  try {
    await h.waits.untilParked(1);
    expect(fetchHealth).toHaveBeenCalledTimes(1);

    await retryUntilParked(h.waits, 2);
    expect(fetchHealth, "在途探测期间不再发新探测").toHaveBeenCalledTimes(1);
    expect(inits[0]?.signal?.aborted ?? false, "首次探测没被快速重试取消").toBe(false);
  } finally {
    await h.stop();
  }
});
