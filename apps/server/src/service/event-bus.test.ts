import {
  AgentIdSchema,
  DeviceIdSchema,
  DeviceNameSchema,
  MachineCodeSchema,
  RemoteRepoProjectIdSchema,
  TerminalIdSchema,
  type AgentId,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createBoardEventBus } from "./event-bus.ts";

function makeUpsertedDraft(agentIdStr: string, status: "working" | "idle") {
  const projectId = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
  return {
    kind: "agent_upserted" as const,
    serverTime: "2026-12-06T10:00:00.000Z",
    project: { kind: "remote_repo" as const, id: projectId, machineCode: null, name: "demo" },
    agent: {
      id: AgentIdSchema.parse(agentIdStr),
      terminalId: TerminalIdSchema.parse(agentIdStr),
      machineCode: MachineCodeSchema.parse("m1"),
      machineLabel: null,
      projectId,
      name: "worker",
      parentTerminalId: null,
      roleLabel: null,
      groupLabel: null,
      provider: "claude_code" as const,
      status,
      waitingKind: null,
      statusSince: "2026-12-06T10:00:00.000Z",
      activity: null,
      turnSeq: 1,
    },
  };
}

const liveAgents = (activities: ReadonlyMap<AgentId, string | null>) =>
  [...activities].map(([id, activity]) => ({ id, activity }));

it("emits initial snapshot, replays in-window events + live activities, and resyncs out-of-window", async () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  let tickMs = Date.parse("2026-12-06T10:00:00.000Z");
  const bus = createBoardEventBus({
    store,
    retentionMaxEvents: 2,
    retentionMaxHours: 24,
    now: () => new Date(tickMs),
  });
  const seqs = [
    bus.publishDurable(makeUpsertedDraft("m1:t1", "working"), "Step 1").seq,
    ((tickMs += 1000), bus.publishDurable(makeUpsertedDraft("m1:t2", "working"), "Step 2").seq),
    ((tickMs += 1000), bus.publishDurable(makeUpsertedDraft("m1:t3", "idle"), null).seq),
  ];
  expect(seqs).toEqual([1, 2, 3]);

  const activities = new Map<AgentId, string | null>([[AgentIdSchema.parse("m1:t2"), "Live step 2"]]);
  const source = { getSnapshotProjects: () => [], getLiveAgents: () => liveAgents(activities) };

  const ac1 = new AbortController();
  const first = await bus.subscribe(undefined, source, ac1.signal).next();
  ac1.abort();
  expect(first.value).toMatchObject({ kind: "snapshot", reason: "initial", seq: 3 });

  const ac2 = new AbortController();
  const iter2 = bus.subscribe(1, source, ac2.signal);
  const replayed: Segment5BoardEvent[] = [];
  for (let i = 0; i < 3; i += 1) {
    const next = await iter2.next();
    if (next.done !== true) replayed.push(next.value);
  }
  ac2.abort();
  expect(replayed.map((ev) => `${ev.kind}:${String(ev.seq)}`)).toEqual([
    "agent_upserted:2",
    "agent_upserted:3",
    "agent_activity:3",
  ]);
  expect(replayed[2]).toMatchObject({ kind: "agent_activity", activity: "Live step 2" });

  // In-window replay must ALSO emit agent_activity with activity: null when live activity was cleared (review #6)
  const clearedActivities = new Map<AgentId, string | null>([
    [AgentIdSchema.parse("m1:t2"), null],
  ]);
  const clearedSource = { getSnapshotProjects: () => [], getLiveAgents: () => liveAgents(clearedActivities) };
  const acCleared = new AbortController();
  const clearedIter = bus.subscribe(3, clearedSource, acCleared.signal);
  const clearedFrame = await clearedIter.next();
  acCleared.abort();
  expect(clearedFrame.value).toMatchObject({
    kind: "agent_activity",
    seq: 3,
    agentId: "m1:t2",
    activity: null,
  });

  const ac3 = new AbortController();
  const resync = await bus.subscribe(0, source, ac3.signal).next();
  ac3.abort();
  expect(resync.value).toMatchObject({ kind: "snapshot", reason: "resync", seq: 3 });
  store.close();
});

it("delivers live events published immediately after subscription without gaps", async () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const bus = createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24 });
  const source = { getSnapshotProjects: () => [], getLiveAgents: () => [] };

  const ac = new AbortController();
  const iter = bus.subscribe(undefined, source, ac.signal);
  expect((await iter.next()).value).toMatchObject({ kind: "snapshot", seq: 0 });

  const nextPromise = iter.next();
  bus.publishDurable(makeUpsertedDraft("m1:t9", "working"), "Compiling");
  expect((await nextPromise).value).toMatchObject({
    kind: "agent_upserted",
    seq: 1,
    agent: { id: "m1:t9", activity: "Compiling" },
  });
  ac.abort();
  store.close();
});

