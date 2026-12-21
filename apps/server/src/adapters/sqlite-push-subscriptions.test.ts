// #988 验收测试（标准 3）：SQLite v18 迁移 create_push_subscriptions、推送订阅读写跨重开、推送回执、撤设备联动。
// 只经 createSqliteStore（StoragePort）、SQLITE_MIGRATIONS、SUPPORTED_SQLITE_SCHEMA_VERSION 测外面看得到的行为，
// 另用一条独立连接读库文件的表结构（PRAGMA）。
// StoragePort 的推送订阅方法在工人动手前还不存在，按名字在运行时取。小单没定死入参字段名，所以：
// - upsertPushSubscription 入参同时带 keys 嵌套与 p256dh/auth 平铺两种写法，时间同时给 nowIso / createdAt / updatedAt；
// - recordPushDeliveryReceipt 入参同时给 status / deliveryStatus、attemptedAt / at / nowIso、httpStatus、errorCode / reason；
// - 读回的订阅记录认 keys 嵌套或平铺；状态字段按 DevicePushStatus 的命名读（lastPushStatus、lastPushAt、lastSuccessAt、consecutiveFailures）。
// 「不再发送」认这几种做法之一：subscribed / active 为 false，或 endpoint、p256dh、auth 被清空。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DeviceIdSchema, DeviceNameSchema, type DeviceId } from "@orca-board/contract";
import { SUPPORTED_SQLITE_SCHEMA_VERSION } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { SQLITE_MIGRATIONS } from "./sqlite-migrations.ts";
import { createSqliteStore, type StoragePort } from "./sqlite-store.ts";

const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchDb(): { readonly dbFile: string; readonly backupsDir: string } {
  const dir = mkdtempSync(join(tmpdir(), "orca-push-subs-988-"));
  scratchDirs.push(dir);
  return { dbFile: join(dir, "orca-board.sqlite"), backupsDir: join(dir, "backups") };
}

const DEV_PHONE = DeviceIdSchema.parse("dev:push988phone");
const DEV_TABLET = DeviceIdSchema.parse("dev:push988tablet");
const DEV_LAPTOP = DeviceIdSchema.parse("dev:push988laptop");
const APPLE = "https://web.push.apple.com/QGuYw2m0vB7xVqS1Lm9a";
const APPLE_NEW = "https://web.push.apple.com/QGuYw2m0vB7xVqS1Lm9z";
const FCM = "https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bH";
const MOZILLA = "https://updates.push.services.mozilla.com/wpush/v2/gAAAAABk";
// 假值按真实形状拼：p256dh 与 VAPID 公钥是 65 字节（首字节 0x04）、auth 是 16 字节，base64url 无填充且末位规范。
const P256DH = `BA${"orca988".repeat(12)}A`;
const AUTH = `${"auth988".repeat(3)}w`;
const VAPID_PUBLIC_KEY = `BA${"vapid988".repeat(10)}orcaA`;

type LooseMethod = (this: StoragePort, ...args: unknown[]) => unknown;

function isLooseMethod(value: unknown): value is LooseMethod {
  return typeof value === "function";
}

function call(store: StoragePort, method: string, ...args: unknown[]): unknown {
  const fn: unknown = Reflect.get(store, method);
  if (!isLooseMethod(fn)) throw new Error(`StoragePort 没有方法 ${method}`);
  return fn.call(store, ...args);
}

function pair(store: StoragePort, deviceId: DeviceId, pairedAt: string): void {
  store.savePairedDevice({ deviceId, tokenHash: `hash_${deviceId}`, name: DeviceNameSchema.parse(`Device ${deviceId.slice(4)}`), pairedAt });
}

function subscribe(store: StoragePort, deviceId: DeviceId, endpoint: string, at: string): void {
  call(store, "upsertPushSubscription", {
    deviceId, endpoint, keys: { p256dh: P256DH, auth: AUTH }, p256dh: P256DH, auth: AUTH,
    vapidPublicKey: VAPID_PUBLIC_KEY, clientKind: "mobile", nowIso: at, createdAt: at, updatedAt: at,
  });
}

function receipt(store: StoragePort, deviceId: DeviceId, status: "ok" | "failed" | "expired", at: string, httpStatus: number): void {
  const errorCode = status === "ok" ? null : `http_${String(httpStatus)}`;
  call(store, "recordPushDeliveryReceipt", {
    deviceId, status, deliveryStatus: status, attemptedAt: at, at, nowIso: at, httpStatus, errorCode, reason: errorCode,
  });
}

