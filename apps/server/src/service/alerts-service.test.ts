import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema,
  DeviceIdSchema,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  type AgentSummary,
  type ProjectGroup,
  type ProjectSummary,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createVapidKeyStore } from "../adapters/vapid-key-store.ts";
import { createDefaultWebPushFetch } from "../adapters/web-push-http.ts";
import { createAlertRuleEngine } from "./alert-rule-engine.ts";
import {
  AlertsServiceError,
  createAlertsService,
} from "./alerts-service.ts";
import {
  STALE_REMINDER_WINDOW_MS,
  computeDevicePushStatus,
  createAbortableSleep,
} from "./alerts-service-helpers.ts";
import { createAuthService } from "./auth-service.ts";
import type { AgentLifecycleEvent, AgentLifecycleListener, BoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.useRealTimers();
});

const DEVICE_ID = DeviceIdSchema.parse("dev:unit1032device");
const REMOTE_AGENT_ID = AgentIdSchema.parse("m2:t1");
const PROJECT: ProjectSummary = {
  kind: "local",
  id: ProjectIdSchema.parse("local:m1:0123456789abcdef"),
  machineCode: LOCAL_MACHINE_CODE,
  name: "demo",
};

function makeRemoteAgent(
  status: AgentSummary["status"],
  reachable: boolean,
): AgentSummary {
  const base = {
    id: REMOTE_AGENT_ID,
    terminalId: REMOTE_AGENT_ID,
    machineCode: "m2",
    machineLabel: "box2",
    projectId: PROJECT.id,
    name: "remote-ai",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code" as const,
    statusSince: "2026-12-20T00:00:00.000Z",
    activity: null,
    turnSeq: 1,
    ...(reachable ? {} : { machineReachable: false as const }),
  };
  return status === "waiting"
    ? { ...base, status: "waiting", waitingKind: "approval" }
    : { ...base, status, waitingKind: null };
}

function makeFakeBoard(initialProjects: readonly ProjectGroup[] = []): {
  readonly boardService: BoardService;
  readonly emit: (event: AgentLifecycleEvent) => void;
  readonly setRuntime: (agent: AgentSummary) => void;
} {
  const listeners = new Set<AgentLifecycleListener>();
  const runtimes = new Map<string, AgentSummary>();
  for (const group of initialProjects) {
    for (const agent of group.agents) runtimes.set(agent.id, agent);
  }
  const unused = (): never => {
    throw new Error("unused in unit test");
  };
  const boardService: BoardService = {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    listAgents: () => ({ serverTime: "2026-12-20T00:00:00.000Z", latestSeq: 0, projects: [...initialProjects] }),
    markAgentRead: unused,
    subscribeEvents: unused,
    listMachineStates: () => [],
    pollMachinesOnce: () => Promise.resolve(),
    pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: (agentId) => {
      const summary = runtimes.get(agentId);
      if (summary === undefined) return null;
      return {
        summary,
        project: PROJECT,
        terminal: null,
        hcAddress: null,
        machineInfo: { machineCode: summary.machineCode, hcMachineName: null, machineConnected: summary.machineReachable !== false },
      };
    },
    getTerminalRuntime: () => null,
    notifyConversationUpdated: () => undefined,
    onAgentLifecycleChange: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    readTerminalScreen: unused,
    watchTerminalScreen: unused,
  };
  return {
    boardService,
    emit: (event) => {
      for (const listener of listeners) listener(event);
    },
    setRuntime: (agent) => {
      runtimes.set(agent.id, agent);
    },
  };
}

it("computeDevicePushStatus handles null, VAPID mismatch, expired, failures, and 30d stale window", () => {
  const baseMs = Date.parse("2026-12-20T00:00:00.000Z");
  expect(computeDevicePushStatus(null, "pub-a", baseMs)).toEqual({
    subscribed: false,
    vapidPublicKeyMatches: false,
    lastPushStatus: null,
    lastPushAt: null,
    lastSuccessAt: null,
    consecutiveFailures: 0,
    needsReenableAlert: false,
    staleReminderSuggested: false,
  });

  const sub = {
    deviceId: DEVICE_ID,
    endpoint: "https://web.push.apple.com/sub1",
    keys: { p256dh: "BA1234567890123456", auth: "auth123456789012" },
    vapidPublicKey: "pub-old",
    clientKind: "mobile" as const,
    subscribed: true,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    lastPushStatus: "failed" as const,
    lastPushAt: "2026-12-20T01:00:00.000Z",
    lastSuccessAt: null,
    consecutiveFailures: 3,
    lastHttpStatus: 403,
    lastErrorCode: "http_403",
  };
  expect(computeDevicePushStatus(sub, "pub-new", baseMs + STALE_REMINDER_WINDOW_MS)).toMatchObject({
    subscribed: true,
    vapidPublicKeyMatches: false,
    needsReenableAlert: true,
    staleReminderSuggested: true,
  });
});

