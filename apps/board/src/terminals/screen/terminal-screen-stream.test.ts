import {
  TerminalIdSchema,
  type ResizeTerminalScreenInput,
  type TerminalScreenStreamEvent,
  type WatchTerminalScreenInput,
} from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { expect, it, vi } from "vitest";
import {
  startTerminalScreenStream,
  type TerminalScreenStreamAdapter,
  type TerminalScreenStreamDimensions,
} from "./terminal-screen-stream.ts";

function makeEventsIterable(
  events: readonly TerminalScreenStreamEvent[],
): AsyncIterable<TerminalScreenStreamEvent> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<TerminalScreenStreamEvent> {
      let index = 0;
      return {
        next(): Promise<IteratorResult<TerminalScreenStreamEvent>> {
          const item = events[index];
          if (item === undefined) return Promise.resolve({ done: true, value: undefined });
          index += 1;
          return Promise.resolve({ done: false, value: item });
        },
      };
    },
  };
}

function makeControllableStream() {
  const queue: Array<TerminalScreenStreamEvent | null> = [];
  const waiters: Array<(item: IteratorResult<TerminalScreenStreamEvent>) => void> = [];
  return {
    push(event: TerminalScreenStreamEvent): void {
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter({ done: false, value: event });
      else queue.push(event);
    },
    iterable: {
      [Symbol.asyncIterator](): AsyncIterator<TerminalScreenStreamEvent> {
        return {
          next(): Promise<IteratorResult<TerminalScreenStreamEvent>> {
            if (queue.length > 0) {
              const head = queue.shift() ?? null;
              return head === null
                ? Promise.resolve({ done: true, value: undefined })
                : Promise.resolve({ done: false, value: head });
            }
            return new Promise((resolve) => { waiters.push(resolve); });
          },
        };
      },
    } satisfies AsyncIterable<TerminalScreenStreamEvent>,
  };
}

it("reconnects on end(reason=disconnected) and stops with onEnded on real terminal exit", async () => {
  const calls: string[] = [];
  let attempt = 0;
  const adapter: TerminalScreenStreamAdapter = {
    watchScreen: () => {
      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve(
          makeEventsIterable([
            { kind: "init", cols: 80, rows: 24 },
            { kind: "output", data: "YQ==" },
            { kind: "end", reason: "disconnected" },
          ]),
        );
      }
      return Promise.resolve(
        makeEventsIterable([
          { kind: "init", cols: 100, rows: 30 },
          { kind: "resize", cols: 120, rows: 40 },
          { kind: "output", data: "Yg==" },
          { kind: "end", reason: "exited" },
        ]),
      );
    },
  };
  const handle = startTerminalScreenStream({
    terminalId: TerminalIdSchema.parse("m1:t1"),
    adapter,
    onInit: (cols, rows, reconnect) => { calls.push(`init:${String(cols)}x${String(rows)}:${String(reconnect)}`); },
    onOutput: (data) => { calls.push(`out:${data}`); },
    onResize: (cols, rows) => { calls.push(`resize:${String(cols)}x${String(rows)}`); },
    onEnded: (reason) => { calls.push(`end:${reason}`); },
    onReconnecting: () => { calls.push("reconnecting"); },
    onUnauthorized: () => { calls.push("unauthorized"); },
    onVersionMismatch: () => { calls.push("version"); },
    waitForReconnect: () => Promise.resolve(),
  });
  await handle.done;
  expect(calls).toEqual([
    "init:80x24:false",
    "out:YQ==",
    "reconnecting",
    "init:100x30:true",
    "resize:120x40",
    "out:Yg==",
    "end:exited",
  ]);
});

it("stops on UNAUTHORIZED and CONTRACT_VERSION_MISMATCH without retrying", async () => {
  const onUnauthorized = vi.fn();
  const onVersionMismatch = vi.fn();
  const unauthHandle = startTerminalScreenStream({
    terminalId: TerminalIdSchema.parse("m1:t1"),
    adapter: { watchScreen: () => Promise.reject(new ORPCError("UNAUTHORIZED", { status: 401 })) },
    onInit: vi.fn(), onOutput: vi.fn(), onResize: vi.fn(),
    onEnded: vi.fn(), onReconnecting: vi.fn(),
    onUnauthorized, onVersionMismatch,
    waitForReconnect: () => Promise.resolve(),
  });
  await unauthHandle.done;
  expect(onUnauthorized).toHaveBeenCalledTimes(1);

  const mismatchHandle = startTerminalScreenStream({
    terminalId: TerminalIdSchema.parse("m1:t1"),
    adapter: { watchScreen: () => Promise.reject(new ORPCError("CONTRACT_VERSION_MISMATCH", { status: 426 })) },
    onInit: vi.fn(), onOutput: vi.fn(), onResize: vi.fn(),
    onEnded: vi.fn(), onReconnecting: vi.fn(),
    onUnauthorized, onVersionMismatch,
    waitForReconnect: () => Promise.resolve(),
  });
  await mismatchHandle.done;
  expect(onVersionMismatch).toHaveBeenCalledTimes(1);
});

