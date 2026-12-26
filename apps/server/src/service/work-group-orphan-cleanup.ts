import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  MachineCodeSchema,
  WORK_GROUPS_INDEX_DOC_NAME,
  WorkGroupIndexDocSchema,
  WorkGroupRosterDocSchema,
  workGroupRosterDocName,
  type AgentId,
  type WorkGroupDocGroupId,
  type WorkGroupMemberRecord,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { AuthService } from "./auth-service.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import { clearMemberStagedDirInRoster } from "./work-group-roster-ops.ts";
import { removeStagedRoleDir } from "./work-group-staging.ts";
import {
  resolveTerminalRef,
  type MachineLookupContext,
} from "./work-group-terminal-address.ts";

export interface OrphanCleanupDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly authService?: AuthService;
  readonly logger: ServerLogger;
}

export interface ReadableWorkGroupRosters {
  readonly rosters: readonly WorkGroupRosterDoc[];
  readonly hasCorrupt: boolean;
}

async function readWorkGroupRosters(
  herdrClient: HerdrClientPort,
  skipCorrupt: boolean,
  logger?: Pick<ServerLogger, "warn">,
): Promise<ReadableWorkGroupRosters> {
  const indexDoc = await readDocOrNull(
    herdrClient,
    WORK_GROUPS_INDEX_DOC_NAME,
    (raw) => WorkGroupIndexDocSchema.safeParse(raw),
  );
  if (indexDoc.value !== null && !indexDoc.value.success) {
    if (!skipCorrupt) throw new Error(`Invalid work-group index doc: ${indexDoc.value.error.message}`);
    logger?.warn("work_group_index_corrupt_skipped", { error: indexDoc.value.error.message });
    return { rosters: [], hasCorrupt: true };
  }
  const groupIds = indexDoc.value?.data.groups ?? [];
  if (groupIds.length === 0) return { rosters: [], hasCorrupt: false };
  const rosters: WorkGroupRosterDoc[] = [];
  let hasCorrupt = false;
  for (const groupId of groupIds) {
    const doc = await readDocOrNull(
      herdrClient,
      workGroupRosterDocName(groupId),
      (raw) => WorkGroupRosterDocSchema.safeParse(raw),
    );
    if (doc.value === null) continue;
    if (!doc.value.success) {
      if (!skipCorrupt) throw new Error(`Invalid work-group roster doc for ${groupId}: ${doc.value.error.message}`);
      logger?.warn("work_group_roster_corrupt_skipped", { groupId, error: doc.value.error.message });
      hasCorrupt = true;
      continue;
    }
    rosters.push(doc.value.data);
  }
  return { rosters, hasCorrupt };
}

export async function readAllWorkGroupRosters(
  herdrClient: HerdrClientPort,
): Promise<readonly WorkGroupRosterDoc[]> {
  return (await readWorkGroupRosters(herdrClient, false)).rosters;
}

export function readReadableWorkGroupRosters(
  herdrClient: HerdrClientPort,
  logger?: Pick<ServerLogger, "warn">,
): Promise<ReadableWorkGroupRosters> {
  return readWorkGroupRosters(herdrClient, true, logger);
}

function resolveMemberMachine(
  member: WorkGroupMemberRecord,
  machineCtx: MachineLookupContext,
): { readonly hcMachineName: string; readonly isLocal: boolean } | null {
  const ref = member.agentId ?? member.terminalId;
  const colonIdx = ref.indexOf(":");
  if (colonIdx > 0) {
    const parsedCode = MachineCodeSchema.safeParse(ref.slice(0, colonIdx));
    if (parsedCode.success) {
      if (parsedCode.data === LOCAL_MACHINE_CODE) {
        return { hcMachineName: LOCAL_MACHINE_CODE, isLocal: true };
      }
      const info = machineCtx.byCode.get(parsedCode.data);
      if (info === undefined || info.state !== "connected") return null;
      return { hcMachineName: info.hcMachineName, isLocal: false };
    }
  }
  const slashIdx = member.address.indexOf("/");
  if (slashIdx > 0) {
    const name = member.address.slice(0, slashIdx);
    const info = machineCtx.byName.get(name);
    if (info === undefined || info.state !== "connected") return null;
    return { hcMachineName: info.hcMachineName, isLocal: false };
  }
  return { hcMachineName: LOCAL_MACHINE_CODE, isLocal: true };
}

