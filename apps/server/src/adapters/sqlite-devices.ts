import type { DatabaseSync } from "node:sqlite";
import type { DeviceId, Identity } from "@orca-board/contract";
import {
  DeviceRowSchema,
  type SavePairedDeviceInput,
  type StoredDevice,
} from "./sqlite-types.ts";

function mapDeviceRow(raw: unknown): StoredDevice {
  const parsed = DeviceRowSchema.parse(raw);
  return {
    deviceId: parsed.device_id,
    tokenHash: parsed.token_hash,
    name: parsed.name,
    pairedAt: parsed.paired_at,
    lastUsedAt: parsed.last_used_at,
    revokedAt: parsed.revoked_at,
  };
}

export class SqliteDeviceRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  savePairedDevice(params: SavePairedDeviceInput): void {
    const ownerIdentity: Identity = { kind: "owner" };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT INTO credentials (token_hash, identity_kind, identity_json, origin, bound_agent_id, is_worker_role, created_at, expires_at, revoked_at) VALUES (?, ?, ?, 'board_device', NULL, 0, ?, NULL, NULL)",
        )
        .run(
          params.tokenHash,
          ownerIdentity.kind,
          JSON.stringify(ownerIdentity),
          params.pairedAt,
        );
      this.db
        .prepare(
          "INSERT INTO devices (device_id, token_hash, name, paired_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)",
        )
        .run(
          params.deviceId,
          params.tokenHash,
          params.name,
          params.pairedAt,
          params.pairedAt,
        );
      this.db.exec("COMMIT");
    } catch (err: unknown) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getDevice(deviceId: DeviceId): StoredDevice | null {
    const row = this.db
      .prepare(
        "SELECT device_id, token_hash, name, paired_at, last_used_at, revoked_at FROM devices WHERE device_id = ?",
      )
      .get(deviceId);
    return row === undefined ? null : mapDeviceRow(row);
  }

  listActiveDevices(): readonly StoredDevice[] {
    return this.db
      .prepare(
        "SELECT device_id, token_hash, name, paired_at, last_used_at, revoked_at FROM devices WHERE revoked_at IS NULL ORDER BY paired_at ASC, device_id ASC",
      )
      .all()
      .map((raw) => mapDeviceRow(raw));
  }

  updateDeviceLastUsedAt(deviceId: DeviceId, lastUsedAt: string): boolean {
    const nextMs = Date.parse(lastUsedAt);
    if (!Number.isFinite(nextMs)) {
      return false;
    }
    const existing = this.getDevice(deviceId);
    if (existing === null || existing.revokedAt !== null) {
      return false;
    }
    const prevMs = Date.parse(existing.lastUsedAt);
    if (Number.isFinite(prevMs) && nextMs <= prevMs) {
      return false;
    }
    const res = this.db
      .prepare(
        "UPDATE devices SET last_used_at = ? WHERE device_id = ? AND revoked_at IS NULL",
      )
      .run(lastUsedAt, deviceId);
    return Number(res.changes) > 0;
  }

  revokeDevice(deviceId: DeviceId, revokedAt: string): StoredDevice | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getDevice(deviceId);
      if (existing === null || existing.revokedAt !== null) {
        this.db.exec("COMMIT");
        return null;
      }
      this.db
        .prepare(
          "UPDATE devices SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL",
        )
        .run(revokedAt, deviceId);
      this.db
        .prepare(
          "UPDATE credentials SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
        )
        .run(revokedAt, existing.tokenHash);
      this.db
        .prepare("DELETE FROM push_subscriptions WHERE device_id = ?")
        .run(deviceId);
      this.db.exec("COMMIT");
      return {
        ...existing,
        revokedAt,
      };
    } catch (err: unknown) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}
