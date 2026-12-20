import { DeviceIdSchema, DeviceNameSchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import { createSqliteStore, type StoragePort } from "./sqlite-store.ts";

const DEV_ID = DeviceIdSchema.parse("dev:pushreceipttest1");
const ENDPOINT_A = "https://web.push.apple.com/QGuYw2m0vB7xVqS1Lm9a";
const ENDPOINT_B = "https://web.push.apple.com/QGuYw2m0vB7xVqS1Lm9b";
const P256DH = `BA${"orca988".repeat(12)}A`;
const AUTH = `${"auth988".repeat(3)}w`;
const VAPID_PUB = `BA${"vapid988".repeat(10)}orcaA`;

function makeStoreWithDevice(): StoragePort {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  store.savePairedDevice({
    deviceId: DEV_ID,
    tokenHash: "hash_receipt_test_1",
    name: DeviceNameSchema.parse("Receipt Phone"),
    pairedAt: "2026-12-20T09:00:00.000Z",
  });
  return store;
}

function subscribe(store: StoragePort, endpoint: string, nowIso: string) {
  return store.upsertPushSubscription({
    deviceId: DEV_ID,
    endpoint,
    keys: { p256dh: P256DH, auth: AUTH },
    vapidPublicKey: VAPID_PUB,
    clientKind: "mobile",
    nowIso,
  });
}

it("clears stale failed status fields when re-subscribing", () => {
  const store = makeStoreWithDevice();
  try {
    subscribe(store, ENDPOINT_A, "2026-12-20T09:01:00.000Z");
    store.recordPushDeliveryReceipt({
      deviceId: DEV_ID, endpoint: ENDPOINT_A, status: "failed",
      attemptedAt: "2026-12-20T09:05:00.000Z", httpStatus: 503, errorCode: "http_503",
    });
    expect(store.getPushSubscription(DEV_ID)).toMatchObject({
      lastPushStatus: "failed", lastHttpStatus: 503, lastErrorCode: "http_503", consecutiveFailures: 1,
    });
    expect(subscribe(store, ENDPOINT_B, "2026-12-20T09:10:00.000Z")).toMatchObject({
      endpoint: ENDPOINT_B, subscribed: true, lastPushStatus: null,
      lastHttpStatus: null, lastErrorCode: null, consecutiveFailures: 0,
    });
  } finally {
    store.close();
  }
});

it("clears stale expired status fields when re-subscribing", () => {
  const store = makeStoreWithDevice();
  try {
    subscribe(store, ENDPOINT_B, "2026-12-20T09:10:00.000Z");
    store.recordPushDeliveryReceipt({
      deviceId: DEV_ID, endpoint: ENDPOINT_B, status: "expired",
      attemptedAt: "2026-12-20T09:15:00.000Z", httpStatus: 410, errorCode: "http_410",
    });
    expect(store.getPushSubscription(DEV_ID)).toMatchObject({
      subscribed: false, endpoint: null, lastPushStatus: "expired",
      lastHttpStatus: 410, lastErrorCode: "http_410", consecutiveFailures: 1,
    });
    expect(subscribe(store, ENDPOINT_A, "2026-12-20T09:20:00.000Z")).toMatchObject({
      endpoint: ENDPOINT_A, subscribed: true, lastPushStatus: null,
      lastHttpStatus: null, lastErrorCode: null, consecutiveFailures: 0,
    });
  } finally {
    store.close();
  }
});

it("ignores late expired/failed/ok receipts for old endpoint A after re-subscribing to B", () => {
  const store = makeStoreWithDevice();
  try {
    subscribe(store, ENDPOINT_A, "2026-12-20T10:00:00.000Z");
    const subB = subscribe(store, ENDPOINT_B, "2026-12-20T10:01:00.000Z");
    const lateResults = [
      store.recordPushDeliveryReceipt({
        deviceId: DEV_ID, endpoint: ENDPOINT_A, status: "expired",
        attemptedAt: "2026-12-20T10:02:00.000Z", httpStatus: 410, errorCode: "http_410",
      }),
      store.recordPushDeliveryReceipt({
        deviceId: DEV_ID, endpoint: ENDPOINT_A, status: "failed",
        attemptedAt: "2026-12-20T10:03:00.000Z", httpStatus: 500, errorCode: "http_500",
      }),
      store.recordPushDeliveryReceipt({
        deviceId: DEV_ID, endpoint: ENDPOINT_A, status: "ok",
        attemptedAt: "2026-12-20T10:04:00.000Z", httpStatus: 201,
      }),
    ];
    expect(lateResults).toEqual([null, null, null]);
    expect(store.getPushSubscription(DEV_ID)).toEqual(subB);
  } finally {
    store.close();
  }
});

it("updates matching endpoint B and keeps legacy device_id-only receipt behavior", () => {
  const store = makeStoreWithDevice();
  try {
    subscribe(store, ENDPOINT_B, "2026-12-20T10:01:00.000Z");
    expect(
      store.recordPushDeliveryReceipt({
        deviceId: DEV_ID, endpoint: ENDPOINT_B, status: "ok",
        attemptedAt: "2026-12-20T10:05:00.000Z", httpStatus: 201,
      }),
    ).toMatchObject({
      endpoint: ENDPOINT_B, subscribed: true, lastPushStatus: "ok",
      lastSuccessAt: "2026-12-20T10:05:00.000Z", lastHttpStatus: 201,
      lastErrorCode: null, consecutiveFailures: 0,
    });
    expect(
      store.recordPushDeliveryReceipt({
        deviceId: DEV_ID, status: "failed",
        attemptedAt: "2026-12-20T10:06:00.000Z", httpStatus: 502, errorCode: "http_502",
      }),
    ).toMatchObject({
      endpoint: ENDPOINT_B, lastPushStatus: "failed",
      lastHttpStatus: 502, lastErrorCode: "http_502", consecutiveFailures: 1,
    });
  } finally {
    store.close();
  }
});
