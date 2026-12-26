import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  LOCAL_MACHINE_CODE,
  MachineCodeSchema,
  type AgentId,
  type ConversationSessionId,
  type DeviceId,
  type Identity,
  type MachineCode,
} from "@orca-board/contract";
import { z } from "zod";
import { upsertAgentRecordRow } from "./sqlite-agent-records.ts";
import { SqliteAuthAndEventRepo } from "./sqlite-auth-events.ts";
import { SqliteConversationSessionRepo } from "./sqlite-conversation-sessions.ts";
import { SqliteDeviceRepo } from "./sqlite-devices.ts";
import {
  SqlitePushSubscriptionRepo,
  type RecordPushDeliveryReceiptInput,
  type StoredPushSubscription,
  type UpsertPushSubscriptionInput,
} from "./sqlite-push-subscriptions.ts";
import {
  SQLITE_MIGRATIONS,
  assertSqliteSchemaVersionSupported,
  loadMigrationsWithParts,
  runSqliteMigrations,
  type MigrationRunResult,
  type SqliteMigration,
} from "./sqlite-migrations.ts";
import {
  SqliteWatchdogFeedbackRepo,
  type StoredWatchdogFeedback,
  type WatchdogFeedbackListing,
} from "./sqlite/sqlite-watchdog-feedback.ts";
import { attachArtifacts } from "./sqlite/sqlite-artifacts.ts";
import { attachWatchdogSessionEnds } from "./sqlite/sqlite-watchdog-session-ends.ts";
import { attachWorkJournal } from "./sqlite/sqlite-work-journal.ts";
import {
  AgentRecordRowSchema,
  MachineRowSchema,
  mapAgentRow,
  type AuthenticatedCredential,
  type BoardEventReplayResult,
  type DurableBoardEvent,
  type DurableBoardEventDraft,
  type EventRetentionBounds,
  type SaveCredentialInput,
  type SavePairedDeviceInput,
  type StoragePort,
  type StoredAgentRecord,
  type StoredConversationSession,
  type StoredDevice,
  type StoredMachine,
  type StoredStagedHookAssets,
  type UpsertAgentRecordInput,
  type UpsertConversationSessionInput,
} from "./sqlite-types.ts";

export interface CreateSqliteStoreOptions {
  readonly dbFile: string;
  readonly backupsDir: string;
  readonly stateDir?: string;
  readonly migrations?: readonly SqliteMigration[];
  /** Folder of migration files to use instead of the server's own; ignored when `migrations` is given. */
  readonly migrationsDir?: string;
  readonly now?: () => Date;
}

export interface OpenedSqliteDb {
  readonly db: DatabaseSync;
  readonly isMemory: boolean;
  readonly migrationResult: MigrationRunResult;
}

const PageCountRowSchema = z.object({
  page_count: z.number().int().nonnegative(),
});

function nextMachineCodeFromExisting(codes: readonly MachineCode[]): MachineCode {
  let maxNum = 1;
  for (const code of codes) {
    const num = Number.parseInt(code.slice(1), 10);
    if (Number.isFinite(num) && num > maxNum) {
      maxNum = num;
    }
  }
  return MachineCodeSchema.parse(`m${String(maxNum + 1)}`);
}

function configurePragmas(db: DatabaseSync, isMemory: boolean): void {
  const pageCount = PageCountRowSchema.parse(
    db.prepare("PRAGMA page_count").get(),
  ).page_count;
  if (pageCount === 0) {
    db.exec("PRAGMA auto_vacuum = INCREMENTAL");
  }
  if (!isMemory) {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA journal_size_limit = 4194304");
  }
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
}

function resolveMigrations(options: CreateSqliteStoreOptions): readonly SqliteMigration[] {
  if (options.migrations !== undefined) return options.migrations;
  return options.migrationsDir === undefined ? SQLITE_MIGRATIONS : loadMigrationsWithParts(options.migrationsDir);
}