function resolveMemberAgentId(
  member: WorkGroupMemberRecord,
  machineCtx: MachineLookupContext,
): AgentId | null {
  if (member.agentId !== undefined) return member.agentId;
  const resolved = resolveTerminalRef(member.terminalId, machineCtx);
  const parsed = AgentIdSchema.safeParse(resolved.terminalId);
  return parsed.success ? parsed.data : null;
}

export async function cleanupPersistedMemberAssets(params: {
  readonly deps: OrphanCleanupDeps;
  readonly groupId: WorkGroupDocGroupId;
  readonly member: WorkGroupMemberRecord;
  readonly machineCtx: MachineLookupContext;
  readonly clearRosterStagedDir: boolean;
}): Promise<void> {
  const agentId = resolveMemberAgentId(params.member, params.machineCtx);
  if (agentId !== null) {
    params.deps.authService?.revokeCredentialsForAgent(agentId);
  }
  const stagedDir = params.member.stagedDir;
  if (stagedDir === undefined) return;
  const machine = resolveMemberMachine(params.member, params.machineCtx);
  if (machine === null) return;
  try {
    await removeStagedRoleDir(
      params.deps.herdrClient,
      machine.hcMachineName,
      machine.isLocal,
      stagedDir,
    );
    if (params.clearRosterStagedDir) {
      await clearMemberStagedDirInRoster({
        herdrClient: params.deps.herdrClient,
        herdrDispatch: params.deps.herdrDispatch,
        groupId: params.groupId,
        terminalId: params.member.agentId ?? params.member.terminalId,
        machineCtx: params.machineCtx,
      });
    }
  } catch (err: unknown) {
    params.deps.logger.warn("work_group_persisted_dir_cleanup_failed", {
      groupId: params.groupId,
      agentId: agentId ?? params.member.terminalId,
      machine: machine.hcMachineName,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function isOrphanPersistedMember(
  member: WorkGroupMemberRecord,
  byAddress: ReadonlyMap<string, HerdrTerminal>,
  strictMachineCtx: MachineLookupContext,
  protectedAgentIds?: ReadonlySet<AgentId>,
): boolean {
  if (member.agentId === undefined && member.stagedDir === undefined) return false;
  if (member.agentId !== undefined && protectedAgentIds?.has(member.agentId) === true) {
    return false;
  }
  const resolved = resolveTerminalRef(member.agentId ?? member.terminalId, strictMachineCtx);
  if (resolved.isOffline) return false;
  const live = byAddress.get(resolved.address) ?? byAddress.get(member.address);
  return live === undefined || live.state === "finished";
}

export async function reconcilePersistedOrphanMembers(params: {
  readonly deps: OrphanCleanupDeps;
  readonly rosters: readonly WorkGroupRosterDoc[];
  readonly terminals: readonly HerdrTerminal[];
  readonly strictMachineCtx: MachineLookupContext;
  readonly protectedAgentIds?: ReadonlySet<AgentId>;
}): Promise<void> {
  if (params.rosters.length === 0) return;
  const byAddress = new Map(params.terminals.map((t) => [t.address, t]));
  for (const roster of params.rosters) {
    for (const member of roster.members) {
      if (!isOrphanPersistedMember(member, byAddress, params.strictMachineCtx, params.protectedAgentIds)) {
        continue;
      }
      await cleanupPersistedMemberAssets({
        deps: params.deps,
        groupId: roster.groupId,
        member,
        machineCtx: params.strictMachineCtx,
        clearRosterStagedDir: true,
      });
    }
  }
}
