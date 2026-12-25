// 推送订阅的建表迁移、读写和撤设备联动；推送回执在 sqlite-push-subscriptions.receipts.test.ts。
import { DatabaseSync } from "node:sqlite";
import { DeviceIdSchema } from "@orca-board/contract";
import { readLatestSqliteSchemaVersion } from "@orca-board/host-runtime";
import { expect, it } from "vitest";
import { z } from "zod";
import { PUSH_ENDPOINTS, createBrowserKeys, createPushDatabase, createVapidKeys, pairPushDevice, subscribePush } from "../testing/web-push-test-fixture.ts";
import { SQLITE_MIGRATIONS } from "./sqlite-migrations.ts";
import type { UpsertPushSubscriptionInput } from "./sqlite-push-subscriptions.ts";
import type { StoragePort } from "./sqlite-store.ts";

const PHONE = DeviceIdSchema.parse("dev:pushphone01");
const TABLET = DeviceIdSchema.parse("dev:pushtablet01");
const LAPTOP = DeviceIdSchema.parse("dev:pushlaptop01");
const { apple: APPLE, appleRenewed: APPLE_RENEWED, fcm: FCM, mozilla: MOZILLA } = PUSH_ENDPOINTS;

function pairThreeDevices(store: StoragePort): void {
  for (const deviceId of [PHONE, TABLET, LAPTOP]) pairPushDevice(store, deviceId);
}

function subscribeThreeDevices(store: StoragePort, phone: Partial<UpsertPushSubscriptionInput> = {}): void {
  subscribePush(store, { deviceId: PHONE, endpoint: APPLE, ...phone });
  subscribePush(store, { deviceId: TABLET, endpoint: FCM });
  subscribePush(store, { deviceId: LAPTOP, endpoint: MOZILLA });
}

const endpointsByDevice = (store: StoragePort): unknown => Object.fromEntries(store.listPushSubscriptions().map((s) => [s.deviceId, s.endpoint]));

const EXPECTED_COLUMNS = [
  "device_id", "endpoint", "p256dh", "auth", "vapid_public_key", "client_kind", "created_at", "updated_at",
  "last_push_status", "last_push_at", "last_success_at", "consecutive_failures", "last_http_status", "last_error_code",
];

const SchemaRows = {
  version: z.object({ user_version: z.number() }),
  tables: z.array(z.object({ strict: z.number() })),
  columns: z.array(z.object({ name: z.string(), pk: z.number() })),
  foreignKeys: z.array(z.object({ table: z.string(), from: z.string() })),
};

/** 用一条独立连接读库文件，不经被测的存储。 */
function withRawDb<T>(dbFile: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbFile);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function describeSchema(db: DatabaseSync): Record<string, unknown> {
  const columns = SchemaRows.columns.parse(db.prepare("PRAGMA table_info('push_subscriptions')").all());
  return {
    userVersion: SchemaRows.version.parse(db.prepare("PRAGMA user_version").get()).user_version,
    strict: SchemaRows.tables.parse(db.prepare("PRAGMA table_list('push_subscriptions')").all()).map((t) => t.strict === 1),
    missingColumns: EXPECTED_COLUMNS.filter((name) => !columns.some((c) => c.name === name)),
    primaryKey: columns.filter((c) => c.pk > 0).map((c) => c.name),
    foreignKeys: SchemaRows.foreignKeys.parse(db.prepare("PRAGMA foreign_key_list('push_subscriptions')").all()).map((f) => `${f.from}->${f.table}`),
  };
}

const LATEST_VERSION = SQLITE_MIGRATIONS.at(-1)?.version;
const EXPECTED_SCHEMA = {
  userVersion: LATEST_VERSION,
  strict: [true],
  missingColumns: [],
  primaryKey: ["device_id"],
  foreignKeys: ["device_id->devices"],
};

it("空库迁到最新，v18 建订阅表（create_push_subscriptions）：表 STRICT、列齐全、主键 device_id 关联 devices", () => {
  expect(readLatestSqliteSchemaVersion()).toBe(LATEST_VERSION);
  expect(SQLITE_MIGRATIONS.find((m) => m.version === 18)).toMatchObject({ version: 18, name: "create_push_subscriptions" });
  const db = createPushDatabase();
  expect(db.open().getMigrationResult()).toMatchObject({ fromVersion: 0, toVersion: LATEST_VERSION });
  db.close();
  expect(withRawDb(db.dbFile, describeSchema)).toEqual(EXPECTED_SCHEMA);
});

it("v17 旧库只补跑 v18 起的迁移：已配对设备保留，新表能写读", () => {
  const db = createPushDatabase();
  const v17 = db.open({ migrations: SQLITE_MIGRATIONS.filter((m) => m.version <= 17) });
  expect(v17.getMigrationResult().toVersion).toBe(17);
  pairPushDevice(v17, PHONE);

  const store = db.open();
  expect(store.getMigrationResult()).toMatchObject({ fromVersion: 17, toVersion: LATEST_VERSION, appliedVersions: SQLITE_MIGRATIONS.map((m) => m.version).filter((version) => version > 17) });
  expect(store.listActiveDevices().map((d) => d.deviceId)).toEqual([PHONE]);
  const keys = createBrowserKeys();
  subscribePush(store, { deviceId: PHONE, endpoint: APPLE, keys });
  expect(store.getPushSubscription(PHONE)).toMatchObject({ deviceId: PHONE, endpoint: APPLE, keys, subscribed: true });
  db.close();
  expect(withRawDb(db.dbFile, describeSchema)).toEqual(EXPECTED_SCHEMA);
});

