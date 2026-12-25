// Shared harness for AlertsService unit tests: fake clock helpers, in-memory SQLite + board wiring,
// fake Web Push capture with RFC 8291 payload decryption, and condition-driven real I/O waiting.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DeviceIdSchema,
  type DeviceId,
  type PushDeliveryAlertEvent,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { expect, onTestFinished, vi } from "vitest";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import type { PushFetchFn, PushUrgency } from "../adapters/web-push-http.ts";
import {
  openPush,
  type FakeSubscription,
  type PushPayload,
} from "../testing/alerts-push-inbox-test-fixture.ts";
import {
  createBrowserKeyPair,
  createFakePushService,
  pairPushDevice,
  type FakePushService,
} from "../testing/web-push-test-fixture.ts";
import { createAbortableSleep } from "./alerts-service-helpers.ts";
import {
  createAlertsService,
  type AlertsService,
  type AlertsServiceOptions,
  type StartServerAlertsOptions,
} from "./alerts-service.ts";
import { createAuthService, type AuthService } from "./auth-service.ts";
import { createMemoryBoard, type MemoryBoard } from "./board-service-memory-test-fixture.ts";
import { createBoardEventBus } from "./event-bus.ts";

export const PHONE: DeviceId = DeviceIdSchema.parse("dev:test-phone");
export const PHONE_TWO: DeviceId = DeviceIdSchema.parse("dev:test-phone-two");
export const LAPTOP: DeviceId = DeviceIdSchema.parse("dev:test-laptop");
export const DAY_MS = 24 * 60 * 60 * 1000;
/** Default holdMs (up to 3s) + mergeWindowMs (3s) settles within 6s. */
export const SETTLED_MS = 6_000;
const REAL_IO_WAIT_TIMEOUT_MS = 1_500;

interface StartAlertsOptions {
  readonly env?: AlertsServiceOptions["env"];
  readonly scanLines?: NonNullable<StartServerAlertsOptions["privacy"]>["scanLines"];
  readonly pushFetch?: PushFetchFn;
}

interface RecordedLogEntry {
  readonly event: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

interface BoardAlerts {
  readonly alerted: readonly string[];
  readonly deliveryAlerts: readonly PushDeliveryAlertEvent[];
  readonly ended: Promise<void>;
}

export interface DeliveredPushEntry {
  readonly endpoint: string;
  readonly urgency: string | null;
  readonly httpStatus: number;
  readonly deliveredAtMs: number;
  readonly plaintext: string;
  readonly payload: PushPayload;
}

interface RawAcceptedPush {
  readonly url: string;
  readonly init: RequestInit;
  readonly atMs: number;
  readonly httpStatus: number;
  readonly deliveredAtMs: number;
}

export interface AlertsHarness {
  readonly dataDir: string;
  readonly service: AlertsService;
  readonly store: StoragePort;
  readonly authService: AuthService;
  readonly board: MemoryBoard;
  readonly push: FakePushService;
  readonly warnings: string[];
  readonly logs: RecordedLogEntry[];
  readonly alerted: readonly string[];
  readonly deliveryAlerts: readonly PushDeliveryAlertEvent[];
  readonly subscribe: (deviceId: DeviceId, clientKind?: "mobile" | "desktop", label?: string) => string;
  readonly decryptRequest: (url: string, init: RequestInit) => { readonly plaintext: string; readonly payload: PushPayload };
  readonly deliveredTo: (endpoint?: string) => readonly DeliveredPushEntry[];
}

export function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-alerts-service-"));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "private.toml"), "# empty\n", "utf8");
  return dir;
}

function collectBoardAlerts(events: AsyncIterable<Segment5BoardEvent>): BoardAlerts {
  const alerted: string[] = [];
  const deliveryAlerts: PushDeliveryAlertEvent[] = [];
  const read = async (): Promise<void> => {
    for await (const event of events) {
      if (event.kind === "alert_triggered") {
        alerted.push(`${event.severity}:${event.items.map((item) => item.agentId).sort().join(",")}`);
      }
      if (event.kind === "push_delivery_alert") {
        deliveryAlerts.push(event);
      }
    }
  };
  return { alerted, deliveryAlerts, ended: read() };
}

function createLoggerRecorder(): {
  readonly logger: ServerLogger;
  readonly warnings: string[];
  readonly logs: RecordedLogEntry[];
} {
  const warnings: string[] = [];
  const logs: RecordedLogEntry[] = [];
  const record = (event: string, fields: Readonly<Record<string, unknown>> = {}): void => {
    logs.push({ event, fields });
  };
  const logger: ServerLogger = {
    ...createNoopLogger(),
    operation: record,
    info: record,
    warn: (e: string, f: Readonly<Record<string, unknown>> = {}) => {
      warnings.push(e);
      record(e, f);
    },
  };
  return { logger, warnings, logs };
}