it("treats TERMINAL_NOT_FOUND as ended and retries transient network errors", async () => {
  let attempt = 0;
  const ended = vi.fn();
  const reconnecting = vi.fn();
  const handle = startTerminalScreenStream({
    terminalId: TerminalIdSchema.parse("m1:t1"),
    adapter: {
      watchScreen: () => {
        attempt += 1;
        if (attempt === 1) return Promise.reject(new TypeError("Failed to fetch"));
        return Promise.reject(new ORPCError("TERMINAL_NOT_FOUND", { status: 404 }));
      },
    },
    onInit: vi.fn(), onOutput: vi.fn(), onResize: vi.fn(),
    onEnded: ended, onReconnecting: reconnecting,
    onUnauthorized: vi.fn(), onVersionMismatch: vi.fn(),
    waitForReconnect: () => Promise.resolve(),
  });
  await handle.done;
  expect(reconnecting).toHaveBeenCalledTimes(1);
  expect(ended).toHaveBeenCalledWith("not_found");
});

it("passes live getDimensions on initial open and reconnect, including null fallback", async () => {
  const watchInputs: WatchTerminalScreenInput[] = [];
  let currentDims: TerminalScreenStreamDimensions | null = { cols: 48, rows: 32 };
  let attempt = 0;

  const handle = startTerminalScreenStream({
    terminalId: TerminalIdSchema.parse("m1:t1"),
    adapter: {
      watchScreen: (input) => {
        watchInputs.push(input);
        attempt += 1;
        if (attempt === 1) {
          currentDims = { cols: 132, rows: 44 };
          return Promise.resolve(makeEventsIterable([{ kind: "end", reason: "disconnected" }]));
        }
        if (attempt === 2) {
          currentDims = null;
          return Promise.resolve(makeEventsIterable([{ kind: "end", reason: "disconnected" }]));
        }
        return Promise.resolve(makeEventsIterable([{ kind: "end", reason: "exited" }]));
      },
    },
    getDimensions: () => currentDims,
    onInit: vi.fn(), onOutput: vi.fn(), onResize: vi.fn(),
    onEnded: vi.fn(), onReconnecting: vi.fn(),
    onUnauthorized: vi.fn(), onVersionMismatch: vi.fn(),
    waitForReconnect: () => Promise.resolve(),
  });

  await handle.done;
  expect(watchInputs).toEqual([
    { terminalId: "m1:t1", cols: 48, rows: 32 },
    { terminalId: "m1:t1", cols: 132, rows: 44 },
    { terminalId: "m1:t1" },
  ]);
});

it("flushes pre-init resize after init, coalesces concurrent resizes, and ignores duplicates", async () => {
  const resizeCalls: ResizeTerminalScreenInput[] = [];
  const resizeResolvers: Array<() => void> = [];
  const stream = makeControllableStream();

  const handle = startTerminalScreenStream({
    terminalId: TerminalIdSchema.parse("m1:t1"),
    adapter: {
      watchScreen: () => Promise.resolve(stream.iterable),
      resizeScreen: (input) => {
        resizeCalls.push(input);
        if (resizeCalls.length === 1) {
          return new Promise((resolve) => {
            resizeResolvers.push(() => { resolve({ cols: input.cols, rows: input.rows }); });
          });
        }
        return Promise.resolve({ cols: input.cols, rows: input.rows });
      },
    },
    onInit: vi.fn(), onOutput: vi.fn(), onResize: vi.fn(),
    onEnded: vi.fn(), onReconnecting: vi.fn(),
    onUnauthorized: vi.fn(), onVersionMismatch: vi.fn(),
    waitForReconnect: () => Promise.resolve(),
  });

  handle.requestResize(60, 30);
  stream.push({ kind: "init", cols: 48, rows: 32, streamId: "stream-1" });
  await vi.waitFor(() => {
    expect(resizeCalls).toEqual([{ terminalId: "m1:t1", streamId: "stream-1", cols: 60, rows: 30 }]);
  });

  handle.requestResize(90, 35);
  handle.requestResize(108, 22);
  resizeResolvers[0]?.();
  await vi.waitFor(() => { expect(resizeCalls).toHaveLength(2); });
  expect(resizeCalls[1]).toEqual({ terminalId: "m1:t1", streamId: "stream-1", cols: 108, rows: 22 });

  handle.requestResize(108, 22);
  expect(resizeCalls).toHaveLength(2);

  stream.push({ kind: "end", reason: "exited" });
  await handle.done;
});
