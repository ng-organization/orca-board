import {
  CONTRACT_VERSION,
  DEFAULT_VAPID_SUBJECT,
  DeviceIdSchema,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
} from "@orca-board/contract";
import { ORPCError, call } from "@orpc/server";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createOrpcRouter } from "./orpc-router.ts";
import type { RequestContext } from "./orpc-shared.ts";

const DEVICE_ID = DeviceIdSchema.parse("dev:alerts988test1");
const VAPID_PUB = `BA${"vapid988".repeat(10)}orcaA`;
const P256DH = `BA${"orca988".repeat(12)}A`;
const AUTH = `${"auth988".repeat(3)}w`;
const NOW = "2026-12-20T12:00:00.000Z";

async function makeBaseOptions() {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({
    store,
    logger,
    credentialFileStore: null,
    ownerTokenOverride: null,
  });
  const ownerToken = authService.ensureOwnerToken();
  const herdrClient: HerdrClientPort = {
    start: () => Promise.resolve(),
    listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: () => Promise.resolve(fakeHcExecResult()),
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24 });
  const boardService = createBoardService({
    herdrClient,
    store,
    eventBus,
    logger,
    activityThrottleMs: 100,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
    projectResolver: {
      resolveProject: () =>
        Promise.resolve({
          kind: "local" as const,
          id: ProjectIdSchema.parse("local:m1:0123456789abcdef"),
          machineCode: LOCAL_MACHINE_CODE,
          name: "demo",
        }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
  });
  await boardService.start();
  const ctx: RequestContext = {
    authorizationHeader: `Bearer ${ownerToken}`,
    contractVersionHeader: CONTRACT_VERSION,
    lastEventIdHeader: undefined,
    signal: undefined,
  };
  return { store, authService, boardService, logger, ctx };
}

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return null;
  } catch (err: unknown) {
    return err;
  }
}

it("returns 503 BACKEND_UNAVAILABLE for all 6 alerts routes when alertsService is not injected", async () => {
  const { store, authService, boardService, logger, ctx } = await makeBaseOptions();
  try {
    const router = createOrpcRouter({ authService, boardService, logger });
    const invocations = [
      () => call(router.alerts.getPushConfig, undefined, { context: ctx }),
      () =>
        call(
          router.alerts.subscribePush,
          { endpoint: "https://web.push.apple.com/abc", keys: { p256dh: P256DH, auth: AUTH } },
          { context: ctx },
        ),
      () => call(router.alerts.unsubscribePush, undefined, { context: ctx }),
      () => call(router.alerts.sendTestPush, { deviceId: DEVICE_ID }, { context: ctx }),
      () => call(router.alerts.rotateVapid, undefined, { context: ctx }),
      () => call(router.alerts.reportPresence, { visible: true }, { context: ctx }),
    ];
    const results = await Promise.all(
      invocations.map(async (fn) => {
        const err = await captureError(fn);
        return err instanceof ORPCError
          ? { code: String(err.code), status: err.status }
          : err;
      }),
    );
    expect(results).toEqual(
      invocations.map(() => ({ code: "BACKEND_UNAVAILABLE", status: 503 })),
    );
  } finally {
    store.close();
  }
});

it("delegates alerts routes to injected alertsService", async () => {
  const { store, authService, boardService, logger, ctx } = await makeBaseOptions();
  try {
    const router = createOrpcRouter({
      authService,
      boardService,
      logger,
      alertsService: {
        getPushConfig: () => ({
          vapidPublicKey: VAPID_PUB,
          subject: DEFAULT_VAPID_SUBJECT,
          allowedEndpointHosts: ["web.push.apple.com"],
        }),
        subscribePush: (deviceId) => ({
          deviceId: deviceId ?? DEVICE_ID,
          subscribedAt: NOW,
          vapidPublicKey: VAPID_PUB,
        }),
        unsubscribePush: (deviceId) => ({
          deviceId: deviceId ?? DEVICE_ID,
          unsubscribed: true,
        }),
        sendTestPush: ({ deviceId }) => ({
          deviceId,
          status: "ok",
          httpStatus: 201,
          attemptedAt: NOW,
          reason: null,
        }),
        rotateVapid: () => ({
          vapidPublicKey: VAPID_PUB,
          rotatedAt: NOW,
          invalidatedSubscriptions: 2,
        }),
        reportPresence: () => ({
          serverTime: NOW,
          pushSuppressed: true,
          suppressUntil: NOW,
        }),
      },
    });
    expect(await call(router.alerts.getPushConfig, undefined, { context: ctx })).toMatchObject({
      vapidPublicKey: VAPID_PUB,
      subject: DEFAULT_VAPID_SUBJECT,
    });
    expect(await call(router.alerts.rotateVapid, undefined, { context: ctx })).toEqual({
      vapidPublicKey: VAPID_PUB,
      rotatedAt: NOW,
      invalidatedSubscriptions: 2,
    });
  } finally {
    store.close();
  }
});
