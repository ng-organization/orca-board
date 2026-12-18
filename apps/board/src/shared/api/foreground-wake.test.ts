// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { resolveVisibleBoardAlerts } from "../../agents/alerts/BoardAlerts.tsx";
import { OFFLINE_STATE_THRESHOLD_MS, createBoardStore } from "../../agents/state/board-store.ts";
import {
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
  vi.restoreAllMocks();
});

it("fires subscribeForegroundReturn on visible/pageshow only and removes all listeners on unsubscribe", () => {
  const foregroundEvents: number[] = [];
  const wakeEvents: number[] = [];
  const unsubFg = subscribeForegroundReturn(() => {
    foregroundEvents.push(foregroundEvents.length + 1);
  });
  const unsubWake = subscribeReconnectWake(() => {
    wakeEvents.push(wakeEvents.length + 1);
  });

  setDocumentVisibility("hidden");
  expect(isDocumentHidden()).toBe(true);
  window.dispatchEvent(new Event("pageshow"));
  expect(foregroundEvents).toEqual([]);
  expect(wakeEvents).toEqual([]);

  setDocumentVisibility("visible");
  expect(isDocumentHidden()).toBe(false);
  expect(foregroundEvents).toEqual([1]);
  expect(wakeEvents).toEqual([1]);

  window.dispatchEvent(new Event("pageshow"));
  expect(foregroundEvents).toEqual([1, 2]);
  expect(wakeEvents).toEqual([1, 2]);

  window.dispatchEvent(new Event("online"));
  expect(foregroundEvents).toEqual([1, 2]);
  expect(wakeEvents).toEqual([1, 2, 3]);

  unsubFg();
  unsubWake();
  setDocumentVisibility("visible");
  window.dispatchEvent(new Event("pageshow"));
  window.dispatchEvent(new Event("online"));
  expect(foregroundEvents).toEqual([1, 2]);
  expect(wakeEvents).toEqual([1, 2, 3]);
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

it("preserves pre-background foreground disconnect duration and suppresses only connection alerts during quiet window", () => {
  const store = createBoardStore();
  store.setConnectionState("connected", 1_000);
  store.setConnectionState("reconnecting", 10_000);
  store.syncVisibility(true, 30_000);
  store.syncVisibility(false, 150_000);
  expect(store.getSnapshot().disconnectedSinceMs).toBe(130_000);
  expect(store.getSnapshot().connectionState).toBe("reconnecting");

  store.setConnectionState("offline", 130_000 + OFFLINE_STATE_THRESHOLD_MS);
  expect(store.getSnapshot().connectionState).toBe("offline");

  const quietState = resolveVisibleBoardAlerts({
    isAuthenticated: true,
    disconnectedSinceMs: 130_000,
    isForegroundQuiet: true,
    bannerError: "NETWORK_ERROR",
    storeError: "NETWORK_ERROR",
  });
  expect(quietState.showOfflineNotice).toBe(false);
  expect(quietState.authenticatedError).toBeNull();

  const nonNetworkActionError = resolveVisibleBoardAlerts({
    isAuthenticated: true,
    disconnectedSinceMs: 130_000,
    isForegroundQuiet: true,
    bannerError: "RATE_LIMITED",
    storeError: "NETWORK_ERROR",
  });
  expect(nonNetworkActionError.authenticatedError).toBe("RATE_LIMITED");
});