it("flushes already-buffered durable events before ending stream on closeAllSubscribers", async () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const bus = createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24 });
  const source = { getSnapshotProjects: () => [], getLiveAgents: () => [] };

  const iter = bus.subscribe(undefined, source);
  expect((await iter.next()).value).toMatchObject({ kind: "snapshot", seq: 0 });

  bus.publishDurable(makeUpsertedDraft("m1:t10", "working"), "Step A");
  bus.publishDurable(makeUpsertedDraft("m1:t11", "idle"), null);
  bus.closeAllSubscribers();

  const drained: Segment5BoardEvent[] = [];
  for await (const ev of iter) {
    drained.push(ev);
  }
  expect(drained.map((ev) => `${ev.kind}:${String(ev.seq)}`)).toEqual([
    "agent_upserted:1",
    "agent_upserted:2",
  ]);
  store.close();
});

it("disconnects only subscribers registered to a revoked device without leaking buffered frames", async () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const bus = createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24 });
  const source = { getSnapshotProjects: () => [], getLiveAgents: () => [] };
  const devA = DeviceIdSchema.parse("dev:0194b8c2a1f04e7a");
  const devB = DeviceIdSchema.parse("dev:0194b8c2a1f04e7b");

  const iterA1 = bus.subscribe(undefined, source, undefined, devA);
  const iterA2 = bus.subscribe(undefined, source, undefined, devA);
  const iterB = bus.subscribe(undefined, source, undefined, devB);
  const iterOwner = bus.subscribe(undefined, source, undefined, null);

  expect((await iterA1.next()).value).toMatchObject({ kind: "snapshot" });
  expect((await iterA2.next()).value).toMatchObject({ kind: "snapshot" });
  expect((await iterB.next()).value).toMatchObject({ kind: "snapshot" });
  expect((await iterOwner.next()).value).toMatchObject({ kind: "snapshot" });

  // Buffer an unread event on A1, keep A2 waiting on wake, then revoke devA.
  bus.publishDurable(makeUpsertedDraft("m1:t12", "working"), "Buffered before revoke");
  expect((await iterA2.next()).value).toMatchObject({ kind: "agent_upserted", seq: 1 });
  const waitingAfterDrainA2 = iterA2.next();

  expect(bus.closeSubscribersForDevice(devA)).toBe(2);
  expect(bus.closeSubscribersForDevice(devA)).toBe(0);
  expect((await iterA1.next()).done).toBe(true);
  expect((await waitingAfterDrainA2).done).toBe(true);

  // devB and host owner continue receiving both buffered and newly published events.
  expect((await iterB.next()).value).toMatchObject({ kind: "agent_upserted", seq: 1 });
  expect((await iterOwner.next()).value).toMatchObject({ kind: "agent_upserted", seq: 1 });
  bus.publishDurable(makeUpsertedDraft("m1:t13", "idle"), null);
  expect((await iterB.next()).value).toMatchObject({ kind: "agent_upserted", seq: 2 });
  expect((await iterOwner.next()).value).toMatchObject({ kind: "agent_upserted", seq: 2 });

  bus.closeAllSubscribers();
  store.close();
});

it("emits ephemeral alert_triggered, vapid_rotated, and push_delivery_alert events without advancing durable seq", async () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const bus = createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24, now: () => new Date("2026-12-20T12:00:00.000Z") });
  const source = { getSnapshotProjects: () => [], getLiveAgents: () => [] };
  const ac = new AbortController();
  const iter = bus.subscribe(undefined, source, ac.signal);
  expect((await iter.next()).value).toMatchObject({ kind: "snapshot", seq: 0 });

  const projectId = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
  bus.publishAlertEvent({
    kind: "alert_triggered", tag: "waiting-approval", severity: "waiting", waitingKind: "approval",
    merged: false, agentCount: 1,
    items: [{
      agentId: AgentIdSchema.parse("m1:t1"), agentName: "worker", provider: "claude_code",
      projectId, projectName: "demo", status: "waiting", waitingKind: "approval", questionId: null,
    }],
    unreadCounts: { total: 1, waiting: 1, error: 0, newReply: 0 },
  });
  bus.publishAlertEvent({ kind: "vapid_rotated", vapidPublicKey: `BA${"vapid988".repeat(10)}orcaA` });
  bus.publishAlertEvent({
    kind: "push_delivery_alert", deviceId: DeviceIdSchema.parse("dev:alerts988test1"),
    deviceName: DeviceNameSchema.parse("Phone"), reason: "consecutive_failures", consecutiveFailures: 3,
  });

  const received: Segment5BoardEvent[] = [];
  for (let i = 0; i < 3; i += 1) {
    const next = await iter.next();
    if (next.done !== true) received.push(next.value);
  }
  expect(received.map((ev) => `${ev.kind}:${String(ev.seq)}`)).toEqual([
    "alert_triggered:0", "vapid_rotated:0", "push_delivery_alert:0",
  ]);
  expect(bus.getLatestSeq()).toBe(0);
  expect(store.getEventRetentionBounds()).toEqual({ oldestRetainedSeq: null, latestSeq: 0 });
  ac.abort();
  bus.closeAllSubscribers();
  store.close();
});
