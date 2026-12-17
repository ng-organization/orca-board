import {
  BoardEventSchema,
  type BoardEvent,
  type SubscribeEventsInput,
} from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { expect, it } from "vitest";
import { createBoardStore } from "./board-store.ts";
import {
  startBoardEventStream,
  type EventStreamAdapter,
} from "./event-stream.ts";

function createSnapshotEvent(seq: number): BoardEvent {
  return BoardEventSchema.parse({
    kind: "snapshot",
    seq,
    serverTime: "2026-12-06T10:00:00.000Z",
    reason: seq === 1 ? "initial" : "resync",
    projects: [],
  });
}

function createWorkerUpsertEvent(seq: number): BoardEvent {
  return BoardEventSchema.parse({
    kind: "agent_upserted",
    seq,
    serverTime: "2026-12-06T10:00:02.000Z",
    project: {
      kind: "remote_repo",
      id: "repo:1111111111111111",
      machineCode: null,
      name: "orca-board",
    },
    agent: {
      id: "m1:t1",
      terminalId: "m1:t1",
      machineCode: "m1",
      machineLabel: null,
      projectId: "repo:1111111111111111",
      name: "worker-1",
      parentTerminalId: null,
      roleLabel: null,
      groupLabel: null,
      provider: "agy",
      status: "working",
      waitingKind: null,
      statusSince: "2026-12-06T10:00:01.000Z",
      activity: "Building board",
      turnSeq: 1,
    },
  });
}

function toAsyncIterable(
  events: readonly BoardEvent[],
  onAfterYield?: () => void,
): AsyncIterable<BoardEvent> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<BoardEvent> {
      let idx = 0;
      return {
        next(): Promise<IteratorResult<BoardEvent>> {
          const item = events[idx];
          if (item !== undefined) {
            idx += 1;
            return Promise.resolve({ done: false, value: item });
          }
          onAfterYield?.();
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
}

it("resumes with afterSeq and lastEventId after disconnect", async () => {
  const store = createBoardStore();
  const calls: {
    readonly input: SubscribeEventsInput;
    readonly lastEventId: string | undefined;
  }[] = [];
  const delays: number[] = [];
  let stopStream: (() => void) | null = null;

  const adapter: EventStreamAdapter = {
    subscribeEvents(input, options) {
      calls.push({ input, lastEventId: options.lastEventId });
      if (calls.length === 1) {
        return Promise.resolve(toAsyncIterable([createSnapshotEvent(7)]));
      }
      return Promise.resolve(
        toAsyncIterable([createWorkerUpsertEvent(8)], () => {
          stopStream?.();
        }),
      );
    },
  };

  const handle = startBoardEventStream({
    adapter,
    store,
    onUnauthorized: () => {
      throw new Error("unexpected unauthorized");
    },
    onVersionMismatch: () => {
      throw new Error("unexpected version mismatch");
    },
    waitForReconnect: (delayMs) => {
      delays.push(delayMs);
      return Promise.resolve();
    },
  });
  stopStream = handle.stop;
  await handle.done;

  expect(calls).toEqual([
    { input: {}, lastEventId: undefined },
    { input: { afterSeq: 7 }, lastEventId: "7" },
  ]);
  expect(delays).toEqual([500]);
  expect(store.getSnapshot().lastAppliedDurableSeq).toBe(8);
  expect(store.getSnapshot().totalAgentCount).toBe(1);
});

it("clears store and stops reconnecting on 401 UNAUTHORIZED", async () => {
  const store = createBoardStore();
  store.applyEvent(createSnapshotEvent(3));
  let unauthorizedCalls = 0;

  const adapter: EventStreamAdapter = {
    subscribeEvents() {
      return Promise.reject(
        new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" }),
      );
    },
  };

  const handle = startBoardEventStream({
    adapter,
    store,
    onUnauthorized: () => {
      unauthorizedCalls += 1;
    },
    onVersionMismatch: () => {
      throw new Error("unexpected version mismatch");
    },
    waitForReconnect: () => Promise.resolve(),
  });
  await handle.done;

  expect(unauthorizedCalls).toBe(1);
  expect(store.getSnapshot().hasSnapshot).toBe(false);
  expect(store.getSnapshot().lastAppliedDurableSeq).toBeNull();
});

it("triggers version mismatch callback and stops on 426", async () => {
  const store = createBoardStore();
  let mismatchCalls = 0;

  const adapter: EventStreamAdapter = {
    subscribeEvents() {
      return Promise.reject(
        new ORPCError("CONTRACT_VERSION_MISMATCH", {
          status: 426,
          message: "CONTRACT_VERSION_MISMATCH",
        }),
      );
    },
  };

  const handle = startBoardEventStream({
    adapter,
    store,
    onUnauthorized: () => {
      throw new Error("unexpected unauthorized");
    },
    onVersionMismatch: () => {
      mismatchCalls += 1;
    },
    waitForReconnect: () => Promise.resolve(),
  });
  await handle.done;

  expect(mismatchCalls).toBe(1);
  expect(store.getSnapshot().errorCode).toBe("CONTRACT_VERSION_MISMATCH");
});

function createDeferredEmptyStream(
  signal: AbortSignal,
  gate: { release: (() => void) | null },
): AsyncIterable<BoardEvent> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () =>
        new Promise((resolve) => {
          gate.release = () => {
            resolve({ done: true, value: undefined });
          };
          signal.addEventListener("abort", () => {
            resolve({ done: true, value: undefined });
          });
        }),
    }),
  };
}

