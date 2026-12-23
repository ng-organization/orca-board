// @vitest-environment happy-dom
import {
  AgentSummarySchema, BoardEventSchema, DeviceIdSchema, DeviceNameSchema,
  ProjectGroupSchema, Segment5BoardEventSchema,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { createBoardStore } from "./board-store.ts";

function makeInitialSnapshot() {
  return BoardEventSchema.parse({
    kind: "snapshot",
    seq: 5,
    serverTime: "2026-12-06T10:10:00.000Z",
    reason: "initial",
    projects: [
      ProjectGroupSchema.parse({
        kind: "remote_repo", id: "repo:2222222222222222", machineCode: null, name: "zeta",
        agents: [AgentSummarySchema.parse({
          id: "m1:t3", terminalId: "m1:t3", machineCode: "m1", machineLabel: null,
          projectId: "repo:2222222222222222", name: "zeta-waiting", parentTerminalId: null,
          roleLabel: null, groupLabel: null, provider: "claude_code", status: "waiting",
          waitingKind: "approval", statusSince: "2026-12-06T10:01:00.000Z", activity: null, turnSeq: 1,
        })],
      }),
    ],
  });
}

function makeAlertTriggeredEvent(serverTime: string) {
  return Segment5BoardEventSchema.parse({
    kind: "alert_triggered", seq: 5, serverTime,
    tag: "waiting-approval", severity: "waiting", waitingKind: "approval",
    merged: false, agentCount: 1,
    items: [{
      agentId: "m1:t3", agentName: "zeta-waiting", provider: "claude_code",
      projectId: "repo:2222222222222222", projectName: "zeta",
      status: "waiting", waitingKind: "approval", questionId: null,
    }],
    unreadCounts: { total: 1, waiting: 1, error: 0, newReply: 0 },
  });
}

it("applies ephemeral alert_triggered, vapid_rotated, and push_delivery_alert events without advancing durable seq", () => {
  const store = createBoardStore();
  store.applyEvent(makeInitialSnapshot(), Date.parse("2026-12-06T10:10:00.000Z"));
  const before = store.getSnapshot();

  expect(store.applyEvent(makeAlertTriggeredEvent("2026-12-06T10:10:03.000Z"), Date.parse("2026-12-06T10:10:01.000Z"))).toBe("applied");
  expect(store.getSnapshot()).toMatchObject({ lastAppliedDurableSeq: 5, serverTimeOffsetMs: 2000 });
  expect(store.getSnapshot().projects).toBe(before.projects);

  const vapidEvent = Segment5BoardEventSchema.parse({
    kind: "vapid_rotated", seq: 5, serverTime: "2026-12-06T10:10:05.000Z",
    vapidPublicKey: `BA${"vapid988".repeat(10)}orcaA`,
  });
  expect(store.applyEvent(vapidEvent, Date.parse("2026-12-06T10:10:02.000Z"))).toBe("applied");
  expect(store.getSnapshot()).toMatchObject({
    lastAppliedDurableSeq: 5, serverTimeOffsetMs: 3000, latestVapidRotation: { rotationId: 1 },
  });

  const deliveryAlertEvent = Segment5BoardEventSchema.parse({
    kind: "push_delivery_alert", seq: 5, serverTime: "2026-12-06T10:10:06.000Z",
    deviceId: DeviceIdSchema.parse("dev:alerts988test1"), deviceName: DeviceNameSchema.parse("Phone"),
    reason: "expired", consecutiveFailures: 1,
  });
  expect(store.applyEvent(deliveryAlertEvent, Date.parse("2026-12-06T10:10:02.000Z"))).toBe("applied");
  expect(store.getSnapshot()).toMatchObject({ lastAppliedDurableSeq: 5, serverTimeOffsetMs: 4000, errorCode: null });
});

it("skips redundant snapshot cloning and listener notification on no-op alert_triggered while clearing active store error", () => {
  const store = createBoardStore();
  store.applyEvent(makeInitialSnapshot(), Date.parse("2026-12-06T10:10:00.000Z"));
  const alertEvent = makeAlertTriggeredEvent("2026-12-06T10:10:03.000Z");
  store.applyEvent(alertEvent, Date.parse("2026-12-06T10:10:01.000Z"));

  const settled = store.getSnapshot();
  const listener = vi.fn();
  const unsub = store.subscribe(listener);
  expect(store.applyEvent(alertEvent, Date.parse("2026-12-06T10:10:01.000Z"))).toBe("applied");
  expect(store.getSnapshot()).toBe(settled);
  expect(listener).not.toHaveBeenCalled();

  store.setError("INTERNAL_ERROR");
  expect(store.applyEvent(alertEvent, Date.parse("2026-12-06T10:10:01.000Z"))).toBe("applied");
  expect(store.getSnapshot().errorCode).toBeNull();
  unsub();
});