const OptionalText = z.string().nullish();
const PushRecordSchema = z.object({
  deviceId: z.string(),
  endpoint: OptionalText,
  keys: z.object({ p256dh: OptionalText, auth: OptionalText }).nullish(),
  p256dh: OptionalText,
  auth: OptionalText,
  vapidPublicKey: OptionalText,
  subscribed: z.boolean().optional(),
  active: z.boolean().optional(),
  lastPushStatus: z.enum(["ok", "expired", "failed"]).nullish(),
  lastPushAt: OptionalText,
  lastSuccessAt: OptionalText,
  consecutiveFailures: z.number().int().nonnegative(),
});

interface PushView {
  readonly deviceId: string;
  readonly endpoint: string | null;
  readonly vapidPublicKey: string | null;
  readonly sendable: boolean;
  readonly lastPushStatus: string | null;
  readonly lastPushAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly consecutiveFailures: number;
}

function hasText(value: string | null): boolean {
  return value !== null && value.length > 0;
}

function toView(raw: unknown): PushView | null {
  if (raw === null || raw === undefined) return null;
  const r = PushRecordSchema.parse(raw);
  const endpoint = r.endpoint ?? null;
  const p256dh = r.keys?.p256dh ?? r.p256dh ?? null;
  const auth = r.keys?.auth ?? r.auth ?? null;
  const flagged = r.subscribed !== false && r.active !== false;
  return {
    deviceId: r.deviceId,
    endpoint,
    vapidPublicKey: r.vapidPublicKey ?? null,
    sendable: flagged && hasText(endpoint) && hasText(p256dh) && hasText(auth),
    lastPushStatus: r.lastPushStatus ?? null,
    lastPushAt: r.lastPushAt ?? null,
    lastSuccessAt: r.lastSuccessAt ?? null,
    consecutiveFailures: r.consecutiveFailures,
  };
}

function getView(store: StoragePort, deviceId: DeviceId): PushView | null {
  return toView(call(store, "getPushSubscription", deviceId));
}

function listViews(store: StoragePort): readonly PushView[] {
  return z.array(z.unknown()).parse(call(store, "listPushSubscriptions")).flatMap((raw) => toView(raw) ?? []);
}

/** 订阅过期后回执可能留在 get 或 list 里，两处都找。 */
function findView(store: StoragePort, deviceId: DeviceId): PushView | null {
  return getView(store, deviceId) ?? listViews(store).find((v) => v.deviceId === deviceId) ?? null;
}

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

function describeSchema(dbFile: string): Record<string, unknown> {
  const db = new DatabaseSync(dbFile);
  try {
    const columns = SchemaRows.columns.parse(db.prepare("PRAGMA table_info('push_subscriptions')").all());
    return {
      userVersion: SchemaRows.version.parse(db.prepare("PRAGMA user_version").get()).user_version,
      strict: SchemaRows.tables.parse(db.prepare("PRAGMA table_list('push_subscriptions')").all()).map((t) => t.strict === 1),
      missingColumns: EXPECTED_COLUMNS.filter((name) => !columns.some((c) => c.name === name)),
      primaryKey: columns.filter((c) => c.pk > 0).map((c) => c.name),
      foreignKeys: SchemaRows.foreignKeys.parse(db.prepare("PRAGMA foreign_key_list('push_subscriptions')").all()).map((f) => `${f.from}->${f.table}`),
    };
  } finally {
    db.close();
  }
}

const EXPECTED_SCHEMA = {
  userVersion: 18,
  strict: [true],
  missingColumns: [],
  primaryKey: ["device_id"],
  foreignKeys: ["device_id->devices"],
};

it("标准3：空库直接迁到 v18（create_push_subscriptions），SUPPORTED_SQLITE_SCHEMA_VERSION >= 18，表为 STRICT 且主键 device_id 关联 devices", () => {
  expect(SUPPORTED_SQLITE_SCHEMA_VERSION).toBeGreaterThanOrEqual(18);
  expect(SQLITE_MIGRATIONS.find((m) => m.version === 18)).toMatchObject({ version: 18, name: "create_push_subscriptions" });
  const { dbFile, backupsDir } = scratchDb();
  const store = createSqliteStore({ dbFile, backupsDir, migrations: SQLITE_MIGRATIONS.filter((m) => m.version <= 18) });
  expect(store.getMigrationResult()).toMatchObject({ fromVersion: 0, toVersion: 18 });
  store.close();
  expect(describeSchema(dbFile)).toEqual(EXPECTED_SCHEMA);
});

