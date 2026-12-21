import type { DatabaseSync } from "node:sqlite";
import {
  AgentRecordRowSchema,
  mapAgentRow,
  type StoredAgentRecord,
  type UpsertAgentRecordInput,
} from "./sqlite-types.ts";

type PersistedAgentRecordFields = Omit<StoredAgentRecord, "agentId" | "updatedAt">;

function resolvePersistedFields(
  prev: StoredAgentRecord | null,
  input: UpsertAgentRecordInput,
): PersistedAgentRecordFields {
  return {
    terminalId: input.terminalId,
    machineCode: input.machineCode,
    provider: input.provider,
    readUpToTurn:
      prev === null
        ? (input.readUpToTurn ?? 0)
        : Math.max(prev.readUpToTurn, input.readUpToTurn ?? prev.readUpToTurn),
    crashedAt: input.crashedAt !== undefined ? input.crashedAt : (prev?.crashedAt ?? null),
    crashExpiresAt:
      input.crashExpiresAt !== undefined ? input.crashExpiresAt : (prev?.crashExpiresAt ?? null),
    lastProjectId:
      input.lastProjectId !== undefined ? input.lastProjectId : (prev?.lastProjectId ?? null),
    lastProjectKind:
      input.lastProjectKind !== undefined ? input.lastProjectKind : (prev?.lastProjectKind ?? null),
    lastProjectName:
      input.lastProjectName !== undefined ? input.lastProjectName : (prev?.lastProjectName ?? null),
    lastName: input.lastName !== undefined ? input.lastName : (prev?.lastName ?? null),
  };
}

function hasSamePersistedFields(
  prev: StoredAgentRecord,
  next: PersistedAgentRecordFields,
): boolean {
  return (
    prev.terminalId === next.terminalId &&
    prev.machineCode === next.machineCode &&
    prev.provider === next.provider &&
    prev.readUpToTurn === next.readUpToTurn &&
    prev.crashedAt === next.crashedAt &&
    prev.crashExpiresAt === next.crashExpiresAt &&
    prev.lastProjectId === next.lastProjectId &&
    prev.lastProjectKind === next.lastProjectKind &&
    prev.lastProjectName === next.lastProjectName &&
    prev.lastName === next.lastName
  );
}

export function upsertAgentRecordRow(
  db: DatabaseSync,
  input: UpsertAgentRecordInput,
): StoredAgentRecord {
  const prevRow = db
    .prepare("SELECT * FROM agent_records WHERE agent_id = ?")
    .get(input.agentId);
  const prev = prevRow === undefined ? null : mapAgentRow(AgentRecordRowSchema.parse(prevRow));
  const next = resolvePersistedFields(prev, input);
  if (prev !== null && hasSamePersistedFields(prev, next)) {
    return prev;
  }
  db.prepare(`
    INSERT INTO agent_records (
      agent_id, terminal_id, machine_code, provider, read_up_to_turn,
      crashed_at, crash_expires_at, last_project_id, last_project_kind,
      last_project_name, last_name, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET
      terminal_id = excluded.terminal_id,
      machine_code = excluded.machine_code,
      provider = excluded.provider,
      read_up_to_turn = MAX(agent_records.read_up_to_turn, excluded.read_up_to_turn),
      crashed_at = excluded.crashed_at,
      crash_expires_at = excluded.crash_expires_at,
      last_project_id = excluded.last_project_id,
      last_project_kind = excluded.last_project_kind,
      last_project_name = excluded.last_project_name,
      last_name = excluded.last_name,
      updated_at = excluded.updated_at
  `).run(
    input.agentId,
    next.terminalId,
    next.machineCode,
    next.provider,
    next.readUpToTurn,
    next.crashedAt,
    next.crashExpiresAt,
    next.lastProjectId,
    next.lastProjectKind,
    next.lastProjectName,
    next.lastName,
    input.updatedAt,
  );
  return mapAgentRow(
    AgentRecordRowSchema.parse(
      db.prepare("SELECT * FROM agent_records WHERE agent_id = ?").get(input.agentId),
    ),
  );
}
