import {
  TerminalIdSchema, type ResizeTerminalScreenInput, type ResizeTerminalScreenOutput,
  type TerminalScreenStreamEvent, type WatchTerminalScreenInput,
} from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { expect, it, vi } from "vitest";
import {
  startTerminalScreenStream, type TerminalScreenStreamAdapter,
  type TerminalScreenStreamDimensions, type TerminalScreenStreamOptions,
} from "./terminal-screen-stream.ts";

const TEST_TERMINAL_ID = TerminalIdSchema.parse("m1:t1");

interface DeferredResize {
  readonly promise: Promise<ResizeTerminalScreenOutput>;
  readonly resolve: (value: ResizeTerminalScreenOutput) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferredResize(): DeferredResize {
  let resolve: (value: ResizeTerminalScreenOutput) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<ResizeTerminalScreenOutput>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeEventsIterable(events: readonly TerminalScreenStreamEvent[]): AsyncIterable<TerminalScreenStreamEvent> {
  return {
    [Symbol.asyncIterator]: () => {
      let index = 0;
      return {
        next: (): Promise<IteratorResult<TerminalScreenStreamEvent>> => {
          const item = events[index];
          index += 1;
          return Promise.resolve(item === undefined ? { done: true, value: undefined } : { done: false, value: item });
        },
      };
    },
  };
}

function makeControllableStream(): {
  readonly push: (event: TerminalScreenStreamEvent) => void;
  readonly iterable: AsyncIterable<TerminalScreenStreamEvent>;
} {
  const queue: TerminalScreenStreamEvent[] = [];
  const waiters: Array<(item: IteratorResult<TerminalScreenStreamEvent>) => void> = [];
  return {
    push(event: TerminalScreenStreamEvent): void {
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter({ done: false, value: event });
      else queue.push(event);
    },
    iterable: {
      [Symbol.asyncIterator]: () => ({
        next: (): Promise<IteratorResult<TerminalScreenStreamEvent>> => {
          const head = queue.shift();
          return head !== undefined ? Promise.resolve({ done: false, value: head }) : new Promise((resolve) => { waiters.push(resolve); });
        },
      }),
    },
  };
}

function baseStreamOptions(adapter: TerminalScreenStreamAdapter, overrides: Partial<TerminalScreenStreamOptions> = {}): TerminalScreenStreamOptions {
  return {
    terminalId: TEST_TERMINAL_ID, adapter, onInit: vi.fn(), onOutput: vi.fn(), onResize: vi.fn(),
    onEnded: vi.fn(), onReconnecting: vi.fn(), onUnauthorized: vi.fn(), onVersionMismatch: vi.fn(),
    waitForReconnect: () => Promise.resolve(), ...overrides,
  };
}

it("reconnects on end(reason=disconnected) and stops with onEnded on real terminal exit", async () => {
  const calls: string[] = [];
  let attempt = 0;
  const adapter: TerminalScreenStreamAdapter = {
    watchScreen: () => {
      attempt += 1;
      return Promise.resolve(makeEventsIterable(attempt === 1
        ? [{ kind: "init", cols: 80, rows: 24 }, { kind: "output", data: "YQ==" }, { kind: "end", reason: "disconnected" }]
        : [{ kind: "init", cols: 100, rows: 30 }, { kind: "resize", cols: 120, rows: 40 }, { kind: "output", data: "Yg==" }, { kind: "end", reason: "exited" }]));
    },
  };
  const handle = startTerminalScreenStream(baseStreamOptions(adapter, {
    onInit: (cols, rows, reconnect) => { calls.push(`init:${String(cols)}x${String(rows)}:${String(reconnect)}`); },
    onOutput: (data) => { calls.push(`out:${data}`); },
    onResize: (cols, rows) => { calls.push(`resize:${String(cols)}x${String(rows)}`); },
    onEnded: (reason) => { calls.push(`end:${reason}`); },
    onReconnecting: () => { calls.push("reconnecting"); },
    onUnauthorized: () => { calls.push("unauthorized"); },
    onVersionMismatch: () => { calls.push("version"); },
  }));
  await handle.done;
  expect(calls).toEqual(["init:80x24:false", "out:YQ==", "reconnecting", "init:100x30:true", "resize:120x40", "out:Yg==", "end:exited"]);
});

it("stops on UNAUTHORIZED and CONTRACT_VERSION_MISMATCH without retrying", async () => {
  const onUnauthorized = vi.fn();
  const onVersionMismatch = vi.fn();
  const unauthHandle = startTerminalScreenStream(baseStreamOptions(
    { watchScreen: () => Promise.reject(new ORPCError("UNAUTHORIZED", { status: 401 })) },
    { onUnauthorized, onVersionMismatch },
  ));
  await unauthHandle.done;
  expect(onUnauthorized).toHaveBeenCalledTimes(1);

  const mismatchHandle = startTerminalScreenStream(baseStreamOptions(
    { watchScreen: () => Promise.reject(new ORPCError("CONTRACT_VERSION_MISMATCH", { status: 426 })) },
    { onUnauthorized, onVersionMismatch },
  ));
  await mismatchHandle.done;
  expect(onVersionMismatch).toHaveBeenCalledTimes(1);
});

it("treats TERMINAL_NOT_FOUND as ended and retries transient network errors", async () => {
  let attempt = 0;
  const onEnded = vi.fn();
  const onReconnecting = vi.fn();
  const handle = startTerminalScreenStream(baseStreamOptions({
    watchScreen: () => {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new TypeError("Failed to fetch"));
      return Promise.reject(new ORPCError("TERMINAL_NOT_FOUND", { status: 404 }));
    },
  }, { onEnded, onReconnecting }));
  await handle.done;
  expect(onReconnecting).toHaveBeenCalledTimes(1);
  expect(onEnded).toHaveBeenCalledWith("not_found");
});

it("passes live getDimensions on initial open and reconnect, including null fallback", async () => {
  const watchInputs: WatchTerminalScreenInput[] = [];
  let currentDims: TerminalScreenStreamDimensions | null = { cols: 48, rows: 32 };
  let attempt = 0;
  const handle = startTerminalScreenStream(baseStreamOptions({
    watchScreen: (input) => {
      watchInputs.push(input);
      attempt += 1;
      if (attempt === 1) { currentDims = { cols: 132, rows: 44 }; return Promise.resolve(makeEventsIterable([{ kind: "end", reason: "disconnected" }])); }
      if (attempt === 2) { currentDims = null; return Promise.resolve(makeEventsIterable([{ kind: "end", reason: "disconnected" }])); }
      return Promise.resolve(makeEventsIterable([{ kind: "end", reason: "exited" }]));
    },
  }, { getDimensions: () => currentDims }));
  await handle.done;
  expect(watchInputs).toEqual([{ terminalId: "m1:t1", cols: 48, rows: 32 }, { terminalId: "m1:t1", cols: 132, rows: 44 }, { terminalId: "m1:t1" }]);
});

it("flushes pre-init resize after init, coalesces concurrent resizes, and ignores duplicates", async () => {
  const resizeCalls: ResizeTerminalScreenInput[] = [];
  const firstDeferred = createDeferredResize();
  const stream = makeControllableStream();
  const handle = startTerminalScreenStream(baseStreamOptions({
    watchScreen: () => Promise.resolve(stream.iterable),
    resizeScreen: (input) => {
      resizeCalls.push(input);
      return resizeCalls.length === 1 ? firstDeferred.promise : Promise.resolve({ cols: input.cols, rows: input.rows });
    },
  }));

  handle.requestResize(60, 30);
  stream.push({ kind: "init", cols: 48, rows: 32, streamId: "stream-1" });
  await vi.waitFor(() => { expect(resizeCalls).toEqual([{ terminalId: "m1:t1", streamId: "stream-1", cols: 60, rows: 30 }]); });

  handle.requestResize(90, 35);
  handle.requestResize(108, 22);
  firstDeferred.resolve({ cols: 60, rows: 30 });
  await vi.waitFor(() => { expect(resizeCalls).toHaveLength(2); });
  expect(resizeCalls[1]).toEqual({ terminalId: "m1:t1", streamId: "stream-1", cols: 108, rows: 22 });

  handle.requestResize(108, 22);
  expect(resizeCalls).toHaveLength(2);
  stream.push({ kind: "end", reason: "exited" });
  await handle.done;
});

it("still sends resizeScreen when local target matches a prior remote resize push", async () => {
  const resizeCalls: ResizeTerminalScreenInput[] = [];
  const onResize = vi.fn();
  const stream = makeControllableStream();
  const handle = startTerminalScreenStream(baseStreamOptions({
    watchScreen: () => Promise.resolve(stream.iterable),
    resizeScreen: (input) => { resizeCalls.push(input); return Promise.resolve({ cols: input.cols, rows: input.rows }); },
  }, { onResize }));

  stream.push({ kind: "init", cols: 80, rows: 24, streamId: "stream-1" });
  stream.push({ kind: "resize", cols: 50, rows: 30 });
  await vi.waitFor(() => { expect(onResize).toHaveBeenCalledWith(50, 30); });

  handle.requestResize(50, 30);
  await vi.waitFor(() => { expect(resizeCalls).toEqual([{ terminalId: "m1:t1", streamId: "stream-1", cols: 50, rows: 30 }]); });
  stream.push({ kind: "end", reason: "exited" });
  await handle.done;
});

it("isolates a reconnected stream from a late-rejecting resizeScreen of the previous connection", async () => {
  const resizeCalls: ResizeTerminalScreenInput[] = [];
  const oldDeferred = createDeferredResize();
  const newDeferreds: Array<{ readonly input: ResizeTerminalScreenInput; readonly deferred: DeferredResize }> = [];
  const stream1 = makeControllableStream();
  const stream2 = makeControllableStream();
  let watchCount = 0;

  const handle = startTerminalScreenStream(baseStreamOptions({
    watchScreen: () => { watchCount += 1; return Promise.resolve(watchCount === 1 ? stream1.iterable : stream2.iterable); },
    resizeScreen: (input) => {
      resizeCalls.push(input);
      if (input.streamId === "stream-1") return oldDeferred.promise;
      const deferred = createDeferredResize();
      newDeferreds.push({ input, deferred });
      return deferred.promise;
    },
  }));

  stream1.push({ kind: "init", cols: 80, rows: 24, streamId: "stream-1" });
  await vi.waitFor(() => { expect(watchCount).toBe(1); });
  handle.requestResize(50, 25);
  await vi.waitFor(() => { expect(resizeCalls).toHaveLength(1); });

  stream1.push({ kind: "end", reason: "disconnected" });
  await vi.waitFor(() => { expect(watchCount).toBe(2); });
  stream2.push({ kind: "init", cols: 80, rows: 24, streamId: "stream-2" });
  await Promise.resolve();

  handle.requestResize(60, 30);
  handle.requestResize(64, 32);
  oldDeferred.reject(new DOMException("Aborted", "AbortError"));
  await vi.waitFor(() => { expect(resizeCalls).toContainEqual({ terminalId: "m1:t1", streamId: "stream-2", cols: 60, rows: 30 }); });
  newDeferreds[0]?.deferred.resolve({ cols: 60, rows: 30 });
  await vi.waitFor(() => { expect(resizeCalls).toContainEqual({ terminalId: "m1:t1", streamId: "stream-2", cols: 64, rows: 32 }); });
  newDeferreds[1]?.deferred.resolve({ cols: 64, rows: 32 });

  stream2.push({ kind: "end", reason: "exited" });
  await handle.done;
});

it("dispatches newer queued resize target when an in-flight resizeScreen fails transiently on the same stream", async () => {
  const resizeCalls: ResizeTerminalScreenInput[] = [];
  const firstDeferred = createDeferredResize();
  const stream = makeControllableStream();
  const handle = startTerminalScreenStream(baseStreamOptions({
    watchScreen: () => Promise.resolve(stream.iterable),
    resizeScreen: (input) => {
      resizeCalls.push(input);
      return resizeCalls.length === 1 ? firstDeferred.promise : Promise.resolve({ cols: input.cols, rows: input.rows });
    },
  }));

  stream.push({ kind: "init", cols: 80, rows: 24, streamId: "stream-1" });
  await Promise.resolve();
  handle.requestResize(50, 30);
  await vi.waitFor(() => { expect(resizeCalls).toHaveLength(1); });

  handle.requestResize(60, 35);
  firstDeferred.reject(new TypeError("Failed to fetch"));
  await vi.waitFor(() => {
    expect(resizeCalls).toEqual([
      { terminalId: "m1:t1", streamId: "stream-1", cols: 50, rows: 30 },
      { terminalId: "m1:t1", streamId: "stream-1", cols: 60, rows: 35 },
    ]);
  });

  stream.push({ kind: "end", reason: "exited" });
  await handle.done;
});

it("discards stale backoff pendingDims when getDimensions returns live size, while flushing when dims is null", async () => {
  const resizeCalls: ResizeTerminalScreenInput[] = [];
  const backoffGates: Array<() => void> = [];
  const streams = [makeControllableStream(), makeControllableStream()] as const;
  const onOutput = vi.fn();
  let currentDims: TerminalScreenStreamDimensions | null = { cols: 40, rows: 15 };
  let watchCount = 0;
  const handle = startTerminalScreenStream(baseStreamOptions({
    watchScreen: () => {
      const next = streams[watchCount] ?? streams[1];
      watchCount += 1;
      return Promise.resolve(next.iterable);
    },
    resizeScreen: (input) => { resizeCalls.push(input); return Promise.resolve({ cols: input.cols, rows: input.rows }); },
  }, {
    getDimensions: () => currentDims, onOutput,
    waitForReconnect: () => new Promise<void>((resolve) => { backoffGates.push(resolve); }),
  }));

  streams[0].push({ kind: "init", cols: 40, rows: 15, streamId: "stream-1" });
  streams[0].push({ kind: "end", reason: "disconnected" });
  await vi.waitFor(() => { expect(backoffGates).toHaveLength(1); });
  handle.requestResize(50, 20);
  currentDims = { cols: 70, rows: 30 };
  backoffGates[0]?.();
  await vi.waitFor(() => { expect(watchCount).toBe(2); });

  streams[1].push({ kind: "init", cols: 70, rows: 30, streamId: "stream-2" });
  streams[1].push({ kind: "output", data: "YQ==" });
  await vi.waitFor(() => { expect(onOutput).toHaveBeenCalledWith("YQ=="); });
  expect(resizeCalls).toEqual([]);
  handle.requestResize(76, 34);
  await vi.waitFor(() => { expect(resizeCalls).toEqual([{ terminalId: "m1:t1", streamId: "stream-2", cols: 76, rows: 34 }]); });
  streams[1].push({ kind: "end", reason: "exited" });
  await handle.done;

  const fallbackCalls: ResizeTerminalScreenInput[] = [];
  const fallbackGates: Array<() => void> = [];
  const fallbackStream = makeControllableStream();
  let fallbackAttempt = 0;
  const fallbackHandle = startTerminalScreenStream(baseStreamOptions({
    watchScreen: () => {
      fallbackAttempt += 1;
      return Promise.resolve(fallbackAttempt === 1
        ? makeEventsIterable([{ kind: "init", cols: 80, rows: 24, streamId: "s-1" }, { kind: "end", reason: "disconnected" }])
        : fallbackStream.iterable);
    },
    resizeScreen: (input) => { fallbackCalls.push(input); return Promise.resolve({ cols: input.cols, rows: input.rows }); },
  }, { waitForReconnect: () => new Promise<void>((resolve) => { fallbackGates.push(resolve); }) }));
  await vi.waitFor(() => { expect(fallbackGates).toHaveLength(1); });
  fallbackHandle.requestResize(62, 26);
  fallbackGates[0]?.();
  fallbackStream.push({ kind: "init", cols: 80, rows: 24, streamId: "s-2" });
  await vi.waitFor(() => { expect(fallbackCalls).toEqual([{ terminalId: "m1:t1", streamId: "s-2", cols: 62, rows: 26 }]); });
  fallbackStream.push({ kind: "end", reason: "exited" });
  await fallbackHandle.done;
});
