import {
  MAX_TERMINAL_SCREEN_INPUT_BYTES,
  TerminalIdSchema,
  type SendTerminalScreenInput,
  type SendTerminalScreenOutput,
} from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { expect, it, vi } from "vitest";
import {
  createTerminalAttemptInputQueue,
  MAX_PENDING_TERMINAL_INPUT_BYTES,
} from "./terminal-input-queue.ts";

const TERMINAL_ID = TerminalIdSchema.parse("m1:t1");

function createDeferredSend() {
  let resolve: (val: SendTerminalScreenOutput) => void = () => undefined;
  let reject: (err: Error) => void = () => undefined;
  const promise = new Promise<SendTerminalScreenOutput>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

it("buffers early input until streamId binds, serializes in-flight requests, and coalesces queued chunks in FIFO order", async () => {
  const ac = new AbortController();
  const sent: SendTerminalScreenInput[] = [];
  const pending: Array<ReturnType<typeof createDeferredSend>> = [];

  const queue = createTerminalAttemptInputQueue(ac.signal, {
    terminalId: TERMINAL_ID,
    sendScreenInput: (input) => {
      sent.push(input);
      const d = createDeferredSend();
      pending.push(d);
      return d.promise;
    },
    onUnauthorized: vi.fn(),
    onVersionMismatch: vi.fn(),
    onFatalStop: vi.fn(),
  });

  queue.enqueue("l");
  queue.enqueue("s");
  expect(sent).toHaveLength(0);

  queue.bindStreamId("s-1");
  expect(sent).toEqual([{ terminalId: "m1:t1", streamId: "s-1", data: "ls" }]);

  // While first batch is in-flight, enqueue several rapid chunks
  queue.enqueue(" ");
  queue.enqueue("-la");
  queue.enqueue("\r");
  expect(sent).toHaveLength(1);

  pending[0]?.resolve({ bytes: 2 });
  await vi.waitFor(() => {
    expect(sent).toEqual([
      { terminalId: "m1:t1", streamId: "s-1", data: "ls" },
      { terminalId: "m1:t1", streamId: "s-1", data: " -la\r" },
    ]);
  });
  pending[1]?.resolve({ bytes: 5 });
});

it("splits oversized multi-byte UTF-8 payloads on code-point boundaries and stops on close or UNAUTHORIZED", async () => {
  const ac = new AbortController();
  const sent: string[] = [];
  const onUnauthorized = vi.fn();
  const onFatalStop = vi.fn();

  const queue = createTerminalAttemptInputQueue(ac.signal, {
    terminalId: TERMINAL_ID,
    sendScreenInput: (input) => {
      sent.push(input.data);
      if (sent.length === 2) {
        return Promise.reject(new ORPCError("UNAUTHORIZED", { status: 401 }));
      }
      return Promise.resolve({ bytes: new TextEncoder().encode(input.data).byteLength });
    },
    onUnauthorized,
    onVersionMismatch: vi.fn(),
    onFatalStop,
  });

  queue.bindStreamId("s-utf8");
  const repeatCount = Math.floor(MAX_TERMINAL_SCREEN_INPUT_BYTES / 3) + 10;
  const bigChinese = "中".repeat(repeatCount);
  queue.enqueue(bigChinese);

  await vi.waitFor(() => {
    expect(onFatalStop).toHaveBeenCalledTimes(1);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  expect(sent).toHaveLength(2);
  expect(new TextEncoder().encode(sent[0] ?? "").byteLength).toBeLessThanOrEqual(
    MAX_TERMINAL_SCREEN_INPUT_BYTES,
  );
  expect(sent.join("")).toBe(bigChinese);

  queue.enqueue("ignored-after-fatal");
  await Promise.resolve();
  expect(sent).toHaveLength(2);
});

it("caps pre-streamId pending buffer at MAX_PENDING_TERMINAL_INPUT_BYTES", async () => {
  const ac = new AbortController();
  const sent: string[] = [];

  const queue = createTerminalAttemptInputQueue(ac.signal, {
    terminalId: TERMINAL_ID,
    sendScreenInput: (input) => {
      sent.push(input.data);
      return Promise.resolve({ bytes: new TextEncoder().encode(input.data).byteLength });
    },
    onUnauthorized: vi.fn(),
    onVersionMismatch: vi.fn(),
    onFatalStop: vi.fn(),
  });

  const oversized = "a".repeat(MAX_PENDING_TERMINAL_INPUT_BYTES + 10_000);
  queue.enqueue(oversized);
  expect(sent).toHaveLength(0);

  queue.bindStreamId("s-cap");
  queue.enqueue("SENTINEL");
  await vi.waitFor(() => {
    expect(sent.join("").endsWith("SENTINEL")).toBe(true);
  });

  const combined = sent.join("");
  const payloadSent = combined.slice(0, -"SENTINEL".length);
  const totalSentBytes = new TextEncoder().encode(payloadSent).byteLength;
  expect(totalSentBytes).toBeGreaterThan(0);
  expect(totalSentBytes).toBeLessThanOrEqual(MAX_PENDING_TERMINAL_INPUT_BYTES);
});
