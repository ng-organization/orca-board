// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { createBoardStore } from "./board-store.ts";

it("keeps disconnectedSinceMs unchanged and skips notifications across repeated hidden syncVisibility calls", () => {
  const store = createBoardStore();
  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });
  try {
    store.setConnectionState("connected", 1_000);
    store.setConnectionState("reconnecting", 10_000);
    store.syncVisibility(true, 25_000);
    const countAfterHide = notifications;

    store.syncVisibility(true, 25_001);
    store.syncVisibility(true, 45_000);
    store.syncVisibility(true, 100_000);
    expect(store.getSnapshot().disconnectedSinceMs).toBe(10_000);
    expect(store.getSnapshot().connectionState).toBe("reconnecting");
    expect(notifications).toBe(countAfterHide);

    store.syncVisibility(false, 125_000);
    expect(store.getSnapshot().disconnectedSinceMs).toBe(110_000);
    expect(store.getSnapshot().connectionState).toBe("reconnecting");
    expect(notifications).toBe(countAfterHide + 1);
  } finally {
    unsub();
  }
});
