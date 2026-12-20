import type { DatabaseSync } from "node:sqlite";
import {
  DeviceIdSchema,
  PushClientKindSchema,
  PushDeliveryStatusSchema,
  type DeviceId,
  type PushClientKind,
  type PushDeliveryStatus,
  type PushSubscriptionKeys,
} from "@orca-board/contract";
import { z } from "zod";

export interface UpsertPushSubscriptionInput {
  readonly deviceId: DeviceId;
  readonly endpoint: string;
  readonly keys: PushSubscriptionKeys;
  readonly vapidPublicKey: string;
  readonly clientKind?: PushClientKind | null;
  readonly nowIso: string;
}

export interface RecordPushDeliveryReceiptInput {
  readonly deviceId: DeviceId;
  readonly endpoint?: string;
  readonly status: PushDeliveryStatus;
  readonly attemptedAt: string;
  readonly httpStatus?: number | null;
  readonly errorCode?: string | null;
}

export interface StoredPushSubscription {
  readonly deviceId: DeviceId;
  readonly endpoint: string | null;
  readonly keys: PushSubscriptionKeys | null;
  readonly vapidPublicKey: string | null;
  readonly clientKind: PushClientKind | null;
  readonly subscribed: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastPushStatus: PushDeliveryStatus | null;
  readonly lastPushAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly consecutiveFailures: number;
  readonly lastHttpStatus: number | null;
  readonly lastErrorCode: string | null;
}

const PushSubscriptionRowSchema = z.object({
  device_id: DeviceIdSchema,
  endpoint: z.string().nullable(),
  p256dh: z.string().nullable(),
  auth: z.string().nullable(),
  vapid_public_key: z.string().nullable(),
  client_kind: PushClientKindSchema.nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  last_push_status: PushDeliveryStatusSchema.nullable(),
  last_push_at: z.string().nullable(),
  last_success_at: z.string().nullable(),
  consecutive_failures: z.number().int().nonnegative(),
  last_http_status: z.number().int().nullable(),
  last_error_code: z.string().nullable(),
});

const SELECT_PUSH_SUBSCRIPTION_COLUMNS = `
  device_id, endpoint, p256dh, auth, vapid_public_key, client_kind,
  created_at, updated_at, last_push_status, last_push_at, last_success_at,
  consecutive_failures, last_http_status, last_error_code
`;

function mapPushSubscriptionRow(raw: unknown): StoredPushSubscription {
  const row = PushSubscriptionRowSchema.parse(raw);
  const hasCredentials =
    row.endpoint !== null &&
    row.endpoint.length > 0 &&
    row.p256dh !== null &&
    row.p256dh.length > 0 &&
    row.auth !== null &&
    row.auth.length > 0;
  return {
    deviceId: row.device_id,
    endpoint: row.endpoint,
    keys:
      row.p256dh !== null && row.auth !== null
        ? { p256dh: row.p256dh, auth: row.auth }
        : null,
    vapidPublicKey: row.vapid_public_key,
    clientKind: row.client_kind,
    subscribed: hasCredentials,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastPushStatus: row.last_push_status,
    lastPushAt: row.last_push_at,
    lastSuccessAt: row.last_success_at,
    consecutiveFailures: row.consecutive_failures,
    lastHttpStatus: row.last_http_status,
    lastErrorCode: row.last_error_code,
  };
}

const RECEIPT_SQL_BY_STATUS: Readonly<Record<PushDeliveryStatus, string>> = {
  ok: `
    UPDATE push_subscriptions SET
      last_push_status = 'ok',
      last_push_at = ?,
      last_success_at = ?,
      consecutive_failures = 0,
      last_http_status = ?,
      last_error_code = NULL,
      updated_at = ?
    WHERE device_id = ?`,
  expired: `
    UPDATE push_subscriptions SET
      endpoint = NULL,
      p256dh = NULL,
      auth = NULL,
      vapid_public_key = NULL,
      last_push_status = 'expired',
      last_push_at = ?,
      consecutive_failures = consecutive_failures + 1,
      last_http_status = ?,
      last_error_code = ?,
      updated_at = ?
    WHERE device_id = ?`,
  failed: `
    UPDATE push_subscriptions SET
      last_push_status = 'failed',
      last_push_at = ?,
      consecutive_failures = consecutive_failures + 1,
      last_http_status = ?,
      last_error_code = ?,
      updated_at = ?
    WHERE device_id = ?`,
};

