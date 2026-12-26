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
import { DescribedError, exitDetail, failureReason } from "../adapters/failure-code.ts";
import type { HerdrExecResult } from "../adapters/herdr-types.ts";
import type { WorkGroupServiceError } from "./work-group-access.ts";
import { stopMemberTerminal } from "./work-group-roster-ops.ts";
import { rebindSlotHolderInDoc, releaseGroupHoldersInDoc } from "./work-group-slots.ts";
import type { ValidatedRoleAndTarget } from "./work-group-spawn-checks.ts";
import type { SlotReservationSpec, SpawnWorkGroupDeps } from "./work-group-spawn-helpers.ts";
import { removeSpawnedMemberFromRoster } from "./work-group-spawn-unregister.ts";
import { removeStagedRoleDir, type StagedRoleAssets } from "./work-group-staging.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";
import { SHORT_GIT_TIMEOUT_SECONDS, buildExecParams, shownPath } from "./work-group-worktree-helpers.ts";
import { cleanupWorkGroupWorktree } from "./work-group-worktree.ts";
import type { RecordLeftoverDir } from "./work-groups/command-sandbox/leftover-dir.ts";

export interface SpawnRollbackState {
  staged: StagedRoleAssets | null;
  terminalAddress: string | null;
  terminalId: string | null;
  agentId: AgentId | null;
  credentialRegistered: boolean;
  trackedInCleanup: boolean;
  /** An account reservation is bound to the terminal. */
  accountBound: boolean;
  /** A roster write was at least attempted, so the member may be recorded there. */
  rosterTouched: boolean;
  worktreeCreated: boolean;
  /** What the spawn was doing, to name the step when something not of our own wording is thrown. */
  step: string;
  /** Set by the rollback, for the advice given afterwards. */
  terminalStopped: boolean;
  worktreeRemoved: boolean;
}

export function emptyRollbackState(worktreeCreated: boolean): SpawnRollbackState {
  return {
    staged: null,
    terminalAddress: null,
    terminalId: null,
    agentId: null,
    credentialRegistered: false,
    trackedInCleanup: false,
    accountBound: false,
    rosterTouched: false,
    worktreeCreated,
    step: "starting the role",
    terminalStopped: false,
    worktreeRemoved: false,
  };
}

function isLoopbackHostname(hostname: string): boolean {
  return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(hostname.toLowerCase());
}

function isReachableHttpsUrl(rawUrl: string): boolean {
  if (!URL.canParse(rawUrl)) return false;
  const parsed = new URL(rawUrl);
  return parsed.protocol === "https:" && parsed.hostname.length > 0 && !isLoopbackHostname(parsed.hostname);
}

