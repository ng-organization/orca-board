import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DeviceIdSchema, DeviceNameSchema } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { createSqliteStore } from "./sqlite-store.ts";

const createdDirs: string[] = [];

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const DEV_A = DeviceIdSchema.parse("dev:0194b8c2a1f04e7a");
const DEV_B = DeviceIdSchema.parse("dev:0194b8c2a1f04e7b");
const DEV_MISSING = DeviceIdSchema.parse("dev:000000000000000000000000");

it("lists only active devices ordered by pairedAt then deviceId and updates lastUsedAt monotonically", () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  store.savePairedDevice({
    deviceId: DEV_B,
    tokenHash: "hash_dev_b",
    name: DeviceNameSchema.parse("Second Tablet"),
    pairedAt: "2026-12-15T10:05:00.000Z",
  });
  store.savePairedDevice({
    deviceId: DEV_A,
    tokenHash: "hash_dev_a",
    name: DeviceNameSchema.parse("First Phone"),
    pairedAt: "2026-12-15T10:00:00.000Z",
  });

  expect(store.listActiveDevices().map((d) => d.deviceId)).toEqual([DEV_A, DEV_B]);

  expect(store.updateDeviceLastUsedAt(DEV_A, "2026-12-15T10:02:00.000Z")).toBe(true);
  expect(store.getDevice(DEV_A)?.lastUsedAt).toBe("2026-12-15T10:02:00.000Z");
  expect(store.getDevice(DEV_B)?.lastUsedAt).toBe("2026-12-15T10:05:00.000Z");

  // Same, rolled-back, or invalid (NaN) timestamps are rejected so lastUsedAt never regresses or corrupts.
  expect(store.updateDeviceLastUsedAt(DEV_A, "2026-12-15T10:02:00.000Z")).toBe(false);
  expect(store.updateDeviceLastUsedAt(DEV_A, "2026-12-15T09:59:00.000Z")).toBe(false);
  expect(store.updateDeviceLastUsedAt(DEV_A, "not-a-valid-timestamp")).toBe(false);
  expect(store.updateDeviceLastUsedAt(DEV_A, "")).toBe(false);
  expect(store.getDevice(DEV_A)?.lastUsedAt).toBe("2026-12-15T10:02:00.000Z");
  expect(store.updateDeviceLastUsedAt(DEV_MISSING, "2026-12-15T10:10:00.000Z")).toBe(false);

  store.close();
});

it("revokes device and linked credential atomically, returns null when missing or already revoked, and preserves other credentials", () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-sqlite-revoke-"));
  createdDirs.push(dir);
  const dbFile = join(dir, "orca-board.sqlite");
  const store = createSqliteStore({ dbFile, backupsDir: join(dir, "backups") });

  store.saveCredential({
    tokenHash: "hash_owner_cli",
    identity: { kind: "owner" },
    origin: "owner_cli_file",
    createdAt: "2026-12-15T10:00:00.000Z",
    expiresAt: null,
  });
  store.savePairedDevice({
    deviceId: DEV_A,
    tokenHash: "hash_dev_a",
    name: DeviceNameSchema.parse("Revoked Phone"),
    pairedAt: "2026-12-15T10:00:00.000Z",
  });
  store.savePairedDevice({
    deviceId: DEV_B,
    tokenHash: "hash_dev_b",
    name: DeviceNameSchema.parse("Kept Laptop"),
    pairedAt: "2026-12-15T10:01:00.000Z",
  });

  expect(store.revokeDevice(DEV_MISSING, "2026-12-15T10:10:00.000Z")).toBeNull();

  const revoked = store.revokeDevice(DEV_A, "2026-12-15T10:10:00.000Z");
  expect(revoked).toMatchObject({ deviceId: DEV_A, revokedAt: "2026-12-15T10:10:00.000Z" });
  expect(store.revokeDevice(DEV_A, "2026-12-15T10:11:00.000Z")).toBeNull();
  expect(store.updateDeviceLastUsedAt(DEV_A, "2026-12-15T10:12:00.000Z")).toBe(false);

  expect(store.listActiveDevices().map((d) => d.deviceId)).toEqual([DEV_B]);
  expect(store.findValidCredentialWithMeta("hash_dev_a", "2026-12-15T10:12:00.000Z")).toBeNull();
  expect(store.findValidCredential("hash_dev_a", "2026-12-15T10:12:00.000Z")).toBeNull();
  expect(store.findValidCredentialWithMeta("hash_dev_b", "2026-12-15T10:12:00.000Z")?.deviceId).toBe(DEV_B);
  expect(store.findValidCredentialWithMeta("hash_owner_cli", "2026-12-15T10:12:00.000Z")?.deviceId).toBeNull();
  store.close();

  const rawDb = new DatabaseSync(dbFile);
  expect(rawDb.prepare("SELECT revoked_at FROM credentials WHERE token_hash = ?").get("hash_dev_a")).toEqual({
    revoked_at: "2026-12-15T10:10:00.000Z",
  });
  rawDb.close();
});
