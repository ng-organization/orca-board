import {
  AgentIdSchema, AgentProviderSchema, AgentRemovedEventSchema, AgentUpsertedEventSchema,
  ConversationSessionIdSchema, DeviceIdSchema, DeviceNameSchema, MachineCodeSchema,
  ProjectIdSchema, ProjectKindSchema, TerminalIdSchema, TerminalRemovedEventSchema,
  TerminalUpsertedEventSchema,
  type AgentId, type AgentProvider, type AgentRemovedEvent, type AgentUpsertedEvent,
  type ConversationSessionId, type DeviceId, type DeviceName, type Identity,
  type MachineCode, type ProjectId, type ProjectKind, type TerminalId,
  type TerminalRemovedEvent, type TerminalUpsertedEvent,
} from "@orca-board/contract";
import { z } from "zod";
import type { MigrationRunResult } from "./sqlite-migrations.ts";
import type { RecordPushDeliveryReceiptInput, StoredPushSubscription, UpsertPushSubscriptionInput } from "./sqlite-push-subscriptions.ts";
import type { StoredProjectResolutionEntry, UpsertProjectResolutionEntryInput } from "./sqlite-project-cache.ts";

const CREDENTIAL_ORIGINS = [
  "owner_cli_file",
  "owner_env",
  "board_device",
  "restricted_hook",
  "restricted_role",
] as const;
const CredentialOriginSchema = z.enum(CREDENTIAL_ORIGINS);
export type CredentialOrigin = z.infer<typeof CredentialOriginSchema>;

export interface AuthenticatedCredential {
  readonly identity: Identity;
  readonly origin: CredentialOrigin;
  readonly boundAgentId: AgentId | null;
  readonly isWorkerRole?: boolean;
  readonly tokenHash?: string;
  readonly deviceId?: DeviceId | null;
  readonly deviceLastUsedAt?: string | null;
}