export function resolveSpawnBackendUrl(
  deps: {
    readonly getApiBaseUrl: () => string;
    readonly getRemoteApiBaseUrl?: (() => string | null) | undefined;
    readonly allowInsecureRemoteSpawnUrl?: boolean | undefined;
  },
  isLocal: boolean,
): { readonly ok: true; readonly url: string } | WorkGroupServiceError {
  if (isLocal) {
    const localUrl = deps.getApiBaseUrl();
    if (localUrl.length === 0) {
      return { ok: false, code: "BACKEND_UNAVAILABLE", message: "Master local API URL is unavailable", explained: true };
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

type RollbackDeps = Pick<SpawnWorkGroupDeps, "herdrClient" | "herdrDispatch" | "authService" | "accountRuntime" | "cleanupTracker" | "logger">;

/** Runs one undo step; a failure is logged and noted in `leftovers`, and the remaining steps still run. */
async function runRollbackStep(
  deps: Pick<RollbackDeps, "logger">,
  leftovers: string[],
  step: {
    readonly event: string;
    readonly what: string;
    readonly fields?: Readonly<Record<string, unknown>>;
    readonly run: () => Promise<void> | void;
  },
): Promise<{ readonly ok: boolean }> {
  try {
    await step.run();
    return { ok: true };
  } catch (err: unknown) {
    deps.logger.warn(step.event, { ...step.fields, reason: failureReason(err) });
    leftovers.push(step.what);
    return { ok: false };
  }
}

interface RollbackParams {
  readonly deps: RollbackDeps;
  readonly validated: Pick<ValidatedRoleAndTarget, "target">;
  /** The roster as read at the start of this spawn (under the group spawn lock). */
  readonly rosterBefore: WorkGroupRosterDoc;
  readonly worktree?: SpawnWorkGroupWorktreeInput;
  readonly recordLeftover?: RecordLeftoverDir;
  readonly hideAbsoluteWorktreePath?: boolean;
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
  const git = (...args: readonly string[]) => params.deps.herdrClient.execOnMachine(
    buildExecParams(params.validated.target.hcMachineName, ["git", "-C", wt.repoPath, ...args], SHORT_GIT_TIMEOUT_SECONDS),
  );
  const how = (res: HerdrExecResult): string => res.timed_out ? "timed out" : exitDetail(res);
  const unused = await git("merge-base", "--is-ancestor", `refs/heads/${wt.branch}`, baseRef);
  if (unused.timed_out || unused.code !== 0) throw new DescribedError(`branch "${wt.branch}" has commits of its own or could not be checked (git merge-base: ${how(unused)}); kept`);
  const removed = await git("branch", "-D", "--", wt.branch);
  if (removed.timed_out || removed.code !== 0) throw new DescribedError(`git branch -D ${wt.branch} failed: ${how(removed)}`);
}

function formatLeftoverWorktree(worktreePath: string, hideAbsolutePath: boolean): string {
  const shown = shownPath(worktreePath);
  return hideAbsolutePath && shown.startsWith("/") ? "worktree" : `worktree ${shown}`;
}

/**
 * Removes the worktree and branch this spawn created; tells whether the worktree is gone.
 * With the terminal still running they stay: the program may be writing there.
 */
async function removeCreatedWorktree(params: RollbackParams, terminalStopped: boolean, leftovers: string[]): Promise<boolean> {
  const { deps, worktree: wt } = params;
  if (!params.state.worktreeCreated || wt === undefined) return true;
  const { baseRef } = wt;
  const worktreeWhat = formatLeftoverWorktree(wt.worktreePath, params.hideAbsoluteWorktreePath === true);
  // Without a base ref the branch came from the remote and can simply be checked out again.
  const newBranch = baseRef !== undefined ? [`branch ${wt.branch}`] : [];
  if (!terminalStopped) {
    leftovers.push(worktreeWhat, ...newBranch);
    return false;
  }
  // Created moments ago by this very spawn, so whatever the stopped program left in it goes too.
  const removed = await runRollbackStep(deps, leftovers, {
    event: "work_group_spawn_rollback_worktree_failed",
    what: worktreeWhat,
    run: async () => {
      await cleanupWorkGroupWorktree(
        { client: deps.herdrClient, dispatch: deps.herdrDispatch },
        { machine: params.validated.target.hcMachineName, repoPath: wt.repoPath, worktreePath: wt.worktreePath, force: true },
      );
    },
  });
  if (!removed.ok) {
    leftovers.push(...newBranch);
  } else if (baseRef !== undefined) {
    await runRollbackStep(deps, leftovers, {
      event: "work_group_spawn_rollback_branch_failed",
      what: `branch ${wt.branch}`,
      run: () => deleteUnusedNewBranch(params, wt, baseRef),
    });
  }
  params.state.worktreeRemoved = removed.ok;
  return removed.ok;
}

/** Stops the terminal and takes back its credential; tells whether the terminal is stopped. */
async function stopSpawnedTerminal(params: RollbackParams, leftovers: string[]): Promise<boolean> {
  const { deps, state } = params;
  let stopped = true;
  if (state.terminalAddress !== null) {
    const address = state.terminalAddress;
    const step = await runRollbackStep(deps, [], {
      event: "work_group_spawn_rollback_terminal_failed",
      what: `terminal ${address}`,
      run: () => stopMemberTerminal(deps.herdrDispatch, address),
    });
    stopped = step.ok;
    if (stopped) deps.accountRuntime?.registry.releaseAddress(address);
    else if (state.accountBound) leftovers.push("account reservation");
  }
  if (state.agentId === null) return stopped;
  const agentId = state.agentId;
  if (state.credentialRegistered) {
    await runRollbackStep(deps, leftovers, {
      event: "work_group_spawn_rollback_credential_failed",
      what: "credential",
      run: () => { deps.authService?.revokeCredentialsForAgent(agentId); },
    });
  }
  if (state.trackedInCleanup) deps.cleanupTracker.untrack(agentId);
  return stopped;
}

/** Tells whether the role directory is gone. */
async function removeSpawnedRoleDir(params: RollbackParams, leftovers: string[]): Promise<boolean> {
  const { state: { staged }, validated: { target } } = params;
  if (staged === null) return true;
  const removed = await runRollbackStep(params.deps, leftovers, {
    event: "work_group_spawn_rollback_dir_failed",
    what: "role directory",
    fields: { dirPath: staged.dirPath },
    run: () => removeStagedRoleDir(
      params.deps.herdrClient, target.hcMachineName, target.isLocal, staged.dirPath, staged.outputDirPath !== undefined,
    ),
  });
  if (!removed.ok) await params.recordLeftover?.(staged.dirPath, params.state.agentId ?? undefined);
  return removed.ok;
}

/**
 * Slots of a terminal that may still be running stay taken (ADR 0026). They are moved to the terminal's own name
 * first when still under the pending one, which the next sweep would release.
 */
async function keepSpawnedSlots(params: RollbackParams, terminalRef: string, leftovers: string[]): Promise<void> {
  const { deps } = params;
  const slots = `concurrency slots ${params.slotSpecs.map((spec) => spec.scope).join(", ")}`;
  const moved = await runRollbackStep(deps, [], {
    event: "work_group_spawn_rollback_slots_rebind_failed",
    what: slots,
    run: () => rebindSlotHolderInDoc({ herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch }, params.pendingHolder, terminalRef, params.machineCtx),
  });
  leftovers.push(moved.ok ? slots : `${slots} could not be moved to that terminal and may be released while it still runs`);
}

async function settleSpawnedSlots(params: RollbackParams, terminalStopped: boolean, leftovers: string[]): Promise<void> {
  const { deps, state } = params;
  if (params.slotSpecs.length === 0) return;
  const terminalRef = state.terminalId ?? state.terminalAddress;
  if (!terminalStopped && terminalRef !== null) {
    await keepSpawnedSlots(params, terminalRef, leftovers);
    return;
  }
  const holders = [params.pendingHolder, state.terminalId, state.terminalAddress].filter((holder) => holder !== null);
  await runRollbackStep(deps, leftovers, {
    event: "work_group_spawn_rollback_slots_failed",
    what: "concurrency slots",
    run: async () => {
      await releaseGroupHoldersInDoc({ herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch }, holders, params.machineCtx);
    },
  });
}

function describeLeftovers(address: string | null, terminalStopped: boolean, leftovers: readonly string[]): string {
  const left = leftovers.length > 0 ? ` (${leftovers.join("; ")})` : "";
  if (!terminalStopped && address !== null) {
    return `Cleanup after the failed spawn was incomplete: terminal ${address} could not be stopped and may still be running; left in place${left}. Stop terminal ${address} on that machine first, then clean up and retry.`;
  }
  return leftovers.length > 0 ? `Cleanup after the failed spawn was incomplete${left}; check that machine before retrying.` : "";
}

/**
 * Undoes everything a failed spawn set up. Returns a message about what is left (empty when all is back to before).
 * When the terminal cannot be stopped its program may still be at work, so what it occupies stays: slots, account,
 * worktree, branch and roster records. Its credential, role directory and cleanup tracking go in any case.
 */
export async function rollbackFailedSpawn(params: RollbackParams): Promise<string> {
  const { deps, state } = params;
  const leftovers: string[] = [];
  const terminal = await stopSpawnedTerminal(params, leftovers);
  state.terminalStopped = terminal;
  const stagedDir = await removeSpawnedRoleDir(params, leftovers);
  await settleSpawnedSlots(params, terminal, leftovers);
  const worktree = await removeCreatedWorktree(params, terminal, leftovers);
  const { terminalId } = state;
  if (state.rosterTouched && terminalId !== null) {
    if (!terminal) leftovers.push("roster entry");
    await runRollbackStep(deps, leftovers, {
      event: "work_group_spawn_rollback_roster_failed",
      what: "roster update",
      run: () => removeSpawnedMemberFromRoster({
        herdrClient: deps.herdrClient,
        herdrDispatch: deps.herdrDispatch,
        rosterBefore: params.rosterBefore,
        machineCtx: params.machineCtx,
        machineCode: params.validated.target.machineCode,
        terminalId,
        stagedDirPath: state.staged?.dirPath,
        worktreePath: params.worktree?.worktreePath,
        gone: { terminal, stagedDir, worktree },
      }),
    });
  }
  return describeLeftovers(state.terminalAddress, terminal, leftovers);
}
