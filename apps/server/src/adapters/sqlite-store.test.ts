import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AgentIdSchema,
  ConversationSessionIdSchema,
  DeviceIdSchema,
  DeviceNameSchema,
  MachineCodeSchema,
  RemoteRepoProjectIdSchema,
  TerminalIdSchema,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { SQLITE_MIGRATIONS } from "./sqlite-migrations.ts";
import { createSqliteStore } from "./sqlite-store.ts";

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

it("enables WAL + INCREMENTAL auto_vacuum and backs up via VACUUM INTO before migrating", () => {
  const dir = makeTempDir("orca-sqlite-");
  const dbFile = join(dir, "orca-board.sqlite");
  const backupsDir = join(dir, "backups");

  const v1Store = createSqliteStore({
    dbFile,
    backupsDir,
    migrations: SQLITE_MIGRATIONS.slice(0, 1),
    now: () => new Date("2026-12-06T10:00:00.000Z"),
  });
  expect(
    v1Store.ensureMachineCode({
      hcMachineId: "remote-uuid-1",
      hcSession: "default",
      hcName: "box-a",
      nowIso: "2026-12-06T10:00:00.000Z",
    }),
  ).toBe("m2");
  v1Store.close();

  const v2Store = createSqliteStore({
    dbFile,
    backupsDir,
    migrations: SQLITE_MIGRATIONS,
    now: () => new Date("2026-12-06T11:00:00.000Z"),
  });
  const res = v2Store.getMigrationResult();
  expect(res.fromVersion).toBe(1);
  expect(res.toVersion).toBe(SQLITE_MIGRATIONS.length);
  expect(res.backupPath).not.toBeNull();
  expect(existsSync(res.backupPath ?? "")).toBe(true);
  v2Store.close();

  const backupDb = new DatabaseSync(res.backupPath ?? "");
  expect(
    backupDb
      .prepare("SELECT machine_code FROM machines WHERE hc_machine_id = ?")
      .get("remote-uuid-1"),
  ).toEqual({ machine_code: "m2" });
  backupDb.close();

  const liveDb = new DatabaseSync(dbFile);
  expect(liveDb.prepare("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 2 });
  expect(liveDb.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  liveDb.close();
});

it("refuses to open a database with a newer user_version", () => {
  const dir = makeTempDir("orca-sqlite-future-");
  const dbFile = join(dir, "future.sqlite");
  const db = new DatabaseSync(dbFile);
  db.exec("PRAGMA user_version = 99;");
  db.close();
  expect(() => createSqliteStore({ dbFile, backupsDir: join(dir, "backups") })).toThrow(
    /newer than supported schema version/u,
  );
});

it("strips agent activity before persisting board_events and keeps machine codes stable", () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const c1 = store.ensureMachineCode({
    hcMachineId: "uuid-remote",
    hcSession: "",
    hcName: "laptop-old",
    nowIso: "2026-12-06T10:00:00.000Z",
  });
  const c2 = store.ensureMachineCode({
    hcMachineId: "uuid-remote",
    hcSession: "",
    hcName: "laptop-new",
    nowIso: "2026-12-06T10:01:00.000Z",
  });
  expect([c1, c2]).toEqual(["m2", "m2"]);

  const projectId = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
  const appended = store.appendBoardEvent({
    kind: "agent_upserted",
    serverTime: "2026-12-06T10:02:00.000Z",
    project: { kind: "remote_repo", id: projectId, machineCode: null, name: "demo" },
    agent: {
      id: AgentIdSchema.parse("m2:t1"),
      terminalId: TerminalIdSchema.parse("m2:t1"),
      machineCode: MachineCodeSchema.parse("m2"),
      machineLabel: "laptop-new",
      projectId,
      name: "worker",
      parentTerminalId: null,
      roleLabel: null,
      groupLabel: null,
      provider: "claude_code",
      status: "working",
      waitingKind: null,
      statusSince: "2026-12-06T10:02:00.000Z",
      activity: "Approve Bash: secret_command_never_persist",
      turnSeq: 1,
    },
  });
  expect(appended).toMatchObject({ kind: "agent_upserted", agent: { activity: null } });
  expect(JSON.stringify(store.listBoardEventsAfter(0))).not.toContain("secret_command_never_persist");
  store.close();
});

it("persists paired devices atomically with board_device credentials", () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const deviceId = DeviceIdSchema.parse("dev:0194b8c2a1f04e7b");
  store.savePairedDevice({
    deviceId,
    tokenHash: "dev_token_hash_1",
    name: DeviceNameSchema.parse("Work Phone"),
    pairedAt: "2026-12-06T10:00:00.000Z",
  });
  expect(store.getDevice(deviceId)).toEqual({
    deviceId,
    tokenHash: "dev_token_hash_1",
    name: "Work Phone",
    pairedAt: "2026-12-06T10:00:00.000Z",
    lastUsedAt: "2026-12-06T10:00:00.000Z",
    revokedAt: null,
  });
  expect(
    store.findValidCredentialWithMeta("dev_token_hash_1", "2026-12-06T10:01:00.000Z"),
  ).toMatchObject({
    identity: { kind: "owner" },
    origin: "board_device",
    deviceId,
  });
  store.close();
});

it("rolls back savePairedDevice on failure without leaving orphaned credentials or attaching to existing ones", () => {
  const dir = makeTempDir("orca-sqlite-device-tx-");
  const dbFile = join(dir, "orca-board.sqlite");
  const store = createSqliteStore({ dbFile, backupsDir: join(dir, "backups") });
  const existingDeviceId = DeviceIdSchema.parse("dev:0194b8c2a1f04e7b");

  store.savePairedDevice({
    deviceId: existingDeviceId,
    tokenHash: "dev_token_hash_primary",
    name: DeviceNameSchema.parse("Primary Phone"),
    pairedAt: "2026-12-06T10:00:00.000Z",
  });

  expect(() => {
    store.savePairedDevice({
      deviceId: existingDeviceId,
      tokenHash: "dev_token_hash_orphan_candidate",
      name: DeviceNameSchema.parse("Duplicate Id Phone"),
      pairedAt: "2026-12-06T10:01:00.000Z",
    });
  }).toThrow();
  expect(
    store.findValidCredentialWithMeta("dev_token_hash_orphan_candidate", "2026-12-06T10:02:00.000Z"),
  ).toBeNull();

  store.saveCredential({
    tokenHash: "existing_cli_owner_hash",
    identity: { kind: "owner" },
    origin: "owner_cli_file",
    createdAt: "2026-12-06T10:00:00.000Z",
    expiresAt: null,
  });
  const secondDeviceId = DeviceIdSchema.parse("dev:0194b8c2a1f04e7c");
  expect(() => {
    store.savePairedDevice({
      deviceId: secondDeviceId,
      tokenHash: "existing_cli_owner_hash",
      name: DeviceNameSchema.parse("Colliding Token Phone"),
      pairedAt: "2026-12-06T10:01:00.000Z",
    });
  }).toThrow();
  expect(store.getDevice(secondDeviceId)).toBeNull();
  store.close();

  const rawDb = new DatabaseSync(dbFile);
  expect(
    rawDb.prepare("SELECT token_hash FROM credentials WHERE token_hash = ?").get("dev_token_hash_orphan_candidate"),
  ).toBeUndefined();
  rawDb.close();
});

it("rejects paired device credentials in findValidCredentialWithMeta once devices.revoked_at is non-null", () => {
  const dir = makeTempDir("orca-sqlite-device-revoked-");
  const dbFile = join(dir, "orca-board.sqlite");
  const store1 = createSqliteStore({ dbFile, backupsDir: join(dir, "backups") });
  const deviceId = DeviceIdSchema.parse("dev:0194b8c2a1f04e7d");
  store1.savePairedDevice({
    deviceId,
    tokenHash: "revokable_dev_hash",
    name: DeviceNameSchema.parse("Revokable Tablet"),
    pairedAt: "2026-12-06T10:00:00.000Z",
  });
  expect(store1.findValidCredentialWithMeta("revokable_dev_hash", "2026-12-06T10:01:00.000Z")).not.toBeNull();
  store1.close();

  const rawDb = new DatabaseSync(dbFile);
  rawDb
    .prepare("UPDATE devices SET revoked_at = ? WHERE device_id = ?")
    .run("2026-12-06T10:05:00.000Z", deviceId);
  rawDb.close();

  const store2 = createSqliteStore({ dbFile, backupsDir: join(dir, "backups") });
  expect(store2.getDevice(deviceId)?.revokedAt).toBe("2026-12-06T10:05:00.000Z");
  expect(store2.findValidCredentialWithMeta("revokable_dev_hash", "2026-12-06T10:06:00.000Z")).toBeNull();
  expect(store2.findValidCredential("revokable_dev_hash", "2026-12-06T10:06:00.000Z")).toBeNull();
  store2.close();
});

it("persists conversation_sessions per agent and deletes them when agent record is removed", () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const agentId = AgentIdSchema.parse("m1:t1");
  store.upsertAgentRecord({
    agentId,
    terminalId: TerminalIdSchema.parse("m1:t1"),
    machineCode: MachineCodeSchema.parse("m1"),
    provider: "claude_code",
    lastProjectId: RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567"),
    lastProjectKind: "remote_repo",
    lastProjectName: "demo",
    lastName: "worker",
    updatedAt: "2026-12-06T10:00:00.000Z",
  });

  const s1 = ConversationSessionIdSchema.parse("sess-1");
  const s2 = ConversationSessionIdSchema.parse("sess-2");
  store.upsertConversationSession({
    agentId,
    sessionId: s1,
    provider: "claude_code",
    filePath: "/tmp/fake/sess-1.jsonl",
    title: "First",
    nowIso: "2026-12-06T10:00:00.000Z",
    markCurrent: true,
  });
  store.upsertConversationSession({
    agentId,
    sessionId: s2,
    provider: "claude_code",
    filePath: "/tmp/fake/sess-2.jsonl",
    title: null,
    nowIso: "2026-12-06T10:06:00.000Z",
    markCurrent: true,
  });

  const sessions = store.listConversationSessions(agentId);
  expect(sessions.map((s) => [s.sessionId, s.order, s.isCurrent])).toEqual([
    [s1, 1, false],
    [s2, 2, true],
  ]);
  expect(store.getConversationSession(agentId, s1)?.title).toBe("First");

  store.deleteAgentRecord(agentId);
  expect(store.listConversationSessions(agentId)).toEqual([]);
  store.close();
});

