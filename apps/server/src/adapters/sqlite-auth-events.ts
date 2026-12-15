import type { DatabaseSync } from "node:sqlite";
import {
  IdentitySchema,
  parseJson,
  type AgentId,
  type DeviceId,
  type Identity,
} from "@orca-board/contract";
import { z } from "zod";
import {
  BoardEventRowSchema, CredentialRowSchema, DeviceRowSchema, DurableBoardEventSchema,
  SeqBoundsRowSchema, SqliteSequenceRowSchema, StagedHookAssetsRowSchema,
  type AuthenticatedCredential, type BoardEventReplayResult, type CredentialOrigin,
  type DurableBoardEvent, type DurableBoardEventDraft, type EventRetentionBounds,
  type SaveCredentialInput, type SavePairedDeviceInput, type StoredDevice, type StoredStagedHookAssets,
} from "./sqlite-types.ts";

const StoredPayloadObjectSchema = z.record(z.string(), z.unknown());

type StoredBoardEventParseResult =
  | { readonly ok: true; readonly event: DurableBoardEvent }
  | { readonly ok: false; readonly error: unknown };

function parseStoredBoardEventRowResult(
  raw: unknown,
): StoredBoardEventParseResult {
  try {
    const row = BoardEventRowSchema.parse(raw);
    const body = parseJson(row.payload_json, StoredPayloadObjectSchema);
    const event = DurableBoardEventSchema.parse({ ...body, seq: row.seq });
    if (row.kind !== event.kind) {
      return {
        ok: false,
        error: new Error(`board_events kind mismatch at seq ${String(row.seq)}`),
      };
    }
    return { ok: true, event };
  } catch (err: unknown) {
    return { ok: false, error: err };
  }
}

function stripActivityForPersistence(
  draft: DurableBoardEventDraft,
): DurableBoardEventDraft {
  if (draft.kind === "agent_upserted") {
    return {
      ...draft,
      agent: {
        ...draft.agent,
        activity: null,
      },
    };
  }
  return draft;
}

function inferDefaultCredentialOrigin(identity: Identity): CredentialOrigin {
  switch (identity.kind) {
    case "owner":
      return "owner_cli_file";
    case "role":
      return "restricted_role";
    case "standalone_agent":
      return "restricted_hook";
  }
}