it("标准3：v17 旧库升级到 v18：只补跑 v18，已配对设备保留，新表能直接写读", () => {
  const { dbFile, backupsDir } = scratchDb();
  const v17 = createSqliteStore({ dbFile, backupsDir, migrations: SQLITE_MIGRATIONS.filter((m) => m.version <= 17) });
  expect(v17.getMigrationResult().toVersion).toBe(17);
  pair(v17, DEV_PHONE, "2026-12-20T09:00:00.000Z");
  v17.close();

  const store = createSqliteStore({ dbFile, backupsDir, migrations: SQLITE_MIGRATIONS.filter((m) => m.version <= 18) });
  expect(store.getMigrationResult()).toMatchObject({ fromVersion: 17, toVersion: 18, appliedVersions: [18] });
  expect(store.listActiveDevices().map((d) => d.deviceId)).toEqual([DEV_PHONE]);
  subscribe(store, DEV_PHONE, APPLE, "2026-12-20T09:01:00.000Z");
  expect(getView(store, DEV_PHONE)).toMatchObject({ deviceId: DEV_PHONE, endpoint: APPLE, sendable: true });
  store.close();
  expect(describeSchema(dbFile)).toEqual(EXPECTED_SCHEMA);
});

it("标准3：upsert / get / list 持久化并跨重开读取；同一设备再 upsert 覆盖旧订阅", () => {
  const { dbFile, backupsDir } = scratchDb();
  const first = createSqliteStore({ dbFile, backupsDir });
  pair(first, DEV_PHONE, "2026-12-20T09:00:00.000Z");
  pair(first, DEV_TABLET, "2026-12-20T09:00:01.000Z");
  pair(first, DEV_LAPTOP, "2026-12-20T09:00:02.000Z");
  expect(getView(first, DEV_PHONE)).toBeNull();
  subscribe(first, DEV_PHONE, APPLE, "2026-12-20T09:01:00.000Z");
  subscribe(first, DEV_TABLET, FCM, "2026-12-20T09:01:01.000Z");
  subscribe(first, DEV_LAPTOP, MOZILLA, "2026-12-20T09:01:02.000Z");
  first.close();

  const second = createSqliteStore({ dbFile, backupsDir });
  expect(getView(second, DEV_PHONE)).toMatchObject({ endpoint: APPLE, vapidPublicKey: VAPID_PUBLIC_KEY, sendable: true });
  expect(Object.fromEntries(listViews(second).map((v) => [v.deviceId, v.endpoint]))).toEqual({
    [DEV_PHONE]: APPLE, [DEV_TABLET]: FCM, [DEV_LAPTOP]: MOZILLA,
  });
  subscribe(second, DEV_PHONE, APPLE_NEW, "2026-12-20T09:02:00.000Z");
  second.close();

  const third = createSqliteStore({ dbFile, backupsDir });
  expect(getView(third, DEV_PHONE)?.endpoint).toBe(APPLE_NEW);
  expect(listViews(third)).toHaveLength(3);
  third.close();
});

it("标准3：deletePushSubscription 返回是否删到、clearAllPushSubscriptions 返回删掉条数，结果跨重开保持", () => {
  const { dbFile, backupsDir } = scratchDb();
  const first = createSqliteStore({ dbFile, backupsDir });
  for (const [deviceId, endpoint] of [[DEV_PHONE, APPLE], [DEV_TABLET, FCM], [DEV_LAPTOP, MOZILLA]] as const) {
    pair(first, deviceId, "2026-12-20T09:00:00.000Z");
    subscribe(first, deviceId, endpoint, "2026-12-20T09:01:00.000Z");
  }
  expect([call(first, "deletePushSubscription", DEV_PHONE), call(first, "deletePushSubscription", DEV_PHONE)]).toEqual([true, false]);
  expect(getView(first, DEV_PHONE)).toBeNull();
  first.close();

  const second = createSqliteStore({ dbFile, backupsDir });
  expect(getView(second, DEV_PHONE)).toBeNull();
  expect(new Set(listViews(second).map((v) => v.deviceId))).toEqual(new Set([DEV_LAPTOP, DEV_TABLET]));
  expect(call(second, "clearAllPushSubscriptions")).toBe(2);
  second.close();

  const third = createSqliteStore({ dbFile, backupsDir });
  expect([listViews(third), getView(third, DEV_TABLET), call(third, "clearAllPushSubscriptions")]).toEqual([[], null, 0]);
  third.close();
});

it("标准3：recordPushDeliveryReceipt 记 failed 递增 consecutiveFailures，记 ok 清零并更新 lastSuccessAt，跨重开保持", () => {
  const { dbFile, backupsDir } = scratchDb();
  const first = createSqliteStore({ dbFile, backupsDir });
  pair(first, DEV_PHONE, "2026-12-20T09:00:00.000Z");
  subscribe(first, DEV_PHONE, APPLE, "2026-12-20T09:01:00.000Z");
  receipt(first, DEV_PHONE, "failed", "2026-12-20T10:00:00.000Z", 500);
  expect(getView(first, DEV_PHONE)).toMatchObject({ lastPushStatus: "failed", lastPushAt: "2026-12-20T10:00:00.000Z", lastSuccessAt: null, consecutiveFailures: 1 });
  receipt(first, DEV_PHONE, "failed", "2026-12-20T10:05:00.000Z", 503);
  first.close();

  const second = createSqliteStore({ dbFile, backupsDir });
  expect(getView(second, DEV_PHONE)).toMatchObject({ lastPushStatus: "failed", lastPushAt: "2026-12-20T10:05:00.000Z", consecutiveFailures: 2 });
  receipt(second, DEV_PHONE, "ok", "2026-12-20T10:10:00.000Z", 201);
  second.close();

  const third = createSqliteStore({ dbFile, backupsDir });
  expect(getView(third, DEV_PHONE)).toMatchObject({
    lastPushStatus: "ok", lastPushAt: "2026-12-20T10:10:00.000Z", lastSuccessAt: "2026-12-20T10:10:00.000Z", consecutiveFailures: 0,
  });
  third.close();
});

