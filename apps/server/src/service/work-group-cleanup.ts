import {
  AgentIdSchema,
  type AgentId,
  type WorkGroupDocGroupId,
} from "@orca-board/contract";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { AuthService } from "./auth-service.ts";
import { removeStagedRoleDir } from "./work-group-staging.ts";
import {
  resolveTerminalRef,
  sameTerminalRef,
  type MachineLookupContext,
} from "./work-group-terminal-address.ts";

export interface TrackedSpawnedRole {
  readonly groupId: WorkGroupDocGroupId;
  readonly agentId: AgentId;
  readonly terminalId: string;
  readonly address: string;
  readonly hcMachineName: string;
  readonly isLocal: boolean;
  readonly dirPath: string;
}

export interface WorkGroupCleanupDeps {
  readonly herdrClient: HerdrClientPort;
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

  async cleanupGroup(
    groupId: WorkGroupDocGroupId,
    memberRefs: readonly string[],
    machineCtx: MachineLookupContext,
  ): Promise<void> {
    const matched: TrackedSpawnedRole[] = [];
    for (const entry of this.entries.values()) {
      const inGroup =
        entry.groupId === groupId ||
        memberRefs.some(
          (ref) =>
            sameTerminalRef(entry.address, ref, machineCtx) ||
            sameTerminalRef(entry.terminalId, ref, machineCtx),
        );
      if (inGroup) {
        matched.push(entry);
      }
    }
    for (const entry of matched) {
      await this.executeCleanup(entry);
    }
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
  ): Promise<void> {
    if (this.entries.size === 0) return;
    const byAddress = new Map(terminals.map((t) => [t.address, t]));
    const exited: TrackedSpawnedRole[] = [];
    for (const entry of this.entries.values()) {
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