it("createAlertRuleEngine does not re-trigger remote agent reconnecting with unchanged status, but alerts on status change while offline", () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-12-20T00:00:00.000Z"));
  const alerts: string[] = [];
  const engine = createAlertRuleEngine({
    presenceTracker: { getSuppressionState: () => ({ pushSuppressed: false, suppressUntilMs: null }) },
    emitSseAlert: (ev) => { alerts.push(`${ev.severity}:${ev.items.map((i) => i.agentId).join(",")}`); },
    sendWebPush: () => undefined,
    holdMs: { waiting: 100, error: 100, new_reply: 100 },
    mergeWindowMs: 50,
  });
  engine.onSnapshot([{ ...PROJECT, agents: [makeRemoteAgent("waiting", false)] }], { reason: "initial" });
  engine.onAgentUpserted({ project: PROJECT, agent: makeRemoteAgent("waiting", true) });
  vi.advanceTimersByTime(1_000);
  expect(alerts).toEqual([]);

  engine.onAgentUpserted({ project: PROJECT, agent: makeRemoteAgent("working", false) });
  engine.onAgentUpserted({ project: PROJECT, agent: makeRemoteAgent("error", true) });
  vi.advanceTimersByTime(1_000);
  expect(alerts).toEqual(["error:m2:t1"]);
  engine.close();
});

it("alertsService rejects rotateVapid when env VAPID keys are configured and supports marked_read reset", () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-12-20T00:00:00.000Z"));
  const dir = mkdtempSync(join(tmpdir(), "orca-alerts-unit-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  const generated = createVapidKeyStore({ dataDir: dir }).load();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  cleanups.push(() => { store.close(); });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 50, retentionMaxHours: 24 });
  const publishedAlerts: string[] = [];
  const basePublishAlert = eventBus.publishAlertEvent.bind(eventBus);
  const trackedEventBus = {
    ...eventBus,
    publishAlertEvent: (draft: Parameters<typeof eventBus.publishAlertEvent>[0]) => {
      publishedAlerts.push(draft.kind);
      return basePublishAlert(draft);
    },
  };
  const board = makeFakeBoard([{ ...PROJECT, agents: [makeRemoteAgent("working", true)] }]);
  const service = createAlertsService({
    dataDir: dir,
    env: { ORCA_VAPID_PUBLIC_KEY: generated.publicKey, ORCA_VAPID_PRIVATE_KEY: generated.privateKey },
    store,
    authService,
    boardService: board.boardService,
    eventBus: trackedEventBus,
    logger,
    alerts: {
      pushFetch: () => Promise.resolve(new Response(null, { status: 201 })),
      rules: { holdMs: { waiting: 50, error: 50, new_reply: 50 }, mergeWindowMs: 50, workingResetMs: 5_000 },
    },
  });
  cleanups.push(() => { service.close(); });

  expect(() => service.rotateVapid()).toThrow(AlertsServiceError);
  expect(service.unsubscribePush(DEVICE_ID)).toEqual({ deviceId: DEVICE_ID, unsubscribed: false });

  board.emit({ kind: "snapshot_reconciled", liveAgentIds: new Set([REMOTE_AGENT_ID]), connectedMachines: new Set(["m1", "m2"]), isInitial: true });
  const errAgent = makeRemoteAgent("error", true);
  board.setRuntime(errAgent);
  board.emit({ kind: "updated", agentId: REMOTE_AGENT_ID, status: "error", turnSeq: 1 });
  vi.advanceTimersByTime(200);
  expect(publishedAlerts).toEqual(["alert_triggered"]);
  board.emit({ kind: "marked_read", agentId: REMOTE_AGENT_ID });
  const workingAgent = makeRemoteAgent("working", true);
  board.setRuntime(workingAgent);
  board.emit({ kind: "updated", agentId: REMOTE_AGENT_ID, status: "working", turnSeq: 1 });
  board.setRuntime(errAgent);
  board.emit({ kind: "updated", agentId: REMOTE_AGENT_ID, status: "error", turnSeq: 1 });
  vi.advanceTimersByTime(200);
  expect(publishedAlerts).toEqual(["alert_triggered", "alert_triggered"]);
  expect(service.getDevicePushStatus(DEVICE_ID).subscribed).toBe(false);
});

it("createDefaultWebPushFetch rejects disallowed URLs and pre-aborted signals; createAbortableSleep rejects immediately on abort", async () => {
  const pushFetch = createDefaultWebPushFetch();
  await expect(pushFetch("https://evil.example/push", { method: "POST" })).rejects.toThrow(/Disallowed/);

  const ac = new AbortController();
  ac.abort(new Error("aborted-before-send"));
  await expect(
    pushFetch("https://web.push.apple.com/test", { method: "POST", signal: ac.signal }),
  ).rejects.toThrow(/aborted-before-send/);

  vi.useFakeTimers();
  const shutdown = new AbortController();
  const waitBackoff = createAbortableSleep(shutdown.signal);
  const pending = waitBackoff(60_000);
  shutdown.abort();
  await expect(pending).rejects.toThrow(/alerts_service_closed/);
  expect(vi.getTimerCount()).toBe(0);
});