it("标准3：recordPushDeliveryReceipt 记 expired 后不再发送，但保留 lastPushStatus 为 expired 与 lastPushAt；重新订阅后恢复可发", () => {
  const { dbFile, backupsDir } = scratchDb();
  const first = createSqliteStore({ dbFile, backupsDir });
  pair(first, DEV_PHONE, "2026-12-20T09:00:00.000Z");
  subscribe(first, DEV_PHONE, APPLE, "2026-12-20T09:01:00.000Z");
  receipt(first, DEV_PHONE, "ok", "2026-12-20T10:00:00.000Z", 201);
  receipt(first, DEV_PHONE, "expired", "2026-12-20T11:00:00.000Z", 410);
  expect(findView(first, DEV_PHONE)).toMatchObject({ lastPushStatus: "expired", lastPushAt: "2026-12-20T11:00:00.000Z", sendable: false });
  first.close();

  const second = createSqliteStore({ dbFile, backupsDir });
  expect(findView(second, DEV_PHONE)).toMatchObject({ lastPushStatus: "expired", lastPushAt: "2026-12-20T11:00:00.000Z", sendable: false });
  subscribe(second, DEV_PHONE, APPLE_NEW, "2026-12-20T12:00:00.000Z");
  expect(getView(second, DEV_PHONE)).toMatchObject({ endpoint: APPLE_NEW, sendable: true });
  second.close();
});

it("标准3：revokeDevice 删掉该设备的推送订阅（get 返回 null、list 不再有），别的设备订阅不动，库里也不留行", () => {
  const { dbFile, backupsDir } = scratchDb();
  const store = createSqliteStore({ dbFile, backupsDir });
  pair(store, DEV_PHONE, "2026-12-20T09:00:00.000Z");
  pair(store, DEV_TABLET, "2026-12-20T09:00:01.000Z");
  subscribe(store, DEV_PHONE, APPLE, "2026-12-20T09:01:00.000Z");
  subscribe(store, DEV_TABLET, FCM, "2026-12-20T09:01:01.000Z");

  expect(store.revokeDevice(DEV_PHONE, "2026-12-20T10:00:00.000Z")).toMatchObject({ deviceId: DEV_PHONE });
  expect(getView(store, DEV_PHONE)).toBeNull();
  expect(listViews(store).map((v) => v.deviceId)).toEqual([DEV_TABLET]);
  expect(getView(store, DEV_TABLET)).toMatchObject({ endpoint: FCM, sendable: true });
  store.close();

  const db = new DatabaseSync(dbFile);
  const rows = z.array(z.object({ device_id: z.string() })).parse(db.prepare("SELECT device_id FROM push_subscriptions").all());
  db.close();
  expect(rows.map((r) => r.device_id)).toEqual([DEV_TABLET]);
});

it("标准3：revokeDevice 撤设备与删订阅在同一事务：删订阅失败时设备也不被撤，两边始终一致", () => {
  const { dbFile, backupsDir } = scratchDb();
  const setup = createSqliteStore({ dbFile, backupsDir });
  pair(setup, DEV_PHONE, "2026-12-20T09:00:00.000Z");
  subscribe(setup, DEV_PHONE, APPLE, "2026-12-20T09:01:00.000Z");
  setup.close();
  const raw = new DatabaseSync(dbFile);
  raw.exec("CREATE TRIGGER block_push_delete_988 BEFORE DELETE ON push_subscriptions BEGIN SELECT RAISE(ABORT, 'blocked by test'); END;");
  raw.close();

  const store = createSqliteStore({ dbFile, backupsDir });
  let revokeError: string | null = null;
  try {
    store.revokeDevice(DEV_PHONE, "2026-12-20T10:00:00.000Z");
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
    revokeError = err.message;
  }
  const revoked = store.getDevice(DEV_PHONE)?.revokedAt !== null;
  const subscriptionGone = getView(store, DEV_PHONE) === null;
  store.close();
  expect({ consistent: revoked === subscriptionGone, revoked, subscriptionGone, revokeError }).toMatchObject({ consistent: true });
});