export class SqliteAuthAndEventRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  saveCredential(params: SaveCredentialInput): void {
    const origin = params.origin ?? inferDefaultCredentialOrigin(params.identity);
    const boundAgentId =
      params.boundAgentId !== undefined
        ? params.boundAgentId
        : params.identity.kind === "standalone_agent"
          ? params.identity.agentId
          : null;
    const isWorkerRole =
      params.isWorkerRole === true ||
      (params.identity.kind === "role" && params.identity.role === "worker");
    this.db
      .prepare(
        "INSERT INTO credentials (token_hash, identity_kind, identity_json, origin, bound_agent_id, is_worker_role, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL) ON CONFLICT(token_hash) DO NOTHING",
      )
      .run(
        params.tokenHash,
        params.identity.kind,
        JSON.stringify(params.identity),
        origin,
        boundAgentId,
        isWorkerRole ? 1 : 0,
        params.createdAt,
        params.expiresAt,
      );
  }

  findValidCredentialWithMeta(
    tokenHash: string,
    nowIso: string,
  ): AuthenticatedCredential | null {
    const row = this.db
      .prepare(
        "SELECT c.identity_json, c.origin, c.bound_agent_id, c.is_worker_role, d.device_id FROM credentials c LEFT JOIN devices d ON d.token_hash = c.token_hash WHERE c.token_hash = ? AND c.revoked_at IS NULL AND d.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at > ?)",
      )
      .get(tokenHash, nowIso);
    if (row === undefined) {
      return null;
    }
    const parsed = CredentialRowSchema.parse(row);
    const identity = parseJson(parsed.identity_json, IdentitySchema);
    return {
      identity,
      origin: parsed.origin,
      boundAgentId: parsed.bound_agent_id,
      isWorkerRole:
        parsed.is_worker_role === 1 ||
        (identity.kind === "role" && identity.role === "worker"),
      tokenHash,
      deviceId: parsed.device_id ?? null,
    };
  }

  findValidCredential(tokenHash: string, nowIso: string): Identity | null {
    return this.findValidCredentialWithMeta(tokenHash, nowIso)?.identity ?? null;
  }

  hasValidCredentialForAgent(agentId: AgentId, nowIso: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS hit FROM credentials WHERE bound_agent_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) LIMIT 1",
      )
      .get(agentId, nowIso);
    return row !== undefined;
  }

  revokeCredentialsForAgent(agentId: AgentId, nowIso: string): number {
    const res = this.db
      .prepare(
        "UPDATE credentials SET revoked_at = ? WHERE bound_agent_id = ? AND revoked_at IS NULL",
      )
      .run(nowIso, agentId);
    return Number(res.changes);
  }

  saveStagedHookAssets(record: StoredStagedHookAssets): void {
    this.db
      .prepare(
        "INSERT INTO staged_hook_assets (agent_id, location, machine_name, dir_path, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET location = excluded.location, machine_name = excluded.machine_name, dir_path = excluded.dir_path, created_at = excluded.created_at",
      )
      .run(record.agentId, record.location, record.machineName, record.dirPath, record.createdAt);
  }

  getStagedHookAssets(agentId: AgentId): StoredStagedHookAssets | null {
    const row = this.db
      .prepare(
        "SELECT agent_id, location, machine_name, dir_path, created_at FROM staged_hook_assets WHERE agent_id = ?",
      )
      .get(agentId);
    if (row === undefined) return null;
    const p = StagedHookAssetsRowSchema.parse(row);
    return { agentId: p.agent_id, location: p.location, machineName: p.machine_name, dirPath: p.dir_path, createdAt: p.created_at };
  }

  listStagedHookAssets(): readonly StoredStagedHookAssets[] {
    return this.db
      .prepare(
        "SELECT agent_id, location, machine_name, dir_path, created_at FROM staged_hook_assets ORDER BY created_at ASC",
      )
      .all()
      .map((raw) => {
        const p = StagedHookAssetsRowSchema.parse(raw);
        return { agentId: p.agent_id, location: p.location, machineName: p.machine_name, dirPath: p.dir_path, createdAt: p.created_at };
      });
  }

  deleteStagedHookAssets(agentId: AgentId): void {
    this.db.prepare("DELETE FROM staged_hook_assets WHERE agent_id = ?").run(agentId);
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
    if (row === undefined) return null;
    const parsed = DeviceRowSchema.parse(row);
    return {
      deviceId: parsed.device_id,
      tokenHash: parsed.token_hash,
      name: parsed.name,
      pairedAt: parsed.paired_at,
      lastUsedAt: parsed.last_used_at,
      revokedAt: parsed.revoked_at,
    };
  }

  appendBoardEvent(draft: DurableBoardEventDraft): DurableBoardEvent {
    const sanitized = stripActivityForPersistence(draft);
    const res = this.db
      .prepare(
        "INSERT INTO board_events (kind, server_time, payload_json) VALUES (?, ?, ?)",
      )
      .run(sanitized.kind, sanitized.serverTime, JSON.stringify(sanitized));
    const seq = Number(res.lastInsertRowid);
    return DurableBoardEventSchema.parse({ ...sanitized, seq });
  }

  getEventRetentionBounds(): EventRetentionBounds {
    const bounds = SeqBoundsRowSchema.parse(
      this.db
        .prepare("SELECT MIN(seq) AS oldest_seq, MAX(seq) AS max_seq FROM board_events")
        .get(),
    );
    const seqRow = this.db
      .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'board_events'")
      .get();
    const sequenceMax =
      seqRow !== undefined ? SqliteSequenceRowSchema.parse(seqRow).seq : 0;
    return {
      oldestRetainedSeq: bounds.oldest_seq,
      latestSeq: Math.max(bounds.max_seq ?? 0, sequenceMax),
    };
  }

  private queryBoardEventRows(afterSeq: number, upToSeq?: number): unknown[] {
    return upToSeq !== undefined
      ? this.db
          .prepare("SELECT seq, kind, payload_json FROM board_events WHERE seq > ? AND seq <= ? ORDER BY seq ASC")
          .all(afterSeq, upToSeq)
      : this.db
          .prepare("SELECT seq, kind, payload_json FROM board_events WHERE seq > ? ORDER BY seq ASC")
          .all(afterSeq);
  }

  listBoardEventsAfter(afterSeq: number, upToSeq?: number): readonly DurableBoardEvent[] {
    return this.queryBoardEventRows(afterSeq, upToSeq).map((raw) => {
      const parsed = parseStoredBoardEventRowResult(raw);
      if (!parsed.ok) throw parsed.error;
      return parsed.event;
    });
  }

  replayBoardEventsAfter(afterSeq: number, upToSeq?: number): BoardEventReplayResult {
    const events: DurableBoardEvent[] = [];
    for (const raw of this.queryBoardEventRows(afterSeq, upToSeq)) {
      const parsed = parseStoredBoardEventRowResult(raw);
      if (!parsed.ok) {
        const detail = parsed.error instanceof Error ? parsed.error.message : String(parsed.error);
        return { ok: false, reason: "stale_event_schema", detail };
      }
      events.push(parsed.event);
    }
    return { ok: true, events };
  }

  pruneBoardEvents(params: {
    readonly maxEvents: number;
    readonly minServerTimeIso: string;
  }): number {
    const byTime = Number(
      this.db
        .prepare("DELETE FROM board_events WHERE server_time < ?")
        .run(params.minServerTimeIso).changes,
    );
    const byCount = Number(
      this.db
        .prepare(
          "DELETE FROM board_events WHERE seq <= (SELECT seq FROM board_events ORDER BY seq DESC LIMIT 1 OFFSET ?)",
        )
        .run(params.maxEvents).changes,
    );
    const deleted = byTime + byCount;
    if (deleted > 0) {
      this.db.exec("PRAGMA incremental_vacuum(64)");
    }
    return deleted;
  }
}