it("replayBoardEventsAfter returns stale_event_schema on malformed json or kind mismatch", () => {
  const dir = makeTempDir("orca-replay-row-");
  const dbFile = join(dir, "orca.sqlite");
  const store1 = createSqliteStore({ dbFile, backupsDir: join(dir, "backups") });
  const projectId = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
  const ev1 = store1.appendBoardEvent({
    kind: "agent_removed",
    serverTime: "2026-12-06T10:00:00.000Z",
    agentId: AgentIdSchema.parse("m1:t1"),
    projectId,
  });
  const ev2 = store1.appendBoardEvent({
    kind: "terminal_removed",
    serverTime: "2026-12-06T10:01:00.000Z",
    terminalId: TerminalIdSchema.parse("m1:t2"),
    projectId,
  });
  store1.close();

  const rawDb = new DatabaseSync(dbFile);
  rawDb.prepare("UPDATE board_events SET kind = ? WHERE seq = ?").run("agent_upserted", ev1.seq);
  rawDb.prepare("UPDATE board_events SET payload_json = ? WHERE seq = ?").run("{broken", ev2.seq);
  rawDb.close();

  const store2 = createSqliteStore({ dbFile, backupsDir: join(dir, "backups") });
  expect(store2.replayBoardEventsAfter(0, ev1.seq)).toMatchObject({
    ok: false,
    reason: "stale_event_schema",
  });
  expect(store2.replayBoardEventsAfter(ev1.seq, ev2.seq)).toMatchObject({
    ok: false,
    reason: "stale_event_schema",
  });
  store2.close();
});
