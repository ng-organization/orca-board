import { afterEach, expect, it, vi } from "vitest";
import type { z } from "zod";
import { createHerdrClient } from "./herdr-client.ts";
import type {
  HerdrConnection,
  HerdrConnectionOptions,
  HerdrNotification,
} from "./herdr-connection.ts";
import type { HerdrFactEvent, HerdrSnapshotPayload } from "./herdr-types.ts";
import { createNoopLogger } from "./logger.ts";

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(err: Error): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolveFn: ((value: T) => void) | null = null;
  let rejectFn: ((err: Error) => void) | null = null;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return {
    promise,
    resolve(value: T): void {
      resolveFn?.(value);
    },
    reject(err: Error): void {
      rejectFn?.(err);
    },
  };
}

interface FakeConnectionHandle {
  readonly label: string;
  readonly connection: HerdrConnection;
  emit(notification: HerdrNotification): void;
  disconnect(reason: string): void;
}

type CallHandler = (method: string, params: Record<string, unknown>) => unknown;

function createFakeConnection(
  options: HerdrConnectionOptions,
  onCall: CallHandler,
): FakeConnectionHandle {
  let closed = false;
  const connection: HerdrConnection = {
    async call<T>(
      method: string,
      params: Record<string, unknown>,
      resultSchema: z.ZodType<T>,
    ): Promise<T> {
      const raw = await onCall(method, params);
      return resultSchema.parse(raw);
    },
    isClosed(): boolean {
      return closed;
    },
    close(): Promise<void> {
      closed = true;
      return Promise.resolve();
    },
  };
  return {
    label: options.label,
    connection,
    emit(notification: HerdrNotification): void {
      options.onNotification?.(notification);
    },
    disconnect(reason: string): void {
      closed = true;
      options.onClose?.(reason);
    },
  };
}

const EMPTY_LIST_RESULT = {
  terminals: [],
  hidden_finished: 0,
  machines: [],
};

afterEach(() => {
  vi.useRealTimers();
});

it("buffers missed notifications during initial sync so initial snapshot precedes missed and later events", async () => {
  const listStarted = createDeferred<undefined>();
  const listGate = createDeferred<unknown>();
  const handles: FakeConnectionHandle[] = [];
  const client = createHerdrClient({
    bin: "fake-hc",
    reconnectInitialMs: 50,
    reconnectMaxMs: 200,
    heartbeatTimeoutMs: 10_000,
    logger: createNoopLogger(),
    openConnection(opts) {
      const handle = createFakeConnection(opts, (method) => {
        if (method === "events.subscribe") return { seq: 1, terminals: [] };
        if (method === "terminal.list") {
          listStarted.resolve(undefined);
          return listGate.promise;
        }
        if (method === "machine.list") return { machines: [] };
        throw new Error(`Unexpected method: ${method}`);
      });
      handles.push(handle);
      return handle.connection;
    },
  });

  const timeline: string[] = [];
  const startPromise = client.start({
    onSnapshot(snapshot: HerdrSnapshotPayload) {
      timeline.push(`snapshot:${snapshot.source}:${String(snapshot.seq)}`);
    },
    onEvent(event: HerdrFactEvent) {
      timeline.push(`event:${event.type}:${String(event.seq)}`);
    },
  });

  await listStarted.promise;
  const eventsHandle = handles.find((h) => h.label === "events");
  expect(eventsHandle).toBeDefined();
  eventsHandle?.emit({ method: "missed", params: { seq: 2, terminals: [] } });
  eventsHandle?.emit({
    method: "event",
    params: { seq: 3, type: "title", terminal: "t1", data: { title: "ok" } },
  });

  listGate.resolve(EMPTY_LIST_RESULT);
  await startPromise;
  await client.close();

  expect(timeline).toEqual([
    "snapshot:initial:1",
    "snapshot:missed:2",
    "event:title:3",
  ]);
});

it("keeps source as initial after reconnect if the first connection closes before initial snapshot is dispatched", async () => {
  vi.useFakeTimers();
  const firstListStarted = createDeferred<undefined>();
  const firstListGate = createDeferred<unknown>();
  const firstMachineListGate = createDeferred<unknown>();
  let listCalls = 0;
  let subscribeCalls = 0;
  let disconnectedFirst = false;
  const handles: FakeConnectionHandle[] = [];

  const client = createHerdrClient({
    bin: "fake-hc",
    reconnectInitialMs: 50,
    reconnectMaxMs: 200,
    heartbeatTimeoutMs: 10_000,
    logger: createNoopLogger(),
    openConnection(opts) {
      const handle = createFakeConnection(opts, (method) => {
        if (method === "events.subscribe") {
          subscribeCalls += 1;
          return { seq: subscribeCalls, terminals: [] };
        }
        if (method === "terminal.list") {
          listCalls += 1;
          if (listCalls === 1) {
            firstListStarted.resolve(undefined);
            return firstListGate.promise;
          }
          return EMPTY_LIST_RESULT;
        }
        if (method === "machine.list") return firstMachineListGate.promise;
        throw new Error(`Unexpected method: ${method}`);
      });
      handles.push(handle);
      return handle.connection;
    },
  });

  const sources: string[] = [];
  const startPromise = client.start({
    onSnapshot(snapshot) {
      sources.push(snapshot.source);
    },
    onEvent() {
      // no-op
    },
    onConnectionState(connected) {
      if (connected && !disconnectedFirst) {
        disconnectedFirst = true;
        handles.find((h) => h.label === "events")?.disconnect("code=1");
      }
    },
  });

  await firstListStarted.promise;
  handles.find((h) => h.label === "events")?.emit({ method: "missed", params: { seq: 2, terminals: [] } });
  firstListGate.resolve(EMPTY_LIST_RESULT);
  firstMachineListGate.resolve({ machines: [] });
  await startPromise;

  await vi.advanceTimersByTimeAsync(50);
  await client.close();

  expect(sources).toEqual(["initial"]);
});

