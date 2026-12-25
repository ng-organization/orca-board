import {
  WORK_GROUPS_INDEX_DOC_NAME,
  WorkGroupIndexDocSchema,
  WorkGroupPinnedTablesSchema,
  WorkGroupTicketTablesDocSchema,
  workGroupConfigSnapshotDocName,
  workGroupTicketTablesDocName,
  type AiProgramEntry,
  type HerdrDocName,
  type RoleEntry,
  type WorkGroupDocGroupId,
  type WorkGroupPinnedTables,
  type WorkGroupRosterDoc,
  type WorkGroupTicketTablesDoc,
  type WorkflowNode,
} from "@orca-board/contract";
import { z } from "zod";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { DocBackendUnavailableError, casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";

export interface LiveConfigTables {
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly workflow: readonly WorkflowNode[];
}

const FallbackConflictErrorSchema = z.object({
  name: z.literal("HerdrRpcError"),
  data: z.object({ kind: z.literal("conflict") }),
});

function isConflictError(err: unknown): boolean {
  return extractHerdrRpcErrorKind(err) === "conflict" || FallbackConflictErrorSchema.safeParse(err).success;
}

function parseTicketTablesDoc(raw: unknown): WorkGroupTicketTablesDoc {
  return WorkGroupTicketTablesDocSchema.parse(raw);
}

function parsePinnedTablesDoc(raw: unknown): WorkGroupPinnedTables {
  return WorkGroupPinnedTablesSchema.parse(raw);
}

function toPinnedTables(tables: LiveConfigTables): WorkGroupPinnedTables {
  return {
    roles: [...tables.roles],
    aiPrograms: [...tables.aiPrograms],
    workflow: [...tables.workflow],
  };
}

/** 收集老组在花名册里已有记录的所有单号（手上那张 + 工作目录/临时目录/隔离会话/已关成员）。 */
function collectLegacyGroupIssueNumbers(roster: WorkGroupRosterDoc): number[] {
  const seen = new Set<number>([roster.issueNumber]);
  const records = [
    ...roster.worktrees,
    ...roster.scratchDirs,
    ...roster.pendingCleanupDirs,
    ...roster.isolatedSessions,
  ];
  for (const record of records) {
    if (record.issueNumber !== undefined) seen.add(record.issueNumber);
  }
  for (const member of roster.members) {
    if (member.closed !== undefined) seen.add(member.closed.issueNumber);
  }
  return [...seen];
}

/** 起组时写 `owp-<组号>`：整份覆盖，只记负责人那张单对应的起组版本。 */
export async function writeInitialTicketTables(params: {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly groupId: WorkGroupDocGroupId;
  readonly issueNumber: number;
  readonly configVersion: string;
}): Promise<void> {
  const tickets: Record<string, string> = { [String(params.issueNumber)]: params.configVersion };
  await casUpdateDoc<WorkGroupTicketTablesDoc, undefined>({
    herdrClient: params.herdrClient,
    herdrDispatch: params.herdrDispatch,
    docName: workGroupTicketTablesDocName(params.groupId),
    parseDoc: parseTicketTablesDoc,
    mutate: () => ({ nextDoc: { tickets }, shouldWrite: true, result: undefined }),
  });
}

/** 按单读配置：记过 → 等于起组版本读花名册 `pinnedTables`，否则读 `owc`；没记过 → 当前配置；老组无 `owp` 时已有单号用花名册 `pinnedTables`。 */
export async function readTicketTables(
  herdrClient: HerdrClientPort,
  roster: WorkGroupRosterDoc,
  ticket: number,
  current: LiveConfigTables,
  logger?: Pick<ServerLogger, "warn">,
): Promise<WorkGroupPinnedTables> {
  const ticketDoc = await readDocOrNull(
    herdrClient,
    workGroupTicketTablesDocName(roster.groupId),
    parseTicketTablesDoc,
  );
  if (ticketDoc.value === null) {
    const isLegacyTicket = collectLegacyGroupIssueNumbers(roster).includes(ticket);
    return isLegacyTicket ? (roster.pinnedTables ?? toPinnedTables(current)) : toPinnedTables(current);
  }
  const recordedVersion = ticketDoc.value.tickets[String(ticket)];
  if (recordedVersion === undefined) return toPinnedTables(current);
  if (recordedVersion === roster.configVersion) {
    return roster.pinnedTables ?? toPinnedTables(current);
  }
  const snapshotDoc = await readDocOrNull(
    herdrClient,
    workGroupConfigSnapshotDocName(recordedVersion),
    parsePinnedTablesDoc,
  );
  if (snapshotDoc.value !== null) return snapshotDoc.value;
  logger?.warn("work_group_config_snapshot_missing", {
    groupId: roster.groupId,
    ticket,
    configVersion: recordedVersion,
  });
  return toPinnedTables(current);
}

/**
 * 起角色成功后按单记账：先写 `owp-<组号>`（老组无 `owp` 时先整批补记已有单号为起组版本），
 * 再在版本与起组版本不同时写 `owc-<版本号前 28 位>`。
 */
export async function recordTicketTables(params: {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly roster: WorkGroupRosterDoc;
  readonly ticket: number;
  readonly configVersion: string;
  readonly tables: LiveConfigTables;
}): Promise<void> {
  const recordedVersion = await casUpdateDoc<WorkGroupTicketTablesDoc, string>({
    herdrClient: params.herdrClient,
    herdrDispatch: params.herdrDispatch,
    docName: workGroupTicketTablesDocName(params.roster.groupId),
    parseDoc: parseTicketTablesDoc,
    mutate: (current) => {
      const key = String(params.ticket);
      if (current !== null) {
        const existing = current.tickets[key];
        if (existing !== undefined) return { nextDoc: current, shouldWrite: false, result: existing };
        return {
          nextDoc: { tickets: { ...current.tickets, [key]: params.configVersion } },
          shouldWrite: true,
          result: params.configVersion,
        };
      }
      const seeded: Record<string, string> = {};
      for (const legacyIssue of collectLegacyGroupIssueNumbers(params.roster)) {
        seeded[String(legacyIssue)] = params.roster.configVersion;
      }
      const assigned = seeded[key] ?? params.configVersion;
      seeded[key] = assigned;
      return { nextDoc: { tickets: seeded }, shouldWrite: true, result: assigned };
    },
  });
  if (recordedVersion === params.roster.configVersion || recordedVersion !== params.configVersion) {
    return;
  }
  const snapshot = toPinnedTables(params.tables);
  await casUpdateDoc<WorkGroupPinnedTables, undefined>({
    herdrClient: params.herdrClient,
    herdrDispatch: params.herdrDispatch,
    docName: workGroupConfigSnapshotDocName(recordedVersion),
    parseDoc: parsePinnedTablesDoc,
    mutate: (current) =>
      current === null
        ? { nextDoc: snapshot, shouldWrite: true, result: undefined }
        : { nextDoc: current, shouldWrite: false, result: undefined },
  });
}

type SnapshotUsageCheck =
  | { readonly kind: "unused" }
  | { readonly kind: "referenced" }
  | { readonly kind: "unverified"; readonly reason: string };

async function checkSnapshotUsageInOtherGroups(
  herdrClient: HerdrClientPort,
  excludedGroupId: WorkGroupDocGroupId,
  configVersion: string,
  logger: Pick<ServerLogger, "warn">,
): Promise<SnapshotUsageCheck> {
  let groups: readonly WorkGroupDocGroupId[];
  try {
    const indexDoc = await readDocOrNull(herdrClient, WORK_GROUPS_INDEX_DOC_NAME, (raw) =>
      WorkGroupIndexDocSchema.parse(raw),
    );
    groups = indexDoc.value?.groups ?? [];
  } catch (err: unknown) {
    logger.warn("work_group_snapshot_gc_index_read_failed", {
      configVersion,
      error: err instanceof Error ? err.message : String(err),
    });
    return { kind: "unverified", reason: "index_read_failed" };
  }
  for (const otherGroupId of groups) {
    if (otherGroupId === excludedGroupId) continue;
    try {
      const otherDoc = await readDocOrNull(herdrClient, workGroupTicketTablesDocName(otherGroupId), parseTicketTablesDoc);
      if (otherDoc.value !== null && Object.values(otherDoc.value.tickets).includes(configVersion)) {
        return { kind: "referenced" };
      }
    } catch (err: unknown) {
      logger.warn("work_group_snapshot_gc_peer_read_failed", {
        groupId: otherGroupId,
        configVersion,
        error: err instanceof Error ? err.message : String(err),
      });
      return { kind: "unverified", reason: "peer_read_failed" };
    }
  }
  return { kind: "unused" };
}

/** 带着先前读到的版本号写 null；撞了冲突就放弃，不重读重写。 */
async function deleteDocAtVersionOnce(
  herdrDispatch: HerdrDispatchPort,
  docName: HerdrDocName,
  version: number,
): Promise<void> {
  if (herdrDispatch.setDoc === undefined) {
    throw new DocBackendUnavailableError("herdrDispatch.setDoc is not configured");
  }
  try {
    await herdrDispatch.setDoc({ name: docName, value: null, version });
  } catch (err: unknown) {
    if (isConflictError(err)) return;
    throw err;
  }
}

async function deleteSnapshotIfUnused(params: {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly groupId: WorkGroupDocGroupId;
  readonly configVersion: string;
  readonly logger: Pick<ServerLogger, "warn">;
}): Promise<void> {
  const docName = workGroupConfigSnapshotDocName(params.configVersion);
  const snapDoc = await readDocOrNull(params.herdrClient, docName, parsePinnedTablesDoc);
  if (snapDoc.value === null) return;
  const usage = await checkSnapshotUsageInOtherGroups(
    params.herdrClient,
    params.groupId,
    params.configVersion,
    params.logger,
  );
  if (usage.kind !== "unused") return;
  await deleteDocAtVersionOnce(params.herdrDispatch, docName, snapDoc.version);
}

/** 解散时删 `owp-<组号>`，并清理它引用过、且别的组 `owp` 都没再引用的 `owc` 快照。 */
export async function deleteTicketTablesAndUnusedSnapshots(params: {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly groupId: WorkGroupDocGroupId;
  readonly startConfigVersion: string;
  readonly logger: Pick<ServerLogger, "warn">;
}): Promise<void> {
  const ticketDoc = await readDocOrNull(
    params.herdrClient,
    workGroupTicketTablesDocName(params.groupId),
    parseTicketTablesDoc,
  );
  const referenced = ticketDoc.value !== null
    ? [...new Set(Object.values(ticketDoc.value.tickets))].filter((ver) => ver !== params.startConfigVersion)
    : [];
  if (ticketDoc.value !== null) {
    await casUpdateDoc<WorkGroupTicketTablesDoc, undefined>({
      herdrClient: params.herdrClient,
      herdrDispatch: params.herdrDispatch,
      docName: workGroupTicketTablesDocName(params.groupId),
      parseDoc: parseTicketTablesDoc,
      mutate: (current) => ({ nextDoc: null, shouldWrite: current !== null, result: undefined }),
    });
  }
  for (const configVersion of referenced) {
    await deleteSnapshotIfUnused({
      herdrClient: params.herdrClient,
      herdrDispatch: params.herdrDispatch,
      groupId: params.groupId,
      configVersion,
      logger: params.logger,
    });
  }
}
