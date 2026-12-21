import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema,
  DeviceIdSchema,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  type AgentSummary,
  type DeviceId,
  type ProjectSummary,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { createAlertsService } from "./alerts-service.ts";
import { createAuthService } from "./auth-service.ts";
import type { AgentLifecycleEvent, AgentLifecycleListener, BoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.useRealTimers();
});

const PROJECT: ProjectSummary = {
  kind: "local",
  id: ProjectIdSchema.parse("local:m1:0123456789abcdef"),
  machineCode: LOCAL_MACHINE_CODE,
  name: "demo-project",
};

function makeSubscriberKeys(): { readonly p256dh: string; readonly auth: string } {
  const ecdh = createECDH("prime256v1");
  return {
    p256dh: ecdh.generateKeys().toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
}

function makeAgent(agentId: string, machineCode: "m1" | "m3", status: AgentSummary["status"]): AgentSummary {
  const id = AgentIdSchema.parse(agentId);
  const base = {
    id, terminalId: id, machineCode, machineLabel: machineCode === "m1" ? null : "box3",
    projectId: PROJECT.id, name: "remote-worker", parentTerminalId: null, roleLabel: null, groupLabel: null,
    provider: "claude_code" as const, statusSince: "2026-12-20T00:00:00.000Z", activity: null, turnSeq: 1,
  };
  return status === "waiting"
    ? { ...base, status: "waiting", waitingKind: "approval" }
    : { ...base, status, waitingKind: null };
}

function createFakeBoard(): {
  readonly boardService: BoardService;
  readonly emit: (ev: AgentLifecycleEvent) => void;
  readonly setRuntime: (agent: AgentSummary) => void;
} {
  const listeners = new Set<AgentLifecycleListener>();
  const runtimes = new Map<string, AgentSummary>();
  const unused = (): never => { throw new Error("unused"); };
  const boardService: BoardService = {
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    listAgents: () => ({ serverTime: "2026-12-20T00:00:00.000Z", latestSeq: 0, projects: [] }),
    markAgentRead: unused,
    subscribeEvents: unused,
    listMachineStates: () => [],
    pollMachinesOnce: () => Promise.resolve(),
    pruneExpiredCrashesOnce: () => undefined,
    getAgentRuntime: (id) => {
      const summary = runtimes.get(id);
      if (summary === undefined) return null;
      return {
        summary, project: PROJECT, terminal: null, hcAddress: null,
        machineInfo: { machineCode: summary.machineCode, hcMachineName: null, machineConnected: true },
      };
    },
    getTerminalRuntime: () => null,
    notifyConversationUpdated: () => undefined,
    onAgentLifecycleChange: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    readTerminalScreen: unused,
    watchTerminalScreen: unused,
  };
  return {
    boardService,
    emit: (ev) => { for (const fn of listeners) fn(ev); },
    setRuntime: (agent) => { runtimes.set(agent.id, agent); },
  };
}

function createHarness(options?: {
  readonly pushFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly logger?: ServerLogger;
  readonly onStoreReady?: (store: StoragePort) => void;
  readonly throwOnSseAlert?: boolean;
  readonly scanLines?: () => Promise<{ readonly kind: "clean" }>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "orca-alerts-lifecycle-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  const privateConfigPath = join(dir, "private.toml");
  writeFileSync(privateConfigPath, "# empty\n", "utf8");
  const rawStore = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  cleanups.push(() => { rawStore.close(); });
  options?.onStoreReady?.(rawStore);
  const logger = options?.logger ?? createNoopLogger();
  const authService = createAuthService({ store: rawStore, logger, credentialFileStore: null, ownerTokenOverride: null });
  const baseEventBus = createBoardEventBus({ store: rawStore, retentionMaxEvents: 50, retentionMaxHours: 24 });
  const sseAlerts: string[] = [];
  const basePublish = baseEventBus.publishAlertEvent.bind(baseEventBus);
  const eventBus = {
    ...baseEventBus,
    publishAlertEvent: (draft: Parameters<typeof baseEventBus.publishAlertEvent>[0]) => {
      if (options?.throwOnSseAlert === true) throw new Error("sqlite_bus_boom");
      sseAlerts.push(draft.kind);
      return basePublish(draft);
    },
  };
  const board = createFakeBoard();
  const fetchCalls: string[] = [];
  const service = createAlertsService({
    dataDir: dir, store: rawStore, authService, boardService: board.boardService, eventBus, logger,
    alerts: {
      pushFetch: options?.pushFetch ?? ((url) => { fetchCalls.push(url); return Promise.resolve(new Response(null, { status: 201 })); }),
      privacy: { privateConfigPath, scanLines: options?.scanLines ?? (() => Promise.resolve({ kind: "clean" as const })) },
      rules: { holdMs: { waiting: 20, error: 20, new_reply: 20 }, mergeWindowMs: 20, workingResetMs: 5_000 },
    },
  });
  cleanups.push(() => { service.close(); });

  const subscribePhone = (deviceIdStr: string): DeviceId => {
    const deviceId = DeviceIdSchema.parse(deviceIdStr);
    rawStore.savePairedDevice({ deviceId, tokenHash: randomBytes(32).toString("hex"), name: "Phone", pairedAt: "2026-12-20T00:00:00.000Z" });
    service.subscribePush(deviceId, { endpoint: `https://web.push.apple.com/${deviceIdStr}`, keys: makeSubscriberKeys(), clientKind: "mobile" });
    return deviceId;
  };
  return { service, sseAlerts, fetchCalls, subscribePhone, emit: board.emit, setRuntime: board.setRuntime };
}

it("alerts when a runtime-joined remote machine enters error without a snapshot_reconciled", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-12-20T00:00:00.000Z"));
  const h = createHarness();
  h.subscribePhone("dev:phone1032r1");
  h.emit({ kind: "snapshot_reconciled", liveAgentIds: new Set(), connectedMachines: new Set(["m1"]), isInitial: true });

  const remoteWorking = makeAgent("m3:t1", "m3", "working");
  h.setRuntime(remoteWorking);
  h.emit({ kind: "updated", agentId: remoteWorking.id, status: "working", turnSeq: 1 });
  await Promise.resolve();

  const remoteError = makeAgent("m3:t1", "m3", "error");
  h.setRuntime(remoteError);
  h.emit({ kind: "updated", agentId: remoteError.id, status: "error", turnSeq: 1 });
  await vi.advanceTimersByTimeAsync(100);

  expect(h.sseAlerts).toEqual(["alert_triggered"]);
  // PushPrivacyFilter performs a real async fs.stat() before invoking pushFetch;
  // restore real timers so vi.waitFor polls normally instead of hanging on fake timers.
  vi.useRealTimers();
  await vi.waitFor(() => {
    expect(h.fetchCalls).toHaveLength(1);
  });
});

it("close() aborts 503 retry backoff without sending another push, leaving timers, or writing store receipts", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-12-20T00:00:00.000Z"));
  let fetchCount = 0;
  let receiptCalls = 0;
  const h = createHarness({
    pushFetch: () => {
      fetchCount += 1;
      return Promise.resolve(new Response(null, { status: 503 }));
    },
    onStoreReady: (store) => {
      const orig = store.recordPushDeliveryReceipt.bind(store);
      vi.spyOn(store, "recordPushDeliveryReceipt").mockImplementation((input) => {
        receiptCalls += 1;
        return orig(input);
      });
    },
  });
  const deviceId = h.subscribePhone("dev:phone1032r2");

  const testPushPromise = h.service.sendTestPush({ deviceId });
  const settledRejection = testPushPromise.catch((err: unknown) => err);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchCount).toBe(1);

  h.service.close();
  const err = await settledRejection;
  expect(err).toBeInstanceOf(Error);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fetchCount).toBe(1);
  expect(receiptCalls).toBe(0);
});