export function openMigratedSqliteDb(options: CreateSqliteStoreOptions): OpenedSqliteDb {
  const migrations = resolveMigrations(options);
  const isMemory = options.dbFile === ":memory:";
  if (!isMemory) {
    mkdirSync(dirname(options.dbFile), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(options.dbFile);
  try {
    // Reject newer schema versions before configurePragmas() can switch journal_mode and modify file bytes.
    assertSqliteSchemaVersionSupported(db, migrations);
    configurePragmas(db, isMemory);
    const migrationResult = runSqliteMigrations({
      db,
      dbFile: options.dbFile,
      backupsDir: options.backupsDir,
      ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
      migrations,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
    if (!isMemory && existsSync(options.dbFile)) {
      chmodSync(options.dbFile, 0o600);
    }
    return { db, isMemory, migrationResult };
  } catch (err: unknown) {
    db.close();
    throw err;
  }
}

export class SqliteStorage implements StoragePort {
  private readonly db: DatabaseSync;
  private readonly isMemory: boolean;
  private readonly authEvents: SqliteAuthAndEventRepo;
  private readonly devices: SqliteDeviceRepo;
  private readonly pushSubscriptions: SqlitePushSubscriptionRepo;
  private readonly sessions: SqliteConversationSessionRepo;
  private readonly watchdogFeedback: SqliteWatchdogFeedbackRepo;
  private readonly migrationResult: MigrationRunResult;

  constructor(params: OpenedSqliteDb) {
    this.db = params.db;
    attachArtifacts(this, params.db);
    attachWatchdogSessionEnds(this, params.db);
    attachWorkJournal(this, params.db);
    this.isMemory = params.isMemory;
    this.migrationResult = params.migrationResult;
    this.authEvents = new SqliteAuthAndEventRepo(params.db);
    this.devices = new SqliteDeviceRepo(params.db);
    this.pushSubscriptions = new SqlitePushSubscriptionRepo(params.db);
    this.sessions = new SqliteConversationSessionRepo(params.db);
    this.watchdogFeedback = new SqliteWatchdogFeedbackRepo(params.db);
  }

  getMigrationResult(): MigrationRunResult {
    return this.migrationResult;
  }

  listMachines(): readonly StoredMachine[] {
    const rows = this.db
      .prepare(
        "SELECT machine_code, hc_machine_id, hc_session, last_hc_name FROM machines ORDER BY machine_code",
      )
      .all();
    return rows.map((raw) => {
      const parsed = MachineRowSchema.parse(raw);
      return {
        machineCode: parsed.machine_code,
        hcMachineId: parsed.hc_machine_id,
        hcSession: parsed.hc_session,
        lastHcName: parsed.last_hc_name,
      };
    });
  }

  ensureMachineCode(params: {
    readonly hcMachineId: string;
    readonly hcSession: string;
    readonly hcName: string;
    readonly nowIso: string;
  }): MachineCode {
    const existing = this.db
      .prepare(
        "SELECT machine_code, hc_machine_id, hc_session, last_hc_name FROM machines WHERE hc_machine_id = ? AND hc_session = ?",
      )
      .get(params.hcMachineId, params.hcSession);
    if (existing !== undefined) {
      const parsed = MachineRowSchema.parse(existing);
      if (parsed.last_hc_name !== params.hcName) {
        this.db
          .prepare("UPDATE machines SET last_hc_name = ? WHERE machine_code = ?")
          .run(params.hcName, parsed.machine_code);
      }
      return parsed.machine_code;
    }
    const nextCode = nextMachineCodeFromExisting([
      LOCAL_MACHINE_CODE,
      ...this.listMachines().map((m) => m.machineCode),
    ]);
    this.db
      .prepare(
        "INSERT INTO machines (machine_code, hc_machine_id, hc_session, last_hc_name, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(nextCode, params.hcMachineId, params.hcSession, params.hcName, params.nowIso);
    return nextCode;
  }

  getAgentRecord(agentId: AgentId): StoredAgentRecord | null {
    const row = this.db
      .prepare("SELECT * FROM agent_records WHERE agent_id = ?")
      .get(agentId);
    return row === undefined ? null : mapAgentRow(AgentRecordRowSchema.parse(row));
  }

  listAgentRecords(): readonly StoredAgentRecord[] {
    return this.db
      .prepare("SELECT * FROM agent_records ORDER BY agent_id")
      .all()
      .map((row) => mapAgentRow(AgentRecordRowSchema.parse(row)));
  }

  upsertAgentRecord(input: UpsertAgentRecordInput): StoredAgentRecord {
    return upsertAgentRecordRow(this.db, input);
  }

  updateAgentReadUpToTurn(agentId: AgentId, readUpToTurn: number, updatedAt: string): void {
    this.db
      .prepare("UPDATE agent_records SET read_up_to_turn = MAX(read_up_to_turn, ?), updated_at = ? WHERE agent_id = ?")
      .run(readUpToTurn, updatedAt, agentId);
  }

  deleteAgentRecord(agentId: AgentId): void {
    this.sessions.deleteForAgent(agentId);
    this.db.prepare("DELETE FROM agent_records WHERE agent_id = ?").run(agentId);
  }

  listConversationSessions(agentId: AgentId): readonly StoredConversationSession[] { return this.sessions.list(agentId); }
  getConversationSession(agentId: AgentId, sessionId: ConversationSessionId): StoredConversationSession | null { return this.sessions.get(agentId, sessionId); }
  upsertConversationSession(input: UpsertConversationSessionInput): StoredConversationSession { return this.sessions.upsert(input); }
  deleteConversationSessions(agentId: AgentId): void { this.sessions.deleteForAgent(agentId); }

  saveCredential(params: SaveCredentialInput): void { this.authEvents.saveCredential(params); }
  findValidCredential(tokenHash: string, nowIso: string): Identity | null { return this.authEvents.findValidCredential(tokenHash, nowIso); }
  findValidCredentialWithMeta(tokenHash: string, nowIso: string): AuthenticatedCredential | null { return this.authEvents.findValidCredentialWithMeta(tokenHash, nowIso); }
  hasValidCredentialForAgent(agentId: AgentId, nowIso: string): boolean { return this.authEvents.hasValidCredentialForAgent(agentId, nowIso); }
  revokeCredentialsForAgent(agentId: AgentId, nowIso: string): number { return this.authEvents.revokeCredentialsForAgent(agentId, nowIso); }
  savePairedDevice(params: SavePairedDeviceInput): void { this.devices.savePairedDevice(params); }
  getDevice(deviceId: DeviceId): StoredDevice | null { return this.devices.getDevice(deviceId); }
  listActiveDevices(): readonly StoredDevice[] { return this.devices.listActiveDevices(); }
  updateDeviceLastUsedAt(deviceId: DeviceId, lastUsedAt: string): boolean { return this.devices.updateDeviceLastUsedAt(deviceId, lastUsedAt); }
  revokeDevice(deviceId: DeviceId, revokedAt: string): StoredDevice | null { return this.devices.revokeDevice(deviceId, revokedAt); }
  upsertPushSubscription(input: UpsertPushSubscriptionInput): StoredPushSubscription { return this.pushSubscriptions.upsert(input); }
  getPushSubscription(deviceId: DeviceId): StoredPushSubscription | null { return this.pushSubscriptions.get(deviceId); }
  listPushSubscriptions(): readonly StoredPushSubscription[] { return this.pushSubscriptions.list(); }
  deletePushSubscription(deviceId: DeviceId): boolean { return this.pushSubscriptions.delete(deviceId); }
  clearAllPushSubscriptions(): number { return this.pushSubscriptions.clearAll(); }
  recordPushDeliveryReceipt(input: RecordPushDeliveryReceiptInput): StoredPushSubscription | null { return this.pushSubscriptions.recordDeliveryReceipt(input); }
  saveStagedHookAssets(record: StoredStagedHookAssets): void { this.authEvents.saveStagedHookAssets(record); }
  getStagedHookAssets(agentId: AgentId): StoredStagedHookAssets | null { return this.authEvents.getStagedHookAssets(agentId); }
  listStagedHookAssets(): readonly StoredStagedHookAssets[] { return this.authEvents.listStagedHookAssets(); }
  deleteStagedHookAssets(agentId: AgentId): void { this.authEvents.deleteStagedHookAssets(agentId); }

  appendWatchdogFeedback(record: StoredWatchdogFeedback): void { this.watchdogFeedback.append(record); }
  listWatchdogFeedback(): WatchdogFeedbackListing { return this.watchdogFeedback.list(); }
  appendBoardEvent(draft: DurableBoardEventDraft): DurableBoardEvent { return this.authEvents.appendBoardEvent(draft); }
  getEventRetentionBounds(): EventRetentionBounds { return this.authEvents.getEventRetentionBounds(); }
  listBoardEventsAfter(afterSeq: number, upToSeq?: number): readonly DurableBoardEvent[] { return this.authEvents.listBoardEventsAfter(afterSeq, upToSeq); }
  replayBoardEventsAfter(afterSeq: number, upToSeq?: number): BoardEventReplayResult { return this.authEvents.replayBoardEventsAfter(afterSeq, upToSeq); }
  pruneBoardEvents(params: { readonly maxEvents: number; readonly minServerTimeIso: string }): number { return this.authEvents.pruneBoardEvents(params); }

  close(): void {
    try {
      if (!this.isMemory) {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      }
    } finally {
      this.db.close();
    }
  }
}