interface DeliveryTracker {
  readonly transportFetch: PushFetchFn;
  readonly registerSubscription: (endpoint: string, sub: FakeSubscription) => void;
  readonly decryptRequest: AlertsHarness["decryptRequest"];
  readonly deliveredTo: AlertsHarness["deliveredTo"];
}

function createDeliveryTracker(baseFetch: PushFetchFn): DeliveryTracker {
  const subscriptions = new Map<string, FakeSubscription>();
  const accepted: RawAcceptedPush[] = [];
  const decryptRequest: AlertsHarness["decryptRequest"] = (url, init) => {
    const sub = subscriptions.get(url);
    if (sub === undefined) {
      throw new Error(`No recorded browser keys for push endpoint: ${url}`);
    }
    const opened = openPush({ url, init, atMs: Date.now(), abortedAtMs: null }, sub);
    return { plaintext: opened.plaintext, payload: opened.payload };
  };
  return {
    transportFetch: async (url, init) => {
      const atMs = Date.now();
      const response = await baseFetch(url, init);
      if (response.status === 200 || response.status === 201) {
        accepted.push({ url, init, atMs, httpStatus: response.status, deliveredAtMs: Date.now() });
      }
      return response;
    },
    registerSubscription: (endpoint, sub) => {
      subscriptions.set(endpoint, sub);
    },
    decryptRequest,
    deliveredTo: (endpoint) =>
      accepted
        .filter((item) => endpoint === undefined || item.url === endpoint)
        .map((item) => {
          const { plaintext, payload } = decryptRequest(item.url, item.init);
          return {
            endpoint: item.url,
            urgency: new Headers(item.init.headers).get("urgency"),
            httpStatus: item.httpStatus,
            deliveredAtMs: item.deliveredAtMs,
            plaintext,
            payload,
          };
        }),
  };
}

export function startAlerts({ env, scanLines = () => Promise.resolve({ kind: "clean" }), pushFetch }: StartAlertsOptions = {}): AlertsHarness {
  const dataDir = makeDataDir();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const { logger, warnings, logs } = createLoggerRecorder();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 50, retentionMaxHours: 24 });
  const board = createMemoryBoard();
  const push = createFakePushService(201);
  const tracker = createDeliveryTracker(pushFetch ?? push.fetch);
  const service = createAlertsService({
    dataDir, ...(env !== undefined ? { env } : {}), store, authService, boardService: board.service, eventBus, logger,
    alerts: { pushFetch: tracker.transportFetch, privacy: { privateConfigPath: join(dataDir, "private.toml"), scanLines } },
  });
  const stream = collectBoardAlerts(eventBus.subscribe(undefined, { getSnapshotProjects: () => [], getLiveAgents: () => [] }));
  onTestFinished(async () => { service.close(); eventBus.closeAllSubscribers(); await stream.ended; store.close(); });
  const subscribe = (deviceId: DeviceId, clientKind: "mobile" | "desktop" = "mobile", label = "first"): string => {
    if (store.getDevice(deviceId) === null) pairPushDevice(store, deviceId);
    const endpoint = `https://web.push.apple.com/${deviceId.slice(4)}-${label}`;
    const keys = createBrowserKeyPair();
    tracker.registerSubscription(endpoint, { endpoint, keys });
    service.subscribePush(deviceId, { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, clientKind });
    return endpoint;
  };
  return {
    dataDir, service, store, authService, board, push, warnings, logs,
    alerted: stream.alerted, deliveryAlerts: stream.deliveryAlerts,
    subscribe, decryptRequest: tracker.decryptRequest, deliveredTo: tracker.deliveredTo,
  };
}

/**
 * Waits up to a bounded real wall-clock ceiling for an async I/O condition to hold
 * without advancing fake timers (interval: 0), then drains pending microtasks at 0ms.
 */
export async function waitForAlertCondition(assertion: () => void): Promise<void> {
  await vi.waitFor(assertion, { timeout: REAL_IO_WAIT_TIMEOUT_MS, interval: 0 });
  if (vi.isFakeTimers()) {
    await vi.advanceTimersByTimeAsync(0);
  }
}

export async function expectPushes(
  push: FakePushService,
  expected: readonly (readonly [string, Extract<PushUrgency, "normal" | "high">])[],
): Promise<void> {
  await waitForAlertCondition(() => {
    expect(push.requests.map(({ url, init }) => [url, new Headers(init.headers).get("urgency")])).toEqual(expected);
  });
}

/** Fake-clock wait helper backed by createAbortableSleep; auto-cancels on test teardown. */
export function createClockWait(): (ms: number) => Promise<void> {
  const controller = new AbortController();
  onTestFinished(() => {
    controller.abort();
  });
  return createAbortableSleep(controller.signal);
}
