import {
  TerminalIdSchema,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { startTerminalScreenStream } from "./terminal-screen-stream.ts";

it("resets backoff only after receiving init when watchScreen later throws a transport error", async () => {
  const recordedWaitMs: number[] = [];
  let attemptNum = 0;
  let stopLoop: (() => void) | null = null;

  const handle = startTerminalScreenStream({
    terminalId: TerminalIdSchema.parse("m1:t1"),
    initialBackoffMs: 200,
    maxBackoffMs: 2_000,
    onInit: vi.fn(),
    onOutput: vi.fn(),
    onResize: vi.fn(),
    onEnded: vi.fn(),
    onReconnecting: vi.fn(),
    onUnauthorized: vi.fn(),
    onVersionMismatch: vi.fn(),
    waitForReconnect: (delayMs) => {
      recordedWaitMs.push(delayMs);
      if (recordedWaitMs.length === 4) {
        stopLoop?.();
      }
      return Promise.resolve();
    },
    adapter: {
      watchScreen: () => {
        attemptNum += 1;
        if (attemptNum <= 2) {
          return Promise.reject(new TypeError("connect failed"));
        }
        if (attemptNum === 3) {
          return Promise.resolve({
            [Symbol.asyncIterator]: () => ({
              next: () => Promise.reject(new TypeError("dropped before init")),
            }),
          });
        }
        let sentInit = false;
        return Promise.resolve({
          [Symbol.asyncIterator]: () => ({
            next: (): Promise<IteratorResult<TerminalScreenStreamEvent>> => {
              if (!sentInit) {
                sentInit = true;
                return Promise.resolve({
                  done: false,
                  value: { kind: "init", cols: 80, rows: 24 },
                });
              }
              return Promise.reject(new TypeError("dropped after init"));
            },
          }),
        });
      },
    },
  });

  stopLoop = handle.stop;
  await handle.done;
  expect(recordedWaitMs).toEqual([200, 400, 800, 200]);
});
