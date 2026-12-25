import {
  LIAISON_ROLE_ID,
  LOCAL_MACHINE_CODE,
  WorkGroupDocGroupIdSchema,
  WorkGroupRosterDocSchema,
  workGroupRosterDocName,
  type Identity,
  type RoleEntry,
  type WorkGroupDocGroupId,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import { readTicketTables } from "./work-group-ticket-tables.ts";
import {
  buildMachineLookupFromViews,
  resolveTerminalRef,
  sameTerminalRef,
  type MachineLookupContext,
  type ResolvedTerminalRef,
} from "./work-group-terminal-address.ts";

export type WorkGroupServiceError =
  | { readonly ok: false; readonly code: "INVALID_INPUT"; readonly field?: string; readonly message?: string }
  | { readonly ok: false; readonly code: "FORBIDDEN"; readonly identity: Identity["kind"]; readonly procedure: string }
  | { readonly ok: false; readonly code: "BACKEND_UNAVAILABLE"; readonly message?: string; readonly explained?: boolean };

export type WorkGroupResult<T> = { readonly ok: true; readonly output: T } | WorkGroupServiceError;

export function forbiddenError(identity: Identity, procedure: string): WorkGroupServiceError {
  return { ok: false, code: "FORBIDDEN", identity: identity.kind, procedure };
}

export function extractCallerDocGroupId(identity: Identity): WorkGroupDocGroupId | null {
  if (identity.kind !== "role" || identity.workGroupId === null) return null;
  const colonIdx = identity.workGroupId.indexOf(":");
  const raw = colonIdx >= 0 ? identity.workGroupId.slice(colonIdx + 1) : identity.workGroupId;
  const parsed = WorkGroupDocGroupIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function canRoleSpawnChildren(roleId: string, roles: readonly RoleEntry[]): boolean {
  return roles.some((role) => role.id === roleId && role.canSpawnChildren);
}

export function checkStartWorkGroupAccess(
  identity: Identity,
  projectId: string,
  roles: readonly RoleEntry[],
): WorkGroupServiceError | null {
  if (identity.kind === "owner") return null;
  if (
    identity.kind === "role" &&
    identity.projectId === projectId &&
    (identity.role === LIAISON_ROLE_ID || canRoleSpawnChildren(identity.role, roles))
  ) {
    return null;
  }
  return forbiddenError(identity, "workGroups.start");
}

export function checkGroupAccess(
  identity: Identity,
  groupId: WorkGroupDocGroupId,
  procedure: string,
): WorkGroupServiceError | null {
  if (identity.kind === "owner") return null;
  const callerGroupId = extractCallerDocGroupId(identity);
  if (callerGroupId !== null && callerGroupId === groupId) return null;
  return forbiddenError(identity, procedure);
}

function checkSpawnerGroupAccess(
  identity: Identity,
  groupId: WorkGroupDocGroupId,
  roles: readonly RoleEntry[],
  procedure: string,
): WorkGroupServiceError | null {
  if (identity.kind === "owner") return null;
  if (
    identity.kind === "role" &&
    extractCallerDocGroupId(identity) === groupId &&
    canRoleSpawnChildren(identity.role, roles)
  ) {
    return null;
  }
  return forbiddenError(identity, procedure);
}

export function checkDisbandWorkGroupAccess(
  identity: Identity,
  groupId: WorkGroupDocGroupId,
  roles: readonly RoleEntry[],
): WorkGroupServiceError | null {
  return checkSpawnerGroupAccess(identity, groupId, roles, "workGroups.disband");
}

export function checkMergeWorkGroupAccess(
  identity: Identity,
  groupId: WorkGroupDocGroupId,
  roles: readonly RoleEntry[],
): WorkGroupServiceError | null {
  return checkSpawnerGroupAccess(identity, groupId, roles, "workGroups.merge");
}

export function checkSetWorkGroupQueueAccess(
  identity: Identity,
  groupId: WorkGroupDocGroupId,
  roles: readonly RoleEntry[],
): WorkGroupServiceError | null {
  if (identity.kind === "owner") return null;
  if (
    identity.kind === "role" &&
    extractCallerDocGroupId(identity) === groupId &&
    (identity.role === LIAISON_ROLE_ID || canRoleSpawnChildren(identity.role, roles))
  ) {
    return null;
  }
  return forbiddenError(identity, "workGroups.setQueue");
}

export async function readEffectiveGroupRoles(
  herdrClient: HerdrClientPort,
  groupId: WorkGroupDocGroupId,
  fallbackRoles: readonly RoleEntry[],
): Promise<readonly RoleEntry[]> {
  const rosterDoc = await readDocOrNull(herdrClient, workGroupRosterDocName(groupId), (raw) =>
    WorkGroupRosterDocSchema.parse(raw),
  );
  if (rosterDoc.value === null) return fallbackRoles;
  const tables = await readTicketTables(herdrClient, rosterDoc.value, rosterDoc.value.issueNumber, {
    roles: fallbackRoles,
    aiPrograms: [],
    workflow: [],
  });
  return tables.roles;
}

export function checkSpawnWorkGroupAccess(
  identity: Identity,
  groupId: WorkGroupDocGroupId,
  roles: readonly RoleEntry[],
): WorkGroupServiceError | null {
  return checkSpawnerGroupAccess(identity, groupId, roles, "workGroups.spawn");
}

function checkFirstLayerWorkGroupAccess(
  identity: Identity,
  roles: readonly RoleEntry[],
  procedure: string,
): WorkGroupServiceError | null {
  if (identity.kind === "owner") return null;
  if (
    identity.kind === "role" &&
    (identity.role === LIAISON_ROLE_ID || canRoleSpawnChildren(identity.role, roles))
  ) {
    return null;
  }
  return forbiddenError(identity, procedure);
}

export function checkDeviceWorkGroupAccess(
  identity: Identity,
  roles: readonly RoleEntry[],
): WorkGroupServiceError | null {
  return checkFirstLayerWorkGroupAccess(identity, roles, "workGroups.checkDevice");
}

export function checkWaitAllWorkGroupsAccess(
  identity: Identity,
  roles: readonly RoleEntry[],
): WorkGroupServiceError | null {
  return checkFirstLayerWorkGroupAccess(identity, roles, "workGroups.waitAll");
}

export function resolvePermittedWaitAllGroupIds(
  identity: Identity,
  rosters: readonly WorkGroupRosterDoc[],
): ReadonlySet<WorkGroupDocGroupId> | null {
  if (identity.kind === "owner") return null;
  if (identity.kind !== "role") return new Set();
  const boundGroupId = extractCallerDocGroupId(identity);
  if (boundGroupId !== null) return new Set([boundGroupId]);
  return new Set(
    rosters
      .filter((roster) => roster.projectId === identity.projectId)
      .map((roster) => roster.groupId),
  );
}

export function checkForceReleaseAccess(
  identity: Identity,
  roles: readonly RoleEntry[],
): WorkGroupServiceError | null {
  if (identity.kind === "owner") return null;
  if (identity.kind === "role" && canRoleSpawnChildren(identity.role, roles)) return null;
  return forbiddenError(identity, "slots.release");
}

export function isValidMasterLeadTerminal(
  leadTerminalId: string,
  terminals: readonly HerdrTerminal[],
  machineCtx: MachineLookupContext,
): boolean {
  const resolved = resolveTerminalRef(leadTerminalId, machineCtx);
  if (!resolved.terminalId.startsWith(`${LOCAL_MACHINE_CODE}:`)) return false;
  return terminals.some((t) => t.address === resolved.address);
}

export function isReportFromGroupMember(
  roster: WorkGroupRosterDoc,
  fromResolved: ResolvedTerminalRef,
  terminals: readonly HerdrTerminal[],
  machineCtx: MachineLookupContext,
): boolean {
  if (
    sameTerminalRef(roster.leadTerminalId, fromResolved.terminalId, machineCtx) ||
    sameTerminalRef(roster.leadTerminalId, fromResolved.address, machineCtx)
  ) {
    return true;
  }
  const inRoster = roster.members.some(
    (m) =>
      sameTerminalRef(m.terminalId, fromResolved.terminalId, machineCtx) ||
      sameTerminalRef(m.address, fromResolved.address, machineCtx),
  );
  if (inRoster) return true;
  return terminals.some(
    (t) =>
      t.labels["group"] === roster.groupId &&
      sameTerminalRef(t.address, fromResolved.address, machineCtx),
  );
}

export async function isCallerGroupHolder(params: {
  readonly identity: Identity;
  readonly holder: string;
  readonly herdrClient: HerdrClientPort;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly nowIso: string;
}): Promise<boolean> {
  if (params.identity.kind === "owner") return true;
  const groupId = extractCallerDocGroupId(params.identity);
  if (groupId === null) return false;
  const [rosterDoc, listed] = await Promise.all([
    readDocOrNull(params.herdrClient, workGroupRosterDocName(groupId), (raw) =>
      WorkGroupRosterDocSchema.parse(raw),
    ),
    params.herdrClient.listTerminals(true),
  ]);
  if (rosterDoc.value === null) return false;
  const machineCtx = buildMachineLookupFromViews({
    boardService: params.boardService,
    store: params.store,
    machines: listed.machines,
    nowIso: params.nowIso,
  });
  const roster = rosterDoc.value;
  if (sameTerminalRef(params.holder, roster.leadTerminalId, machineCtx)) return true;
  const inRoster = roster.members.some(
    (m) =>
      sameTerminalRef(params.holder, m.terminalId, machineCtx) ||
      sameTerminalRef(params.holder, m.address, machineCtx),
  );
  if (inRoster) return true;
  return listed.terminals.some(
    (t) =>
      t.labels["group"] === groupId &&
      sameTerminalRef(params.holder, t.address, machineCtx),
  );
}
