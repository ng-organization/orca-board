// @vitest-environment happy-dom
import {
  Segment5BoardEventSchema,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardStore } from "./board-store.ts";
import { startBoardEventStream } from "./event-stream.ts";

function setBoardDocVisibility(hidden: boolean): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: hidden ? "hidden" : "visible",
  });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

function createFailingAfterConnectBoardStream(): {
  readonly iterable: AsyncIterable<Segment5BoardEvent>;
  readonly rejectRead: (err: Error) => void;
} {
  let sentInitial = false;
  let rejectPending: ((err: Error) => void) | null = null;
  const initialSnapshot = Segment5BoardEventSchema.parse({
    kind: "snapshot",
    seq: 1,
    serverTime: "2026-12-07T10:10:00.000Z",
    reason: "initial",
    projects: [],
  });
  return {
    iterable: {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          if (!sentInitial) {
            sentInitial = true;
            return Promise.resolve({ done: false, value: initialSnapshot });
          }
          return new Promise<IteratorResult<Segment5BoardEvent>>((...[, reject]) => {
            rejectPending = reject;
          });
        },
      }),
    },
    rejectRead(err: Error): void {
      const fn = rejectPending;
      rejectPending = null;
      fn?.(err);
    },
  };
}

afterEach(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  vi.useRealTimers();
});

it("clears 10s historical backoff after connecting and reconnects immediately when iOS frozen stream fails post-wake", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-07T10:10:00.000Z"));
  const store = createBoardStore();
  let calls = 0;
  const live = createFailingAfterConnectBoardStream();

  const handle = startBoardEventStream({
    store,
    now: () => Date.now(),
    onUnauthorized: () => { throw new Error("unexpected 401"); },
    onVersionMismatch: () => { throw new Error("unexpected 426"); },
    adapter: {
      subscribeEvents: () => {
        calls += 1;
        if (calls <= 6 || calls >= 8) {
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        return Promise.resolve(live.iterable);
      },
    },
  });

  try {
    for (const ms of [0, 500, 1_000, 2_000, 4_000, 8_000, 10_000]) {
      await vi.advanceTimersByTimeAsync(ms);
    }
    expect(calls).toBe(7);
    expect(store.getSnapshot().connectionState).toBe("connected");

    setBoardDocVisibility(true);
    await vi.advanceTimersByTimeAsync(20_000);
    setBoardDocVisibility(false);
    expect(calls).toBe(7);

    await vi.advanceTimersByTimeAsync(25);
    live.rejectRead(new TypeError("Load failed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(8);

    await vi.advanceTimersByTimeAsync(450);
    expect(calls).toBe(8);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(9);
  } finally {
    handle.stop();
    await vi.advanceTimersByTimeAsync(0);
    await handle.done;
  }
});

it("keeps reconnecting and avoids shifting disconnectedSinceMs during repeated background retries", async () => {
  vi.useFakeTimers();
  const startMs = Date.parse("2026-12-07T10:10:00.000Z");
  vi.setSystemTime(startMs);
  const store = createBoardStore();
  let calls = 0;
  let disconnectSinceChanges = 0;
  let prevSince = store.getSnapshot().disconnectedSinceMs;
  const unsub = store.subscribe(() => {
    const nextSince = store.getSnapshot().disconnectedSinceMs;
    if (nextSince !== prevSince) {
      prevSince = nextSince;
      disconnectSinceChanges += 1;
    }
  });

  const handle = startBoardEventStream({
    store,
    now: () => Date.now(),
    onUnauthorized: () => { throw new Error("unexpected 401"); },
    onVersionMismatch: () => { throw new Error("unexpected 426"); },
    adapter: {
      subscribeEvents: () => {
        calls += 1;
        return Promise.reject(new TypeError("Failed to fetch"));
      },
    },
  });

  try {
    setBoardDocVisibility(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().connectionState).toBe("reconnecting");
    expect(store.getSnapshot().disconnectedSinceMs).toBe(startMs);
    expect(disconnectSinceChanges).toBe(1);

    // Run multiple failing retries past the 1-minute threshold while still hidden.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(calls).toBeGreaterThan(3);
    expect(store.getSnapshot().connectionState).toBe("reconnecting");
    expect(store.getSnapshot().disconnectedSinceMs).toBe(startMs);
    expect(disconnectSinceChanges).toBe(1);

    // Returning to visible deducts the full hidden duration.
    setBoardDocVisibility(false);
    expect(store.getSnapshot().connectionState).toBe("reconnecting");
    expect(store.getSnapshot().disconnectedSinceMs).toBe(startMs + 90_000);
  } finally {
    unsub();
    handle.stop();
    await vi.advanceTimersByTimeAsync(0);
    await handle.done;
  }
});