function waitForConnectedOrMicrotask(
  store: ReturnType<typeof createBoardStore>,
  isReady: () => boolean,
): Promise<void> {
  return new Promise((resolve) => {
    const check = (): boolean => isReady() && store.getSnapshot().connectionState === "connected";
    if (check()) {
      resolve();
      return;
    }
    const unsub = store.subscribe(() => {
      if (check()) {
        unsub();
        resolve();
      }
    });
    queueMicrotask(() => {
      if (isReady() && store.getSnapshot().connectionState !== "connected") {
        unsub();
        resolve();
      }
    });
  });
}

it("marks connected, clears error, and resets backoff on HTTP 200 zero-frame reconnect (review #1)", async () => {
  const store = createBoardStore();
  store.applyEvent(createSnapshotEvent(4));
  let attempt = 0;
  const gate: { release: (() => void) | null } = { release: null };
  const delays: number[] = [];
  let stopStream: (() => void) | null = null;

  const adapter: EventStreamAdapter = {
    subscribeEvents(...args) {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new TypeError("socket closed"));
      if (attempt === 2) {
        return Promise.resolve(createDeferredEmptyStream(args[1].signal, gate));
      }
      stopStream?.();
      return Promise.resolve(toAsyncIterable([]));
    },
  };

  const handle = startBoardEventStream({
    adapter,
    store,
    initialBackoffMs: 250,
    onUnauthorized: () => {
      throw new Error("unexpected unauthorized");
    },
    onVersionMismatch: () => {
      throw new Error("unexpected version mismatch");
    },
    waitForReconnect: (delayMs) => {
      delays.push(delayMs);
      return Promise.resolve();
    },
  });
  stopStream = handle.stop;

  await waitForConnectedOrMicrotask(store, () => attempt === 2);
  expect(store.getSnapshot().connectionState).toBe("connected");
  expect(store.getSnapshot().errorCode).toBeNull();
  gate.release?.();
  await handle.done;
  expect(delays).toEqual([250, 250]);
});

it("resets cursor and reconnects for full snapshot on seq gap or pre-snapshot delta (review #2)", async () => {
  const store = createBoardStore();
  const seenInputs: SubscribeEventsInput[] = [];
  let stopStream: (() => void) | null = null;

  const adapter: EventStreamAdapter = {
    subscribeEvents(input) {
      seenInputs.push(input);
      if (seenInputs.length === 1) {
        // Pre-snapshot delta without initial snapshot must trigger resync
        return Promise.resolve(toAsyncIterable([createWorkerUpsertEvent(3)]));
      }
      if (seenInputs.length === 2) {
        // Snapshot at seq=5 followed by gap seq=8 (skipping 6, 7) must trigger resync
        return Promise.resolve(
          toAsyncIterable([createSnapshotEvent(5), createWorkerUpsertEvent(8)]),
        );
      }
      return Promise.resolve(
        toAsyncIterable([createSnapshotEvent(8)], () => {
          stopStream?.();
        }),
      );
    },
  };

  const handle = startBoardEventStream({
    adapter,
    store,
    onUnauthorized: () => {
      throw new Error("unexpected unauthorized");
    },
    onVersionMismatch: () => {
      throw new Error("unexpected version mismatch");
    },
    waitForReconnect: () => Promise.resolve(),
  });
  stopStream = handle.stop;
  await handle.done;

  expect(seenInputs).toEqual([{}, {}, {}]);
  expect(store.getSnapshot().hasSnapshot).toBe(true);
  expect(store.getSnapshot().lastAppliedDurableSeq).toBe(8);
});
