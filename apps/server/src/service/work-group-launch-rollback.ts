import { LOCAL_MACHINE_CODE, type AgentId } from "@orca-board/contract";
import { exitDetail, failureCode } from "../adapters/failure-code.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { AuthService } from "./auth-service.ts";
import type { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { stopMemberTerminal } from "./work-group-roster-ops.ts";
import type { StagedRoleAssets } from "./work-group-staging.ts";
import { SHORT_GIT_TIMEOUT_SECONDS, buildExecParams } from "./work-group-worktree-helpers.ts";
import { roleDirsToRemove } from "./work-groups/command-sandbox/output-dir.ts";

/** What a launch on the master machine has set up so far. */
export interface LaunchedRoleRollbackState {
  staged: StagedRoleAssets | null;
  hcMachineName?: string;
  terminalAddress: string | null;
  agentId: AgentId | null;
  credentialRegistered: boolean;
  tracked: boolean;
  docsCreated?: boolean;
}

interface LaunchRollbackDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly authService?: AuthService;
  readonly cleanupTracker: WorkGroupCleanupTracker;
  readonly logger: ServerLogger;
}

/** Runs one part of a rollback. A part that fails is logged and named as left behind, and the rest still runs. */
export async function runSafeRollback(logger: ServerLogger, event: string, what: string, fn: () => Promise<void> | void): Promise<readonly string[]> {
  try {
    await fn();
    return [];
  } catch (err: unknown) {
    logger.warn(event, { reason: failureCode(err) });
    return [what];
  }
}

async function removeRoleDir(client: HerdrClientPort, staged: StagedRoleAssets, hcMachineName: string = LOCAL_MACHINE_CODE): Promise<void> {
  for (const path of staged.outputDirPath === undefined ? [staged.dirPath] : roleDirsToRemove(staged.dirPath)) {
    const res = await client.execOnMachine(buildExecParams(hcMachineName, ["rm", "-rf", "--", path], SHORT_GIT_TIMEOUT_SECONDS));
    if (res.timed_out || res.code !== 0) throw new Error(`rm ended with ${exitDetail(res)}`);
  }
}

/** Returns what is left behind, in fixed words. The terminal is not named: whoever reports the failure looks for itself. */
export async function rollbackLaunchedRole(deps: LaunchRollbackDeps, prefix: string, state: LaunchedRoleRollbackState): Promise<readonly string[]> {
  const { terminalAddress, agentId, staged } = state;
  const leftovers: string[] = [];
  if (terminalAddress !== null) {
    await runSafeRollback(deps.logger, `${prefix}_terminal_failed`, "terminal", () => stopMemberTerminal(deps.herdrDispatch, terminalAddress));
  }
  if (state.credentialRegistered && agentId !== null) {
    leftovers.push(...await runSafeRollback(deps.logger, `${prefix}_cred_failed`, "credential", () => { deps.authService?.revokeCredentialsForAgent(agentId); }));
  }
  if (state.tracked && agentId !== null) deps.cleanupTracker.untrack(agentId);
  if (staged !== null) {
    leftovers.push(...await runSafeRollback(deps.logger, `${prefix}_dir_failed`, "role directory", () => removeRoleDir(deps.herdrClient, staged, state.hcMachineName)));
  }
  return leftovers;
}