export interface SaveCredentialInput {
  readonly tokenHash: string;
  readonly identity: Identity;
  readonly origin?: CredentialOrigin;
  readonly boundAgentId?: AgentId | null;
  readonly isWorkerRole?: boolean;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

export interface SavePairedDeviceInput {
  readonly deviceId: DeviceId;
  readonly tokenHash: string;
  readonly name: DeviceName;
  readonly pairedAt: string;
}

export interface StoredDevice {
  readonly deviceId: DeviceId;
  readonly tokenHash: string;
  readonly name: DeviceName;
  readonly pairedAt: string;
  readonly lastUsedAt: string;
  readonly revokedAt: string | null;
}

export interface StoredStagedHookAssets {
  readonly agentId: AgentId;
  readonly location: "local" | "remote";
  readonly machineName: string | null;
  readonly dirPath: string;
  readonly createdAt: string;
}

export interface StoredMachine {
  readonly machineCode: MachineCode;
  readonly hcMachineId: string;
  readonly hcSession: string;
  readonly lastHcName: string;
}

export interface StoredAgentRecord {
  readonly agentId: AgentId;
  readonly terminalId: TerminalId;
  readonly machineCode: MachineCode;
  readonly provider: AgentProvider;
  readonly readUpToTurn: number;
  readonly crashedAt: string | null;
  readonly crashExpiresAt: string | null;
  readonly lastProjectId: ProjectId | null;
  readonly lastProjectKind: ProjectKind | null;
  readonly lastProjectName: string | null;
  readonly lastName: string | null;
  readonly updatedAt: string;
}

export interface UpsertAgentRecordInput {
  readonly agentId: AgentId;
  readonly terminalId: TerminalId;
  readonly machineCode: MachineCode;
  readonly provider: AgentProvider;
  readonly readUpToTurn?: number;
  readonly crashedAt?: string | null;
  readonly crashExpiresAt?: string | null;
  readonly lastProjectId?: ProjectId | null;
  readonly lastProjectKind?: ProjectKind | null;
  readonly lastProjectName?: string | null;
  readonly lastName?: string | null;
  readonly updatedAt: string;
}

export interface StoredConversationSession {
  readonly agentId: AgentId;
  readonly sessionId: ConversationSessionId;
  readonly order: number;
  readonly provider: AgentProvider;
  readonly filePath: string | null;
  readonly fullFilePath: string | null;
  readonly startedAt: string;
  readonly lastActivityAt: string;
  readonly title: string | null;
  readonly isCurrent: boolean;
}

export interface UpsertConversationSessionInput {
  readonly agentId: AgentId;
  readonly sessionId: ConversationSessionId;
  readonly provider: AgentProvider;
  readonly filePath?: string | null;
  readonly fullFilePath?: string | null;
  readonly nowIso: string;
  readonly title?: string | null;
  readonly markCurrent: boolean;
  /** 为 `true` 时视为本次确实读到新对话内容并推进 `last_activity_at`；为 `false` 时即使更新了其他字段也不推进 `last_activity_at`。 */
  readonly recordActivity?: boolean;
}

export type DurableBoardEvent =
  | AgentUpsertedEvent
  | AgentRemovedEvent
  | TerminalUpsertedEvent
  | TerminalRemovedEvent;

export type DurableBoardEventDraft =
  | Omit<AgentUpsertedEvent, "seq">
  | Omit<AgentRemovedEvent, "seq">
  | Omit<TerminalUpsertedEvent, "seq">
  | Omit<TerminalRemovedEvent, "seq">;

export interface EventRetentionBounds {
  readonly oldestRetainedSeq: number | null;
  readonly latestSeq: number;
}

export type BoardEventReplayResult =
  | { readonly ok: true; readonly events: readonly DurableBoardEvent[] }
  | {
      readonly ok: false;
      readonly reason: "stale_event_schema";
      readonly detail: string;
    };

export interface StoragePort {
  getMigrationResult(): MigrationRunResult;
  listMachines(): readonly StoredMachine[];
  ensureMachineCode(params: {
    readonly hcMachineId: string;
    readonly hcSession: string;
    readonly hcName: string;
    readonly nowIso: string;
  }): MachineCode;
  getAgentRecord(agentId: AgentId): StoredAgentRecord | null;
  listAgentRecords(): readonly StoredAgentRecord[];
  upsertAgentRecord(input: UpsertAgentRecordInput): StoredAgentRecord;
  updateAgentReadUpToTurn(agentId: AgentId, readUpToTurn: number, updatedAt: string): void;
  deleteAgentRecord(agentId: AgentId): void;
  listConversationSessions(agentId: AgentId): readonly StoredConversationSession[];
  getConversationSession(agentId: AgentId, sessionId: ConversationSessionId): StoredConversationSession | null;
  upsertConversationSession(input: UpsertConversationSessionInput): StoredConversationSession;
  deleteConversationSessions(agentId: AgentId): void;
  saveCredential(params: SaveCredentialInput): void;
  findValidCredential(tokenHash: string, nowIso: string): Identity | null;
  findValidCredentialWithMeta(tokenHash: string, nowIso: string): AuthenticatedCredential | null;
  hasValidCredentialForAgent(agentId: AgentId, nowIso: string): boolean;
  revokeCredentialsForAgent(agentId: AgentId, nowIso: string): number;
  savePairedDevice(params: SavePairedDeviceInput): void;
  getDevice(deviceId: DeviceId): StoredDevice | null;
  listActiveDevices(): readonly StoredDevice[];
  updateDeviceLastUsedAt(deviceId: DeviceId, lastUsedAt: string): boolean;
  revokeDevice(deviceId: DeviceId, revokedAt: string): StoredDevice | null;
  upsertPushSubscription(input: UpsertPushSubscriptionInput): StoredPushSubscription;
  getPushSubscription(deviceId: DeviceId): StoredPushSubscription | null;
  listPushSubscriptions(): readonly StoredPushSubscription[];
  deletePushSubscription(deviceId: DeviceId): boolean;
  clearAllPushSubscriptions(): number;
  recordPushDeliveryReceipt(input: RecordPushDeliveryReceiptInput): StoredPushSubscription | null;
  listProjectResolutionCache(): readonly StoredProjectResolutionEntry[];
  upsertProjectResolutionCache(input: UpsertProjectResolutionEntryInput): void;
  deleteProjectResolutionCache(machineCode: MachineCode, cwd: string): void;
  deleteProjectResolutionCacheForMachine(machineCode: MachineCode): void;
  saveStagedHookAssets(record: StoredStagedHookAssets): void;
  getStagedHookAssets(agentId: AgentId): StoredStagedHookAssets | null;
  listStagedHookAssets(): readonly StoredStagedHookAssets[];
  deleteStagedHookAssets(agentId: AgentId): void;
  appendBoardEvent(draft: DurableBoardEventDraft): DurableBoardEvent;
  getEventRetentionBounds(): EventRetentionBounds;
  listBoardEventsAfter(afterSeq: number, upToSeq?: number): readonly DurableBoardEvent[];
  replayBoardEventsAfter(afterSeq: number, upToSeq?: number): BoardEventReplayResult;
  pruneBoardEvents(params: { readonly maxEvents: number; readonly minServerTimeIso: string }): number;
  close(): void;
}

export const MachineRowSchema = z.object({
  machine_code: MachineCodeSchema,
  hc_machine_id: z.string(),
  hc_session: z.string(),
  last_hc_name: z.string(),
});

export const AgentRecordRowSchema = z.object({
  agent_id: AgentIdSchema,
  terminal_id: TerminalIdSchema,
  machine_code: MachineCodeSchema,
  provider: AgentProviderSchema,
  read_up_to_turn: z.number().int().nonnegative(),
  crashed_at: z.string().nullable(),
  crash_expires_at: z.string().nullable(),
  last_project_id: ProjectIdSchema.nullable(),
  last_project_kind: ProjectKindSchema.nullable(),
  last_project_name: z.string().nullable(),
  last_name: z.string().nullable(),
  updated_at: z.string(),
});

export const CredentialRowSchema = z.object({
  identity_json: z.string(),
  origin: CredentialOriginSchema,
  bound_agent_id: AgentIdSchema.nullable(),
  is_worker_role: z.number().int().min(0).max(1),
  device_id: DeviceIdSchema.nullable().optional(),
  device_last_used_at: z.string().nullable().optional(),
});

export const DeviceRowSchema = z.object({
  device_id: DeviceIdSchema,
  token_hash: z.string().min(1),
  name: DeviceNameSchema,
  paired_at: z.string(),
  last_used_at: z.string(),
  revoked_at: z.string().nullable(),
});

export const StagedHookAssetsRowSchema = z.object({
  agent_id: AgentIdSchema,
  location: z.enum(["local", "remote"]),
  machine_name: z.string().nullable(),
  dir_path: z.string().min(1),
  created_at: z.string(),
});

export const BoardEventRowSchema = z.object({
  seq: z.number().int().min(1),
  kind: z.string(),
  payload_json: z.string(),
});

export const ConversationSessionRowSchema = z.object({
  agent_id: AgentIdSchema,
  session_id: ConversationSessionIdSchema,
  session_order: z.number().int().min(1),
  provider: AgentProviderSchema,
  file_path: z.string().nullable(),
  full_file_path: z.string().nullable(),
  started_at: z.string(),
  last_activity_at: z.string(),
  title: z.string().nullable(),
  is_current: z.number().int().min(0).max(1),
});

export const SeqBoundsRowSchema = z.object({
  oldest_seq: z.number().int().min(1).nullable(),
  max_seq: z.number().int().min(1).nullable(),
});

export const SqliteSequenceRowSchema = z.object({
  seq: z.number().int().nonnegative(),
});

/**
 * 落库看板事件（`board_events`）的当前格式校验。
 *
 * 演进规矩（#384 / #312 照此执行）：
 * 以后给存下的看板事件（含内嵌的 `AgentSummary`、`PlainTerminalSummary`）加字段、
 * 改字段类型，或改/删事件 `kind` 时，**不用写 SQLite 数据迁移**，也不要为旧记录写
 * 读出时补默认值的 upcaster。
 *
 * 原因：`board_events` 只是最近 5000 条或 24 小时的短生命周期补发窗口；重连补发走
 * `replayBoardEventsAfter` 时，只要补发范围（`seq > afterSeq`）内有任一旧记录过不了
 * 当前的 `DurableBoardEventSchema`，`BoardEventBus` 就会跟超出保留窗口时一样改发一帧
 * 全量 `snapshot`（`reason: "resync"`），再按最新 `seq` 照常推实时事件。这样升级后最多
 * 多发一次快照，既不留迁移维护负担，也能一次挡住缺字段、改类型和 `kind` 废弃。
 */
export const DurableBoardEventSchema = z.discriminatedUnion("kind", [
  AgentUpsertedEventSchema,
  AgentRemovedEventSchema,
  TerminalUpsertedEventSchema,
  TerminalRemovedEventSchema,
]);

export function mapConversationSessionRow(
  row: z.infer<typeof ConversationSessionRowSchema>,
): StoredConversationSession {
  return {
    agentId: row.agent_id,
    sessionId: row.session_id,
    order: row.session_order,
    provider: row.provider,
    filePath: row.file_path,
    fullFilePath: row.full_file_path,
    startedAt: row.started_at,
    lastActivityAt: row.last_activity_at,
    title: row.title,
    isCurrent: row.is_current === 1,
  };
}

export function mapAgentRow(
  row: z.infer<typeof AgentRecordRowSchema>,
): StoredAgentRecord {
  return {
    agentId: row.agent_id,
    terminalId: row.terminal_id,
    machineCode: row.machine_code,
    provider: row.provider,
    readUpToTurn: row.read_up_to_turn,
    crashedAt: row.crashed_at,
    crashExpiresAt: row.crash_expires_at,
    lastProjectId: row.last_project_id,
    lastProjectKind: row.last_project_kind,
    lastProjectName: row.last_project_name,
    lastName: row.last_name,
    updatedAt: row.updated_at,
  };
}
