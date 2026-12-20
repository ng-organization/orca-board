// @vitest-environment happy-dom
import { act, cleanup, render } from "@testing-library/react";
import { useState, useSyncExternalStore, type ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  OFFLINE_STATE_THRESHOLD_MS,
  createBoardStore,
  type BoardStore,
} from "./agents/state/board-store.ts";
import { useOfflineClockEffect } from "./use-board-effects.ts";

function setDocumentHidden(hidden: boolean): void {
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

function OfflineClockHarness(props: {
  readonly boardStore: BoardStore;
  readonly now: () => number;
  readonly onTickCount?: () => void;
}): ReactElement {
  const snapshot = useSyncExternalStore(
    (listener) => props.boardStore.subscribe(listener),
    () => props.boardStore.getSnapshot(),
  );
  const [nowMs, setNowMs] = useState<number>(() => props.now());
  const isDisconnected =
    snapshot.connectionState === "reconnecting" ||
    snapshot.connectionState === "offline";
  useOfflineClockEffect({
    disconnectedSinceMs: isDisconnected ? snapshot.disconnectedSinceMs : null,
    boardStore: props.boardStore,
    now: props.now,
    onTick: (ms) => {
      props.onTickCount?.();
      setNowMs(ms);
    },
  });
  return <span data-now-ms={nowMs} />;
}

afterEach(() => {
  cleanup();
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: false,
  });
  vi.useRealTimers();
});

it("does not loop or shift disconnectedSinceMs when hidden while disconnected with advancing clock", () => {
  let clockMs = 10_000;
  const now = (): number => {
    clockMs += 1;
    return clockMs;
  };
  let tickCount = 0;
  const store = createBoardStore();
  store.setConnectionState("connected", 1_000);
  store.setConnectionState("reconnecting", 5_000);

  render(
    <OfflineClockHarness
      boardStore={store}
      now={now}
      onTickCount={() => {
        tickCount += 1;
      }}
    />,
  );
  expect(tickCount).toBe(1);

  act(() => {
    setDocumentHidden(true);
  });
  expect(tickCount).toBe(2);
  expect(store.getSnapshot().disconnectedSinceMs).toBe(5_000);

  // Even if an external caller shifts disconnectedSinceMs while still hidden and disconnected,
  // the effect must not tear down and re-run into an update loop.
  act(() => {
    store.syncVisibility(false, 20_000);
  });
  expect(tickCount).toBe(2);
  expect(store.getSnapshot().connectionState).toBe("reconnecting");
});

it("deducts hidden duration on return and does not re-run the offline clock effect on external sinceMs updates", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-20T10:00:00.000Z"));
  const startMs = Date.now();
  let tickCount = 0;
  const store = createBoardStore();
  store.setConnectionState("connected", startMs);
  store.setConnectionState("reconnecting", startMs);

  render(
    <OfflineClockHarness
      boardStore={store}
      now={() => Date.now()}
      onTickCount={() => {
        tickCount += 1;
      }}
    />,
  );
  expect(tickCount).toBe(1);

  act(() => {
    vi.setSystemTime(startMs + 20_000);
    setDocumentHidden(true);
  });
  expect(tickCount).toBe(2);

  // Simulate staying hidden past the offline threshold.
  act(() => {
    vi.advanceTimersByTime(2 * OFFLINE_STATE_THRESHOLD_MS);
  });
  expect(store.getSnapshot().connectionState).toBe("reconnecting");
  expect(store.getSnapshot().disconnectedSinceMs).toBe(startMs);
  expect(tickCount).toBe(2);

  act(() => {
    setDocumentHidden(false);
  });
  expect(store.getSnapshot().connectionState).toBe("reconnecting");
  expect(store.getSnapshot().disconnectedSinceMs).toBe(
    startMs + 2 * OFFLINE_STATE_THRESHOLD_MS,
  );
  expect(tickCount).toBe(3);

  // Remaining 40s visible reaches the 1-minute offline threshold.
  act(() => {
    vi.advanceTimersByTime(OFFLINE_STATE_THRESHOLD_MS - 20_000);
  });
  expect(store.getSnapshot().connectionState).toBe("offline");
});