it("catches SSE publish exceptions inside merge timer without crashing and logs a warning", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-12-20T00:00:00.000Z"));
  const warnings: string[] = [];
  const noop = createNoopLogger();
  const logger: ServerLogger = { ...noop, warn: (event) => { warnings.push(event); } };
  const h = createHarness({ logger, throwOnSseAlert: true });
  h.emit({ kind: "snapshot_reconciled", liveAgentIds: new Set(), connectedMachines: new Set(["m1"]), isInitial: true });

  const localErr = makeAgent("m1:t1", "m1", "error");
  h.setRuntime(localErr);
  h.emit({ kind: "updated", agentId: localErr.id, status: "error", turnSeq: 1 });
  await vi.advanceTimersByTimeAsync(100);

  expect(warnings).toContain("alerts_sse_emit_failed");
});

it("does not deliver push to invalidated subscriptions if VAPID rotates while privacy scan is pending", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-12-20T00:00:00.000Z"));
  let releaseScan!: () => void;
  let markAllScansPending!: () => void;
  let scanCalls = 0;
  const allScansPending = new Promise<void>((resolve) => {
    markAllScansPending = resolve;
  });
  const scanGate = new Promise<{ readonly kind: "clean" }>((resolve) => {
    releaseScan = () => { resolve({ kind: "clean" }); };
  });
  const h = createHarness({
    scanLines: () => {
      scanCalls += 1;
      if (scanCalls >= 2) markAllScansPending();
      return scanGate;
    },
  });
  h.subscribePhone("dev:phone1032r4");
  h.emit({ kind: "snapshot_reconciled", liveAgentIds: new Set(), connectedMachines: new Set(["m1"]), isInitial: true });

  const localErr = makeAgent("m1:t1", "m1", "error");
  h.setRuntime(localErr);
  h.emit({ kind: "updated", agentId: localErr.id, status: "error", turnSeq: 1 });
  await vi.advanceTimersByTimeAsync(100);

  // Restore real timers before waiting for real async fs.stat() to reach scanLines
  // and letting post-scan microtasks settle after releaseScan().
  vi.useRealTimers();
  await allScansPending;

  h.service.rotateVapid();
  releaseScan();
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  expect(h.fetchCalls).toHaveLength(0);
});