function runReceiptUpdate(
  db: DatabaseSync,
  input: RecordPushDeliveryReceiptInput,
): number {
  const httpStatus = input.httpStatus ?? null;
  const errorCode = input.errorCode ?? null;
  const endpointClause = input.endpoint !== undefined ? " AND endpoint = ?" : "";
  const whereParams =
    input.endpoint !== undefined ? [input.deviceId, input.endpoint] : [input.deviceId];
  const values =
    input.status === "ok"
      ? [input.attemptedAt, input.attemptedAt, httpStatus, input.attemptedAt]
      : [input.attemptedAt, httpStatus, errorCode, input.attemptedAt];
  const res = db
    .prepare(`${RECEIPT_SQL_BY_STATUS[input.status]}${endpointClause}`)
    .run(...values, ...whereParams);
  return Number(res.changes);
}

export class SqlitePushSubscriptionRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  get(deviceId: DeviceId): StoredPushSubscription | null {
    const row = this.db
      .prepare(
        `SELECT ${SELECT_PUSH_SUBSCRIPTION_COLUMNS} FROM push_subscriptions WHERE device_id = ?`,
      )
      .get(deviceId);
    return row === undefined ? null : mapPushSubscriptionRow(row);
  }

  list(): readonly StoredPushSubscription[] {
    return this.db
      .prepare(
        `SELECT ${SELECT_PUSH_SUBSCRIPTION_COLUMNS} FROM push_subscriptions ORDER BY created_at ASC, device_id ASC`,
      )
      .all()
      .map((row) => mapPushSubscriptionRow(row));
  }

  upsert(input: UpsertPushSubscriptionInput): StoredPushSubscription {
    this.db
      .prepare(`
        INSERT INTO push_subscriptions (
          device_id, endpoint, p256dh, auth, vapid_public_key, client_kind,
          created_at, updated_at, consecutive_failures
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(device_id) DO UPDATE SET
          endpoint = excluded.endpoint,
          p256dh = excluded.p256dh,
          auth = excluded.auth,
          vapid_public_key = excluded.vapid_public_key,
          client_kind = excluded.client_kind,
          last_push_status = NULL,
          last_http_status = NULL,
          last_error_code = NULL,
          consecutive_failures = 0,
          updated_at = excluded.updated_at
      `)
      .run(
        input.deviceId,
        input.endpoint,
        input.keys.p256dh,
        input.keys.auth,
        input.vapidPublicKey,
        input.clientKind ?? null,
        input.nowIso,
        input.nowIso,
      );
    const saved = this.get(input.deviceId);
    if (saved === null) {
      throw new Error(`Push subscription missing after upsert for ${input.deviceId}`);
    }
    return saved;
  }

  delete(deviceId: DeviceId): boolean {
    const res = this.db
      .prepare("DELETE FROM push_subscriptions WHERE device_id = ?")
      .run(deviceId);
    return Number(res.changes) > 0;
  }

  clearAll(): number {
    const res = this.db.prepare("DELETE FROM push_subscriptions").run();
    return Number(res.changes);
  }

  recordDeliveryReceipt(
    input: RecordPushDeliveryReceiptInput,
  ): StoredPushSubscription | null {
    if (this.get(input.deviceId) === null) {
      return null;
    }
    if (runReceiptUpdate(this.db, input) === 0) {
      return null;
    }
    return this.get(input.deviceId);
  }
}
