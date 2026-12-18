// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import {
  FOREGROUND_EVENT_DEDUP_MS,
  isDocumentHidden,
  subscribeForegroundReturn,
  subscribeReconnectWake,
} from "./foreground-wake.ts";
import { startAbortableReconnectLoop } from "./reconnect-stream.ts";

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  Object.defineProperty(document, "hidden", { configurable: true, value: state === "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
}

afterEach(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("deduplicates adjacent visibilitychange(visible) and pageshow, supports standalone pageshow, and cleans up on unsubscribe", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-07T10:10:00.000Z"));
  const foregroundEvents: number[] = [];
  const wakeEvents: number[] = [];
  const unsubFg = subscribeForegroundReturn(() => {
    foregroundEvents.push(foregroundEvents.length + 1);
  });
  const unsubWake = subscribeReconnectWake(() => {
    wakeEvents.push(wakeEvents.length + 1);
  });

  window.dispatchEvent(new Event("pageshow"));
  expect(foregroundEvents).toEqual([1]);
  expect(wakeEvents).toEqual([1]);

  setDocumentVisibility("hidden");
  expect(isDocumentHidden()).toBe(true);
  window.dispatchEvent(new Event("pageshow"));
  expect(foregroundEvents).toEqual([1]);
  expect(wakeEvents).toEqual([1]);

  setDocumentVisibility("visible");
  await vi.advanceTimersByTimeAsync(20);
  window.dispatchEvent(new Event("pageshow"));
  expect(isDocumentHidden()).toBe(false);
  expect(foregroundEvents).toEqual([1, 2]);
  expect(wakeEvents).toEqual([1, 2]);

  await vi.advanceTimersByTimeAsync(FOREGROUND_EVENT_DEDUP_MS);
  window.dispatchEvent(new Event("pageshow"));
  await vi.advanceTimersByTimeAsync(10);
  setDocumentVisibility("visible");
  expect(foregroundEvents).toEqual([1, 2, 3]);
  expect(wakeEvents).toEqual([1, 2, 3]);

  setDocumentVisibility("hidden");
  await vi.advanceTimersByTimeAsync(10);
  setDocumentVisibility("visible");
  expect(foregroundEvents).toEqual([1, 2, 3, 4]);

  window.dispatchEvent(new Event("online"));
  expect(foregroundEvents).toEqual([1, 2, 3, 4]);
  expect(wakeEvents).toEqual([1, 2, 3, 4, 5]);

  unsubFg();
  unsubWake();
  setDocumentVisibility("hidden");
  setDocumentVisibility("visible");
  await vi.advanceTimersByTimeAsync(FOREGROUND_EVENT_DEDUP_MS + 10);
  window.dispatchEvent(new Event("pageshow"));
  window.dispatchEvent(new Event("online"));
  expect(foregroundEvents).toEqual([1, 2, 3, 4]);
  expect(wakeEvents).toEqual([1, 2, 3, 4, 5]);
});

it("does not interrupt an already active connection attempt when wake events fire", async () => {
  let attemptCount = 0;
  let activeSignalAborted = false;
  let releaseAttempt: () => void = () => undefined;

  const handle = startAbortableReconnectLoop({
    runAttempt: async (signal) => {
      attemptCount += 1;
      await new Promise<void>((resolve) => {
        releaseAttempt = resolve;
      });
      activeSignalAborted = signal.aborted;
      return { action: "stop" };
    },
    initialBackoffMs: 500,
    maxBackoffMs: 10_000,
  });

  await Promise.resolve();
  expect(attemptCount).toBe(1);
  setDocumentVisibility("hidden");
  setDocumentVisibility("visible");
  window.dispatchEvent(new Event("pageshow"));
  window.dispatchEvent(new Event("online"));
  expect(attemptCount).toBe(1);

  releaseAttempt();
  await handle.done;
  expect(activeSignalAborted).toBe(false);
});

it("resets 10s historical backoff and reconnects immediately when an active attempt fails shortly after foreground wake", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-07T10:10:00.000Z"));
  let attempts = 0;
  let failActiveAttempt: () => void = () => undefined;

  const handle = startAbortableReconnectLoop({
    runAttempt: async () => {
      attempts += 1;
      if (attempts <= 6) {
        return { action: "retry", resetBackoff: false };
      }
      if (attempts === 7) {
        await new Promise<void>((resolve) => {
          failActiveAttempt = resolve;
        });
        return { action: "retry", resetBackoff: true };
      }
      if (attempts === 8) {
        return { action: "retry", resetBackoff: false };
      }
      return { action: "stop" };
    },
    initialBackoffMs: 500,
    maxBackoffMs: 10_000,
  });

  for (const delayMs of [0, 500, 1_000, 2_000, 4_000, 8_000, 10_000]) {
    await vi.advanceTimersByTimeAsync(delayMs);
  }
  expect(attempts).toBe(7);

  setDocumentVisibility("hidden");
  await vi.advanceTimersByTimeAsync(30_000);
  setDocumentVisibility("visible");
  window.dispatchEvent(new Event("pageshow"));
  expect(attempts).toBe(7);

  await vi.advanceTimersByTimeAsync(15);
  failActiveAttempt();
  await vi.advanceTimersByTimeAsync(0);
  expect(attempts).toBe(8);

  await vi.advanceTimersByTimeAsync(400);
  expect(attempts).toBe(8);
  await vi.advanceTimersByTimeAsync(150);
  expect(attempts).toBe(9);
  await handle.done;
});
