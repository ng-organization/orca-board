import { randomBytes } from "node:crypto";
import {
  LIAISON_ROLE_ID,
  LOCAL_MACHINE_CODE,
  LiaisonRoleIdentitySchema,
  WorkGroupRoleIdentitySchema,
  WorkGroupRosterDocSchema,
  workGroupRosterDocName,
  type AgentId,
  type RoleIdentity,
  type SpawnWorkGroupInput,
  type SpawnWorkGroupWorktreeInput,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { WorkGroupServiceError } from "./work-group-access.ts";
import { casUpdateDoc } from "./work-group-doc-cas.ts";
import { stopMemberTerminal } from "./work-group-roster-ops.ts";
import { releaseGroupHoldersInDoc } from "./work-group-slots.ts";
import type { ValidatedRoleAndTarget } from "./work-group-spawn-checks.ts";
import type { SlotReservationSpec, SpawnWorkGroupDeps } from "./work-group-spawn-helpers.ts";
import { removeStagedRoleDir, type StagedRoleAssets } from "./work-group-staging.ts";
import { sameTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";
import { SHORT_GIT_TIMEOUT_SECONDS } from "./work-group-worktree-helpers.ts";
import { cleanupWorkGroupWorktree } from "./work-group-worktree.ts";

export interface SpawnRollbackState {
  staged: StagedRoleAssets | null;
  terminalAddress: string | null;
  terminalId: string | null;
  agentId: AgentId | null;
  credentialRegistered: boolean;
  trackedInCleanup: boolean;
  /** A roster write was at least attempted, so the member may be recorded there. */
  rosterTouched: boolean;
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
    rosterTouched: false,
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

type RollbackDeps = Pick<
  SpawnWorkGroupDeps,
  "herdrClient" | "herdrDispatch" | "authService" | "accountRuntime" | "cleanupTracker" | "logger"
>;

function logRollbackWarn(deps: Pick<RollbackDeps, "logger">, event: string, err: unknown): void {
  deps.logger.warn(event, { error: err instanceof Error ? err.message : String(err) });
}

type RollbackStepResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** Runs one undo step; a failure is logged and noted in `leftovers`, and the remaining steps still run. */
async function runRollbackStep(
  deps: Pick<RollbackDeps, "logger">,
  leftovers: string[],
  step: { readonly event: string; readonly what: string; readonly run: () => Promise<void> | void },
): Promise<RollbackStepResult> {
  try {
    await step.run();
    return { ok: true };
  } catch (err: unknown) {
    logRollbackWarn(deps, step.event, err);
    leftovers.push(step.what);
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

interface RollbackParams {
  readonly deps: RollbackDeps;
  readonly validated: Pick<ValidatedRoleAndTarget, "target">;
  /** The roster as read at the start of this spawn (under the group spawn lock). */
  readonly rosterBefore: WorkGroupRosterDoc;
  readonly worktree?: SpawnWorkGroupWorktreeInput;
  readonly state: SpawnRollbackState;
  readonly slotSpecs: readonly SlotReservationSpec[];
  readonly pendingHolder: string;
  readonly machineCtx: MachineLookupContext;
}

/**
 * Deletes the branch `git worktree add -b` made for this spawn, so the same command can be retried.
 * A branch that already carries commits of its own is kept.
 */
async function deleteUnusedNewBranch(params: RollbackParams, wt: SpawnWorkGroupWorktreeInput, baseRef: string): Promise<void> {
  const git = (...args: readonly string[]) => params.deps.herdrClient.execOnMachine({
    machineName: params.validated.target.hcMachineName,
    argv: ["git", "-C", wt.repoPath, ...args],
    timeoutSeconds: SHORT_GIT_TIMEOUT_SECONDS,
  });
  const unused = await git("merge-base", "--is-ancestor", `refs/heads/${wt.branch}`, baseRef);
  if (unused.timed_out || unused.code !== 0) throw new Error(`branch "${wt.branch}" has commits of its own or could not be checked; kept`);
  const removed = await git("branch", "-D", "--", wt.branch);
  if (removed.timed_out || removed.code !== 0) throw new Error(`git branch -D ${wt.branch} failed: ${removed.stderr.toString("utf8").trim()}`);
}

/** Removes the worktree and branch this spawn created; tells whether the worktree is gone. */
async function removeCreatedWorktree(params: RollbackParams, leftovers: string[]): Promise<boolean> {
  const { deps, worktree: wt } = params;
  if (!params.state.worktreeCreated || wt === undefined) return true;
  // Created moments ago by this very spawn, so whatever the stopped program left in it goes too.
  const removed = await runRollbackStep(deps, leftovers, {
    event: "work_group_spawn_rollback_worktree_failed",
    what: `worktree ${wt.worktreePath}`,
    run: async () => {
      await cleanupWorkGroupWorktree(
        { client: deps.herdrClient, dispatch: deps.herdrDispatch },
        { machine: params.validated.target.hcMachineName, repoPath: wt.repoPath, worktreePath: wt.worktreePath, force: true },
      );
    },
  });
  const { baseRef } = wt;
  // Without a base ref the branch came from the remote and can simply be checked out again.
  if (removed.ok && baseRef !== undefined) {
    await runRollbackStep(deps, leftovers, {
      event: "work_group_spawn_rollback_branch_failed",
      what: `branch ${wt.branch}`,
      run: () => deleteUnusedNewBranch(params, wt, baseRef),
    });
  }
  return removed.ok;
}

/**
 * Takes this spawn's member out of the roster. Records that existed before the spawn stay, and so does the
 * record of a directory that could not be removed: later sweeps and disband still need it to finish the job.
 */
async function removeSpawnedMemberFromRoster(
  params: RollbackParams,
  terminalId: string,
  gone: { readonly stagedDir: boolean; readonly worktree: boolean },
): Promise<void> {
  const { deps, rosterBefore, machineCtx, state, worktree } = params;
  const { machineCode } = params.validated.target;
  const isTree = (item: WorkGroupRosterDoc["worktrees"][number]): boolean =>
    worktree !== undefined && item.machineCode === machineCode && item.worktreePath === worktree.worktreePath;
  const dropTree = gone.worktree && !rosterBefore.worktrees.some(isTree);
  const isMember = (item: WorkGroupRosterDoc["members"][number]): boolean => sameTerminalRef(item.terminalId, terminalId, machineCtx);
  const previous = rosterBefore.members.filter(isMember);
  await casUpdateDoc({
    herdrClient: deps.herdrClient,
    herdrDispatch: deps.herdrDispatch,
    docName: workGroupRosterDocName(rosterBefore.groupId),
    parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null) return { nextDoc: null, shouldWrite: false, result: undefined };
      const nextDoc: WorkGroupRosterDoc = {
        ...current,
        members: [...current.members.filter((item) => !isMember(item)), ...previous],
        worktrees: dropTree ? current.worktrees.filter((item) => !isTree(item)) : current.worktrees,
        pendingCleanupDirs: gone.stagedDir
          ? current.pendingCleanupDirs.filter((item) => item.machineCode !== machineCode || item.dirPath !== state.staged?.dirPath)
          : current.pendingCleanupDirs,
      };
      return { nextDoc, shouldWrite: true, result: undefined };
    },
  });
}

async function stopSpawnedTerminal(params: RollbackParams, leftovers: string[]): Promise<void> {
  const { deps, state } = params;
  if (state.terminalAddress !== null) {
    const address = state.terminalAddress;
    deps.accountRuntime?.registry.releaseAddress(address);
    await runRollbackStep(deps, leftovers, {
      event: "work_group_spawn_rollback_terminal_failed",
      what: `terminal ${address}`,
      run: () => stopMemberTerminal(deps.herdrDispatch, address),
    });
  }
  if (state.agentId === null) return;
  const agentId = state.agentId;
  if (state.credentialRegistered) {
    await runRollbackStep(deps, leftovers, {
      event: "work_group_spawn_rollback_credential_failed",
      what: "credential",
      run: () => { deps.authService?.revokeCredentialsForAgent(agentId); },
    });
  }
  if (state.trackedInCleanup) deps.cleanupTracker.untrack(agentId);
}

/** Tells whether the role directory is gone. */
async function removeSpawnedRoleDir(params: RollbackParams, leftovers: string[]): Promise<boolean> {
  const { staged } = params.state;
  if (staged === null) return true;
  const { target } = params.validated;
  const removed = await runRollbackStep(params.deps, leftovers, {
    event: "work_group_spawn_rollback_dir_failed",
    what: `role directory ${staged.dirPath}`,
    run: () => removeStagedRoleDir(params.deps.herdrClient, target.hcMachineName, target.isLocal, staged.dirPath),
  });
  return removed.ok;
}

async function releaseSpawnedSlots(params: RollbackParams, leftovers: string[]): Promise<void> {
  const { deps, state } = params;
  if (params.slotSpecs.length === 0) return;
  const holders = [params.pendingHolder, state.terminalId, state.terminalAddress].filter((holder) => holder !== null);
  await runRollbackStep(deps, leftovers, {
    event: "work_group_spawn_rollback_slots_failed",
    what: "concurrency slots",
    run: async () => {
      await releaseGroupHoldersInDoc({ herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch }, holders, params.machineCtx);
    },
  });
}

/** Undoes everything a failed spawn set up. Returns what could not be undone (empty when all is back to before). */
export async function rollbackFailedSpawn(params: RollbackParams): Promise<readonly string[]> {
  const { deps, state } = params;
  const leftovers: string[] = [];
  await stopSpawnedTerminal(params, leftovers);
  const stagedDir = await removeSpawnedRoleDir(params, leftovers);
  await releaseSpawnedSlots(params, leftovers);
  const worktree = await removeCreatedWorktree(params, leftovers);
  const { terminalId } = state;
  if (state.rosterTouched && terminalId !== null) {
    await runRollbackStep(deps, leftovers, {
      event: "work_group_spawn_rollback_roster_failed",
      what: "roster entry",
      run: () => removeSpawnedMemberFromRoster(params, terminalId, { stagedDir, worktree }),
    });
  }
  return leftovers;
}
