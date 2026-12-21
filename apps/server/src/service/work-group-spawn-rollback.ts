import { randomBytes } from "node:crypto";
import {
  LIAISON_ROLE_ID,
  LOCAL_MACHINE_CODE,
  LiaisonRoleIdentitySchema,
  WorkGroupRoleIdentitySchema,
  type AgentId,
  type RoleIdentity,
  type SpawnWorkGroupInput,
  type SpawnWorkGroupWorktreeInput,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { WorkGroupServiceError } from "./work-group-access.ts";
import { stopMemberTerminal } from "./work-group-roster-ops.ts";
import { releaseGroupHoldersInDoc } from "./work-group-slots.ts";
import type { ValidatedRoleAndTarget } from "./work-group-spawn-checks.ts";
import type { SlotReservationSpec, SpawnWorkGroupDeps } from "./work-group-spawn-helpers.ts";
import { removeStagedRoleDir, type StagedRoleAssets } from "./work-group-staging.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";
import { cleanupWorkGroupWorktree } from "./work-group-worktree.ts";

export interface SpawnRollbackState {
  staged: StagedRoleAssets | null;
  terminalAddress: string | null;
  terminalId: string | null;
  agentId: AgentId | null;
  credentialRegistered: boolean;
  trackedInCleanup: boolean;
  worktreeCreated: boolean;
}

export function emptyRollbackState(worktreeCreated: boolean): SpawnRollbackState {
  return {
    staged: null,
    terminalAddress: null,
    terminalId: null,
    agentId: null,
    credentialRegistered: false,
    trackedInCleanup: false,
    worktreeCreated,
  };
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

function isReachableHttpsUrl(rawUrl: string): boolean {
  if (!URL.canParse(rawUrl)) return false;
  const parsed = new URL(rawUrl);
  return parsed.protocol === "https:" && parsed.hostname.length > 0 && !isLoopbackHostname(parsed.hostname);
}

export function resolveSpawnBackendUrl(
  deps: SpawnWorkGroupDeps,
  isLocal: boolean,
): { readonly ok: true; readonly url: string } | WorkGroupServiceError {
  if (isLocal) {
    const localUrl = deps.getApiBaseUrl();
    if (localUrl.length === 0) {
      return { ok: false, code: "BACKEND_UNAVAILABLE", message: "Master local API URL is unavailable" };
    }
    return { ok: true, url: localUrl };
  }
  const remoteUrl = deps.getRemoteApiBaseUrl?.() ?? null;
  if (remoteUrl !== null && isReachableHttpsUrl(remoteUrl)) {
    return { ok: true, url: remoteUrl };
  }
  if (deps.allowInsecureRemoteSpawnUrl === true) {
    const fallbackUrl = deps.getApiBaseUrl();
    if (fallbackUrl.length > 0) return { ok: true, url: fallbackUrl };
  }
  return {
    ok: false,
    code: "INVALID_INPUT",
    field: "machine",
    message:
      "Remote work group spawn requires a reachable HTTPS master API URL (e.g. Tailscale HTTPS). Configure Tailscale Serve/HTTPS before spawning roles on remote machines.",
  };
}

export function buildAndValidateSpawnIdentity(params: {
  readonly input: SpawnWorkGroupInput;
  readonly roster: WorkGroupRosterDoc;
  readonly validated: ValidatedRoleAndTarget;
}): { readonly ok: true; readonly identity: RoleIdentity } | WorkGroupServiceError {
  const { role, target } = params.validated;
  const roleInstanceId = `rol:${randomBytes(6).toString("hex")}`;
  const isLiaison = role.id === LIAISON_ROLE_ID;
  const raw = isLiaison
    ? {
        kind: "role" as const,
        role: LIAISON_ROLE_ID,
        machineCode: target.machineCode,
        projectId: params.roster.projectId,
        workGroupId: null,
        issueNumber: null,
        roleInstanceId,
      }
    : {
        kind: "role" as const,
        role: role.id,
        machineCode: target.machineCode,
        projectId: params.roster.projectId,
        workGroupId: `${LOCAL_MACHINE_CODE}:${params.input.groupId}`,
        issueNumber: params.input.ticket ?? params.roster.issueNumber,
        roleInstanceId,
      };
  const parsed = isLiaison
    ? LiaisonRoleIdentitySchema.safeParse(raw)
    : WorkGroupRoleIdentitySchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => issue.message).join("; ");
    return {
      ok: false,
      code: "INVALID_INPUT",
      field: "machine",
      message: `Role identity rejected for "${role.id}" on machine "${target.hcMachineName}" (project "${params.roster.projectId}"): ${detail}`,
    };
  }
  return { ok: true, identity: parsed.data };
}

function logRollbackWarn(deps: SpawnWorkGroupDeps, event: string, err: unknown): void {
  deps.logger.warn(event, { error: err instanceof Error ? err.message : String(err) });
}

async function runRollbackStep(
  deps: SpawnWorkGroupDeps,
  event: string,
  fn: () => Promise<void> | void,
): Promise<void> {
  try {
    await fn();
  } catch (err: unknown) {
    logRollbackWarn(deps, event, err);
  }
}

export async function rollbackFailedSpawn(params: {
  readonly deps: SpawnWorkGroupDeps;
  readonly validated: ValidatedRoleAndTarget;
  readonly worktree?: SpawnWorkGroupWorktreeInput;
  readonly state: SpawnRollbackState;
  readonly slotSpecs: readonly SlotReservationSpec[];
  readonly pendingHolder: string;
  readonly machineCtx: MachineLookupContext;
}): Promise<void> {
  const { deps, state, validated } = params;
  const { target } = validated;
  if (state.terminalAddress !== null) {
    const address = state.terminalAddress;
    deps.accountRuntime?.registry.releaseAddress(address);
    await runRollbackStep(deps, "work_group_spawn_rollback_terminal_failed", () => stopMemberTerminal(deps.herdrDispatch, address));
  }
  if (state.credentialRegistered && state.agentId !== null) {
    const agentId = state.agentId;
    await runRollbackStep(deps, "work_group_spawn_rollback_credential_failed", () => {
      deps.authService?.revokeCredentialsForAgent(agentId);
    });
  }
  if (state.trackedInCleanup && state.agentId !== null) {
    deps.cleanupTracker.untrack(state.agentId);
  }
  if (state.staged !== null) {
    const dirPath = state.staged.dirPath;
    await runRollbackStep(deps, "work_group_spawn_rollback_dir_failed", () =>
      removeStagedRoleDir(deps.herdrClient, target.hcMachineName, target.isLocal, dirPath),
    );
  }
  if (params.slotSpecs.length > 0) {
    const holders = [
      params.pendingHolder,
      ...(state.terminalId !== null ? [state.terminalId] : []),
      ...(state.terminalAddress !== null ? [state.terminalAddress] : []),
    ];
    await runRollbackStep(deps, "work_group_spawn_rollback_slots_failed", async () => {
      await releaseGroupHoldersInDoc({ herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch }, holders, params.machineCtx);
    });
  }
  if (state.worktreeCreated && params.worktree !== undefined) {
    const wt = params.worktree;
    await runRollbackStep(deps, "work_group_spawn_rollback_worktree_failed", async () => {
      await cleanupWorkGroupWorktree(
        { client: deps.herdrClient, dispatch: deps.herdrDispatch },
        { machine: target.hcMachineName, repoPath: wt.repoPath, worktreePath: wt.worktreePath, force: false },
      );
    });
  }
}