it("订阅跨重开能读（含 clientKind 读写与覆盖）；同一设备再订阅是覆盖，不多出一行", () => {
  const db = createPushDatabase();
  const first = db.open();
  pairThreeDevices(first);
  expect(first.getPushSubscription(PHONE)).toBeNull();
  const keys = createBrowserKeys();
  const vapidPublicKey = createVapidKeys().publicKey;
  expect(subscribePush(first, { deviceId: PHONE, endpoint: APPLE, keys, vapidPublicKey, clientKind: "mobile" }).clientKind).toBe("mobile");
  expect(subscribePush(first, { deviceId: TABLET, endpoint: FCM, clientKind: null }).clientKind).toBeNull();
  expect(subscribePush(first, { deviceId: LAPTOP, endpoint: MOZILLA, clientKind: "desktop" }).clientKind).toBe("desktop");

  const second = db.open();
  expect(second.getPushSubscription(PHONE)).toMatchObject({ endpoint: APPLE, keys, vapidPublicKey, clientKind: "mobile", subscribed: true });
  expect(second.getPushSubscription(TABLET)?.clientKind).toBeNull();
  expect(second.getPushSubscription(LAPTOP)?.clientKind).toBe("desktop");
  expect(Object.fromEntries(second.listPushSubscriptions().map((s) => [s.deviceId, s.clientKind]))).toEqual({
    [PHONE]: "mobile", [TABLET]: null, [LAPTOP]: "desktop",
  });
  expect(endpointsByDevice(second)).toEqual({ [PHONE]: APPLE, [TABLET]: FCM, [LAPTOP]: MOZILLA });
  const renewed = { endpoint: APPLE_RENEWED, keys: createBrowserKeys(), vapidPublicKey: createVapidKeys().publicKey, clientKind: "desktop" as const };
  expect(subscribePush(second, { deviceId: PHONE, ...renewed }).clientKind).toBe("desktop");

  const third = db.open();
  expect(third.getPushSubscription(PHONE)).toMatchObject({ ...renewed, subscribed: true });
  expect(third.listPushSubscriptions()).toHaveLength(3);
  expect(Object.fromEntries(third.listPushSubscriptions().map((s) => [s.deviceId, s.clientKind]))).toEqual({
    [PHONE]: "desktop", [TABLET]: null, [LAPTOP]: "desktop",
  });
  expect(endpointsByDevice(third)).toEqual({ [PHONE]: APPLE_RENEWED, [TABLET]: FCM, [LAPTOP]: MOZILLA });
});

it("删一条返回是否删到，全清返回删掉的条数，结果跨重开保持", () => {
  const db = createPushDatabase();
  const first = db.open();
  pairThreeDevices(first);
  subscribeThreeDevices(first);
  expect([first.deletePushSubscription(PHONE), first.deletePushSubscription(PHONE)]).toEqual([true, false]);
  expect(first.getPushSubscription(PHONE)).toBeNull();

  const second = db.open();
  expect(second.getPushSubscription(PHONE)).toBeNull();
  expect(endpointsByDevice(second)).toEqual({ [TABLET]: FCM, [LAPTOP]: MOZILLA });
  expect(second.clearAllPushSubscriptions()).toBe(2);

  const third = db.open();
  expect([third.listPushSubscriptions(), third.getPushSubscription(TABLET), third.clearAllPushSubscriptions()]).toEqual([[], null, 0]);
});

it("撤设备时删掉它的订阅，库里不留行，别的设备不动", () => {
  const db = createPushDatabase();
  const store = db.open();
  pairThreeDevices(store);
  subscribeThreeDevices(store);
  const tabletBefore = store.getPushSubscription(TABLET);
  expect(store.revokeDevice(PHONE, "2026-12-20T10:00:00.000Z")).toMatchObject({ deviceId: PHONE });
  expect(store.getPushSubscription(PHONE)).toBeNull();
  expect(endpointsByDevice(store)).toEqual({ [TABLET]: FCM, [LAPTOP]: MOZILLA });
  expect(tabletBefore).toMatchObject({ endpoint: FCM, subscribed: true });
  expect(store.getPushSubscription(TABLET)).toEqual(tabletBefore);
  db.close();
  const rows = withRawDb(db.dbFile, (raw) => raw.prepare("SELECT device_id FROM push_subscriptions ORDER BY device_id").all());
  expect(rows.map((row) => row["device_id"])).toEqual([LAPTOP, TABLET]);
});

it("撤设备与删订阅在同一事务：删订阅失败时设备也不被撤", () => {
  const db = createPushDatabase();
  const setup = db.open();
  pairPushDevice(setup, PHONE);
  subscribePush(setup, { deviceId: PHONE, endpoint: APPLE });
  db.close();
  withRawDb(db.dbFile, (raw) => {
    raw.exec("CREATE TRIGGER block_push_delete BEFORE DELETE ON push_subscriptions BEGIN SELECT RAISE(ABORT, 'blocked by test'); END;");
  });

  const store = db.open();
  expect(() => store.revokeDevice(PHONE, "2026-12-20T10:00:00.000Z")).toThrow("blocked by test");
  expect(store.getDevice(PHONE)?.revokedAt).toBeNull();
  expect(store.getPushSubscription(PHONE)).toMatchObject({ endpoint: APPLE, subscribed: true });
});