it("opens rpc connection in parallel with events.subscribe to avoid serial cold-start latency", async () => {
  const subGate = createDeferred<unknown>();
  const openedLabels: string[] = [];
  const client = createHerdrClient({
    bin: "fake-hc",
    reconnectInitialMs: 50,
    reconnectMaxMs: 200,
    heartbeatTimeoutMs: 10_000,
    logger: createNoopLogger(),
    openConnection(opts) {
      openedLabels.push(opts.label);
      return createFakeConnection(opts, (method) => {
        if (method === "events.subscribe") return subGate.promise;
        if (method === "terminal.list") return EMPTY_LIST_RESULT;
        throw new Error(`Unexpected method: ${method}`);
      }).connection;
    },
  });

  const startPromise = client.start({
    onSnapshot() {
      // no-op
    },
    onEvent() {
      // no-op
    },
  });

  expect(openedLabels).toContain("events");
  expect(openedLabels).toContain("rpc");

  subGate.resolve({ seq: 1, terminals: [] });
  await startPromise;
  await client.close();
});

it("does not double-schedule reconnect when events closes during initial subscribe", async () => {
  vi.useFakeTimers();
  const firstSubGate = createDeferred<unknown>();
  let eventsOpenCount = 0;
  const handles: FakeConnectionHandle[] = [];

  const client = createHerdrClient({
    bin: "fake-hc",
    reconnectInitialMs: 50,
    reconnectMaxMs: 200,
    heartbeatTimeoutMs: 10_000,
    logger: createNoopLogger(),
    openConnection(opts) {
      if (opts.label === "events") eventsOpenCount += 1;
      const currentEvents = eventsOpenCount;
      const handle = createFakeConnection(opts, (method) => {
        if (method === "events.subscribe") {
          return currentEvents === 1
            ? firstSubGate.promise
            : { seq: 2, terminals: [] };
        }
        if (method === "terminal.list") return EMPTY_LIST_RESULT;
        throw new Error(`Unexpected method: ${method}`);
      });
      handles.push(handle);
      return handle.connection;
    },
  });

  const sources: string[] = [];
  const startPromise = client.start({
    onSnapshot(snapshot) {
      sources.push(snapshot.source);
    },
    onEvent() {
      // no-op
    },
  });

  const firstEvents = handles.find((h) => h.label === "events");
  expect(firstEvents).toBeDefined();
  firstSubGate.reject(new Error("herdr connection (events) closed: code=1"));
  firstEvents?.disconnect("code=1");
  await startPromise;

  await vi.advanceTimersByTimeAsync(50);
  await client.close();

  expect(eventsOpenCount).toBe(2);
  expect(sources).toEqual(["initial"]);
});

it("refuses to spawn a framed client in attachTerminalObserve after close()", async () => {
  const client = createHerdrClient({
    bin: "nonexistent-hc-bin",
    reconnectInitialMs: 50,
    reconnectMaxMs: 200,
    heartbeatTimeoutMs: 10_000,
    logger: createNoopLogger(),
  });
  await client.close();
  await expect(client.attachTerminalObserve?.({ terminal: "t1" })).rejects.toThrow(/stopped/u);
});

it("omits docs from events.subscribe by default and forwards docs only when configured", async () => {
  const seenParams: Record<string, unknown>[] = [];
  const cases: readonly (readonly string[] | undefined)[] = [undefined, [], ["orca-wg-*"]];
  for (const docs of cases) {
    const client = createHerdrClient({
      bin: "fake-hc", reconnectInitialMs: 50, reconnectMaxMs: 200, heartbeatTimeoutMs: 10_000, logger: createNoopLogger(),
      ...(docs !== undefined ? { docs } : {}),
      openConnection: (opts) => createFakeConnection(opts, (method, params) => {
        if (method === "events.subscribe") { seenParams.push(params); return { seq: 1, terminals: [] }; }
        if (method === "terminal.list") return EMPTY_LIST_RESULT;
        throw new Error(`Unexpected method: ${method}`);
      }).connection,
    });
    await client.start({ onSnapshot: () => undefined, onEvent: () => undefined });
    await client.close();
  }
  expect(seenParams).toEqual([{}, {}, { docs: ["orca-wg-*"] }]);
});
