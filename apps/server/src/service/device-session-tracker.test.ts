import { DeviceIdSchema, DeviceNameSchema, sha256Hex, type DeviceId } from "@orca-board/contract";
import { expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import type { StoredDevice } from "../adapters/sqlite-types.ts";
import { createAuthService } from "./auth-service.ts";
import { DeviceSessionTracker } from "./device-session-tracker.ts";

const DEV_A = DeviceIdSchema.parse("dev:0194b8c2a1f04e7a");
const DEV_B = DeviceIdSchema.parse("dev:0194b8c2a1f04e7b");
const T0_ISO = "2026-12-15T12:00:00.000Z";
const T0_MS = Date.parse(T0_ISO);

function seedTwoDevices(): StoragePort {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  store.savePairedDevice({
    deviceId: DEV_A,
    tokenHash: "hash_a",
    name: DeviceNameSchema.parse("Phone A"),
    pairedAt: T0_ISO,
  });
  store.savePairedDevice({
    deviceId: DEV_B,
    tokenHash: "hash_b",
    name: DeviceNameSchema.parse("Laptop B"),
    pairedAt: T0_ISO,
  });
  return store;
}

function mustGetDevice(store: StoragePort, deviceId: DeviceId): StoredDevice {
  const found = store.getDevice(deviceId);
  if (found === null) {
    throw new Error(`Expected stored device ${deviceId}`);
  }
  return found;
}

it("throttles SQLite lastUsedAt writes within flush window while merging exact timestamps on read and flushing cleanly", () => {
  const store = seedTwoDevices();
  const tracker = new DeviceSessionTracker({ store, flushIntervalMs: 30_000 });

  // Activity within 30s throttle window stays in memory without hitting SQLite.
  const t10 = new Date(T0_MS + 10_000);
  tracker.recordDeviceActivity(DEV_A, T0_ISO, t10);
  expect(mustGetDevice(store, DEV_A).lastUsedAt).toBe(T0_ISO);
  expect(tracker.resolveMergedLastUsedAt(mustGetDevice(store, DEV_A))).toBe(t10.toISOString());

  // Clock rollback is ignored and never moves merged timestamp backwards.
  tracker.recordDeviceActivity(DEV_A, T0_ISO, new Date(T0_MS + 5_000));
  expect(tracker.resolveMergedLastUsedAt(mustGetDevice(store, DEV_A))).toBe(t10.toISOString());

  // Once >= 30s has elapsed since last persisted write, SQLite is updated directly.
  const t35 = new Date(T0_MS + 35_000);
  tracker.recordDeviceActivity(DEV_A, T0_ISO, t35);
  expect(mustGetDevice(store, DEV_A).lastUsedAt).toBe(t35.toISOString());
  expect(mustGetDevice(store, DEV_B).lastUsedAt).toBe(T0_ISO);

  // Dirty activity before shutdown is persisted by flushPendingUsage().
  const t45 = new Date(T0_MS + 45_000);
  tracker.recordDeviceActivity(DEV_A, t35.toISOString(), t45);
  expect(mustGetDevice(store, DEV_A).lastUsedAt).toBe(t35.toISOString());
  expect(tracker.flushPendingUsage()).toBe(1);
  expect(mustGetDevice(store, DEV_A).lastUsedAt).toBe(t45.toISOString());
  expect(tracker.flushPendingUsage()).toBe(0);
  store.close();
});

it("tracks stream leases per device, aborts only the revoked device streams, and drops dirty usage on revoke", () => {
  const store = seedTwoDevices();
  const tracker = new DeviceSessionTracker({ store, flushIntervalMs: 30_000 });

  tracker.recordDeviceActivity(DEV_A, T0_ISO, new Date(T0_MS + 12_000));

  const upstreamA1 = new AbortController();
  const leaseA1 = tracker.acquireStreamLease(DEV_A, upstreamA1.signal);
  const leaseA2 = tracker.acquireStreamLease(DEV_A);
  const upstreamB = new AbortController();
  const leaseB = tracker.acquireStreamLease(DEV_B, upstreamB.signal);
  const ownerLease = tracker.acquireStreamLease(null, upstreamB.signal);

  expect(tracker.getActiveStreamCount(DEV_A)).toBe(2);
  expect(tracker.getActiveStreamCount(DEV_B)).toBe(1);

  expect(tracker.revokeAndDisconnect(DEV_A)).toBe(2);
  expect(leaseA1.signal?.aborted).toBe(true);
  expect(leaseA2.signal?.aborted).toBe(true);
  expect(leaseB.signal?.aborted).toBe(false);
  expect(ownerLease.signal?.aborted).toBe(false);
  expect(tracker.getActiveStreamCount(DEV_A)).toBe(0);

  // Pending dirty usage for DEV_A was cleared and must not flush after revoke.
  expect(tracker.flushPendingUsage()).toBe(0);
  expect(mustGetDevice(store, DEV_A).lastUsedAt).toBe(T0_ISO);

  // Upstream client disconnect automatically releases DEV_B's stream lease.
  upstreamB.abort();
  expect(leaseB.signal?.aborted).toBe(true);
  expect(tracker.getActiveStreamCount()).toBe(0);

  // Acquiring a lease for an already-revoked device returns an aborted signal immediately.
  store.revokeDevice(DEV_A, new Date(T0_MS + 20_000).toISOString());
  const postRevokeLease = tracker.acquireStreamLease(DEV_A);
  expect(postRevokeLease.signal?.aborted).toBe(true);
  expect(tracker.getActiveStreamCount()).toBe(0);
  store.close();
});

it("isolates per-device SQLite errors during flush, logs warn, and continues flushing remaining dirty devices", () => {
  const baseStore = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const tokA = `orca_${"a".repeat(43)}`;
  const tokB = `orca_${"b".repeat(43)}`;
  baseStore.savePairedDevice({ deviceId: DEV_A, tokenHash: sha256Hex(tokA), name: DeviceNameSchema.parse("Phone A"), pairedAt: T0_ISO });
  baseStore.savePairedDevice({ deviceId: DEV_B, tokenHash: sha256Hex(tokB), name: DeviceNameSchema.parse("Laptop B"), pairedAt: T0_ISO });

  let failDevA = true;
  const faultyStore = new Proxy(baseStore, {
    get(target, prop): unknown {
      if (prop === "updateDeviceLastUsedAt") {
        return (deviceId: DeviceId, lastUsedAt: string): boolean => {
          if (failDevA && deviceId === DEV_A) throw new Error("SQLITE_BUSY: database is locked");
          return target.updateDeviceLastUsedAt(deviceId, lastUsedAt);
        };
      }
      const val: unknown = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  const warnings: Array<{ readonly event: string; readonly fields?: Readonly<Record<string, unknown>> }> = [];
  const logger = {
    ...createNoopLogger(),
    warn(event: string, fields?: Readonly<Record<string, unknown>>): void {
      warnings.push(fields !== undefined ? { event, fields } : { event });
    },
  };

  let nowMs = T0_MS + 10_000;
  const auth = createAuthService({
    store: faultyStore, logger, credentialFileStore: null, ownerTokenOverride: null,
    lastUsedFlushIntervalMs: 30_000, now: () => new Date(nowMs),
  });
  const t10Iso = new Date(nowMs).toISOString();
  expect(auth.authenticateBearerHeader(`Bearer ${tokA}`)).toEqual({ kind: "owner" });
  nowMs = T0_MS + 15_000;
  const t15Iso = new Date(nowMs).toISOString();
  expect(auth.authenticateBearerHeader(`Bearer ${tokB}`)).toEqual({ kind: "owner" });

  expect(auth.flushDeviceUsage()).toBe(1);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]?.event).toBe("device_last_used_flush_failed");
  expect(warnings[0]?.fields?.["deviceId"]).toBe(DEV_A);
  expect(mustGetDevice(baseStore, DEV_A).lastUsedAt).toBe(T0_ISO);
  expect(mustGetDevice(baseStore, DEV_B).lastUsedAt).toBe(t15Iso);

  failDevA = false;
  expect(auth.flushDeviceUsage()).toBe(1);
  expect(mustGetDevice(baseStore, DEV_A).lastUsedAt).toBe(t10Iso);
  baseStore.close();
});
