import {
  AgentIdSchema,
  type AgentId,
  type WorkGroupDocGroupId,
  type WorkGroupMemberRecord,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { AuthService } from "./auth-service.ts";
import { failureCode } from "./work-group-device-check-shims.ts";
import { cleanupPersistedMemberAssets } from "./work-group-orphan-cleanup.ts";
import type { WorkGroupQuoteSync } from "./work-group-quote-sync.ts";
import type { QuoteSyncOutcome } from "./work-group-quote-sync-remote.ts";
import { removeStagedRoleDir } from "./work-group-staging.ts";
import {
  resolveTerminalRef,
  sameTerminalRef,
  type MachineLookupContext,
} from "./work-group-terminal-address.ts";

export interface TrackedSpawnedRole {
  readonly groupId: WorkGroupDocGroupId | null;
  readonly agentId: AgentId;
  readonly terminalId: string;
  readonly address: string;
  readonly hcMachineName: string;
  readonly isLocal: boolean;
  readonly dirPath: string;
}

export interface WorkGroupCleanupDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch?: HerdrDispatchPort;
  readonly authService?: AuthService;
  readonly logger: ServerLogger;
}

export class WorkGroupCleanupTracker {
  private readonly deps: WorkGroupCleanupDeps;
  private readonly entries = new Map<AgentId, TrackedSpawnedRole>();

  constructor(deps: WorkGroupCleanupDeps) {
    this.deps = deps;
  }

  track(entry: TrackedSpawnedRole): void {
    this.entries.set(entry.agentId, entry);
  }

  untrack(agentId: AgentId): void {
    this.entries.delete(agentId);
  }

  snapshotTrackedEntries(): ReadonlySet<TrackedSpawnedRole> {
    return new Set(this.entries.values());
  }

  private async executeCleanup(entry: TrackedSpawnedRole): Promise<void> {
    this.entries.delete(entry.agentId);
    this.deps.authService?.revokeCredentialsForAgent(entry.agentId);
    try {
      await removeStagedRoleDir(
        this.deps.herdrClient,
        entry.hcMachineName,
        entry.isLocal,
        entry.dirPath,
      );
    } catch (err: unknown) {
      this.deps.logger.warn("work_group_role_dir_cleanup_failed", {
        agentId: entry.agentId,
        machine: entry.hcMachineName,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async cleanupTerminalRef(
    terminalRef: string,
    machineCtx: MachineLookupContext,
  ): Promise<void> {
    const matched: TrackedSpawnedRole[] = [];
    for (const entry of this.entries.values()) {
      if (
        sameTerminalRef(entry.address, terminalRef, machineCtx) ||
        sameTerminalRef(entry.terminalId, terminalRef, machineCtx)
      ) {
        matched.push(entry);
      }
    }
    for (const entry of matched) {
      await this.executeCleanup(entry);
    }
    const resolved = resolveTerminalRef(terminalRef, machineCtx);
    const parsedAgentId = AgentIdSchema.safeParse(resolved.terminalId);
    if (parsedAgentId.success) {
      this.deps.authService?.revokeCredentialsForAgent(parsedAgentId.data);
    }
  }

  private async cleanupPersistedGroupMembers(
    groupId: WorkGroupDocGroupId,
    persistedMembers: readonly WorkGroupMemberRecord[],
    cleanedAgentIds: ReadonlySet<AgentId>,
    machineCtx: MachineLookupContext,
  ): Promise<void> {
    if (this.deps.herdrDispatch === undefined) return;
    const orphanDeps = {
      herdrClient: this.deps.herdrClient,
      herdrDispatch: this.deps.herdrDispatch,
      ...(this.deps.authService !== undefined ? { authService: this.deps.authService } : {}),
      logger: this.deps.logger,
    };
    for (const member of persistedMembers) {
      if (member.agentId !== undefined && cleanedAgentIds.has(member.agentId)) continue;
      if (member.agentId === undefined && member.stagedDir === undefined) continue;
      await cleanupPersistedMemberAssets({
        deps: orphanDeps,
        groupId,
        member,
        machineCtx,
        clearRosterStagedDir: false,
      });
    }
  }

  private collectGroupEntries(
    groupId: WorkGroupDocGroupId,
    memberRefs: readonly string[],
    machineCtx: MachineLookupContext,
  ): TrackedSpawnedRole[] {
    const matched: TrackedSpawnedRole[] = [];
    for (const entry of this.entries.values()) {
      const inGroup =
        (entry.groupId !== null && entry.groupId === groupId) ||
        memberRefs.some(
          (ref) =>
            sameTerminalRef(entry.address, ref, machineCtx) ||
            sameTerminalRef(entry.terminalId, ref, machineCtx),
        );
      if (inGroup) matched.push(entry);
    }
    return matched;
  }

  async cleanupGroup(
    groupId: WorkGroupDocGroupId,
    memberRefs: readonly string[],
    machineCtx: MachineLookupContext,
    persistedMembers: readonly WorkGroupMemberRecord[] = [],
  ): Promise<void> {
    const cleanedAgentIds = new Set<AgentId>();
    for (const entry of this.collectGroupEntries(groupId, memberRefs, machineCtx)) {
      cleanedAgentIds.add(entry.agentId);
      await this.executeCleanup(entry);
    }
    await this.cleanupPersistedGroupMembers(groupId, persistedMembers, cleanedAgentIds, machineCtx);
    for (const ref of memberRefs) {
      const resolved = resolveTerminalRef(ref, machineCtx);
      const parsedAgentId = AgentIdSchema.safeParse(resolved.terminalId);
      if (parsedAgentId.success) {
        this.deps.authService?.revokeCredentialsForAgent(parsedAgentId.data);
      }
    }
  }

  async reconcileLiveTerminals(
    terminals: readonly HerdrTerminal[],
    strictMachineCtx: MachineLookupContext,
    eligibleEntries?: ReadonlySet<TrackedSpawnedRole>,
  ): Promise<void> {
    if (this.entries.size === 0) return;
    if (eligibleEntries !== undefined && eligibleEntries.size === 0) return;
    const byAddress = new Map(terminals.map((t) => [t.address, t]));
    const exited: TrackedSpawnedRole[] = [];
    for (const entry of this.entries.values()) {
      if (eligibleEntries !== undefined && !eligibleEntries.has(entry)) continue;
      const resolved = resolveTerminalRef(entry.terminalId, strictMachineCtx);
      if (resolved.isOffline) continue;
      const live = byAddress.get(resolved.address) ?? byAddress.get(entry.address);
      if (live === undefined || live.state === "finished") {
        exited.push(entry);
      }
    }
    for (const entry of exited) {
      await this.executeCleanup(entry);
    }
  }
}

function logQuoteSnapshotFailure(logger: ServerLogger, machine: string, reason: string): QuoteSyncOutcome {
  logger.warn("work_group_quote_snapshot_remove_failed", { machine, reason });
  return { ok: false, reason };
}

export async function removeMachineQuoteSnapshotWithLog(
  quoteSync: WorkGroupQuoteSync | undefined,
  logger: ServerLogger,
  machine: string,
): Promise<QuoteSyncOutcome> {
  if (quoteSync === undefined) return logQuoteSnapshotFailure(logger, machine, "Quote snapshot sync service is unavailable");
  try {
    const outcome = await quoteSync.removeMachineQuoteSnapshot(machine);
    return outcome.ok ? outcome : logQuoteSnapshotFailure(logger, machine, outcome.reason);
  } catch (err: unknown) {
    return logQuoteSnapshotFailure(logger, machine, `Quote snapshot removal failed (${failureCode(err)})`);
  }
}
