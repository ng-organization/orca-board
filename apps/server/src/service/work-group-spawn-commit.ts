import {
  LOCAL_MACHINE_CODE,
  type AccountSelectionRecord, type AgentId, type FallbackSelection, type RoleIdentity, type SpawnCommandSandbox,
  type SpawnWorkGroupInput, type SpawnWorkGroupOutput, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import { buildScopedIds, parseHerdrAddress } from "./board-helpers.ts";
import { deliverMemberFirstMessage, type MemberFirstMessageOutcome } from "./work-group-first-message.ts";
import { registerSpawnedMemberInRoster } from "./work-group-roster-ops.ts";
import { rebindSlotHolderInDoc } from "./work-group-slots.ts";
import type { SpawnPreCheckOutcome, ValidatedRoleAndTarget } from "./work-group-spawn-checks.ts";
import { SpawnDeliveryError } from "./work-group-spawn-delivery.ts";
import type { SpawnWorkGroupDeps } from "./work-group-spawn-helpers.ts";
import type { SpawnRollbackState } from "./work-group-spawn-rollback.ts";
import type { StagedRoleAssets } from "./work-group-staging.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";

export interface CommitContext {
  readonly deps: SpawnWorkGroupDeps & { readonly projectResolver?: Pick<ProjectResolverPort, "resolveProject"> };
  readonly input: SpawnWorkGroupInput;
  readonly roster: WorkGroupRosterDoc;
  readonly validated: ValidatedRoleAndTarget;
  readonly identity: RoleIdentity;
  readonly preChecks: SpawnPreCheckOutcome;
  readonly staged: StagedRoleAssets;
  readonly preparedToken: string;
  readonly pendingHolder: string;
  readonly hasSlots: boolean;
  readonly terminalAddress: string;
  readonly terminalState: "live" | "finished";
  readonly rollbackState: SpawnRollbackState;
  readonly machineCtx: MachineLookupContext;
  readonly accountSelection: AccountSelectionRecord | null;
  readonly fallbackSelection: FallbackSelection;
  readonly commandSandbox: SpawnCommandSandbox | undefined;
}

function registerAndTrackRole(params: CommitContext, agentId: AgentId, terminalId: string): void {
  const { role, target } = params.validated;
  params.deps.authService?.registerPreparedCredential({
    token: params.preparedToken,
    identity: params.identity,
    origin: "restricted_role",
    boundAgentId: agentId,
    isWorkerRole: role.toolPolicy === "worker",
  });
  params.rollbackState.credentialRegistered = true;
  params.deps.cleanupTracker.track({
    groupId: params.input.groupId,
    agentId,
    terminalId,
    address: params.terminalAddress,
    hcMachineName: target.hcMachineName,
    isLocal: target.isLocal,
    dirPath: params.staged.dirPath,
  });
  params.rollbackState.trackedInCleanup = true;
}

async function persistCommittedMember(params: CommitContext, agentId: AgentId, terminalId: string): Promise<void> {
  const { role, program, target } = params.validated;
  if (params.hasSlots) {
    params.rollbackState.step = "moving the concurrency slots to the role terminal";
    await rebindSlotHolderInDoc(
      { herdrClient: params.deps.herdrClient, herdrDispatch: params.deps.herdrDispatch },
      params.pendingHolder,
      terminalId,
      params.machineCtx,
    );
  }
  const wt = params.input.worktree;
  const issueNumber = params.input.ticket ?? params.roster.issueNumber;
  params.rollbackState.rosterTouched = true;
  params.rollbackState.step = "registering the member in the roster";
  await registerSpawnedMemberInRoster({
    herdrClient: params.deps.herdrClient,
    herdrDispatch: params.deps.herdrDispatch,
    groupId: params.input.groupId,
    member: {
      terminalId,
      address: params.terminalAddress,
      role: role.id,
      deliveredReportSeq: 0,
      aiProgram: program.id,
      model: role.model,
      ...(role.modelTier !== undefined ? { modelTier: role.modelTier } : {}),
      rootRoleId: role.rootRoleId ?? role.id,
      fallbackSelection: params.fallbackSelection,
      agentId,
      stagedDir: params.staged.dirPath,
      ...(params.preChecks.degradedToSameVendor ? { degradedToSameVendor: true } : {}),
      ...(params.accountSelection !== null ? { accountSelection: params.accountSelection } : {}),
    },
    ...(wt !== undefined ? { worktree: { machineCode: target.machineCode, branch: wt.branch, repoPath: wt.repoPath, worktreePath: wt.worktreePath, issueNumber } } : {}),
    pendingCleanupDir: { machineCode: target.machineCode, dirPath: params.staged.dirPath, agentId, issueNumber },
    machineCtx: params.machineCtx,
  });
}

async function deliverCommittedMemberPrompt(params: CommitContext): Promise<MemberFirstMessageOutcome> {
  const { program, target } = params.validated;
  if (params.input.prompt === undefined || program.mode === "gemini_app") return {};
  try {
    return await deliverMemberFirstMessage({
      herdrClient: params.deps.herdrClient,
      herdrDispatch: params.deps.herdrDispatch,
      logger: params.deps.logger,
      ...(params.deps.projectResolver !== undefined ? { projectResolver: params.deps.projectResolver } : {}),
      address: params.terminalAddress,
      prompt: params.input.prompt,
      program,
      place: {
        ...(params.input.worktree !== undefined ? { cwd: params.input.worktree.worktreePath } : {}),
        machine: target.isLocal ? LOCAL_MACHINE_CODE : target.hcMachineName,
        machineCode: target.machineCode,
        projectId: params.roster.projectId,
      },
    });
  } catch (err: unknown) {
    if (err instanceof SpawnDeliveryError) {
      params.deps.logger.warn("work_group_spawn_delivery_failed", { terminal: params.terminalAddress, reason: err.message });
    }
    throw err;
  }
}

export async function commitSpawnedRole(params: CommitContext): Promise<SpawnWorkGroupOutput> {
  const { role, program, target } = params.validated;
  const { agentId, terminalId } = buildScopedIds(target.machineCode, parseHerdrAddress(params.terminalAddress).rawLocalId);
  params.rollbackState.agentId = agentId;
  params.rollbackState.terminalId = terminalId;
  params.deps.activeSpawningAgentIds.add(agentId);
  registerAndTrackRole(params, agentId, terminalId);
  await persistCommittedMember(params, agentId, terminalId);
  params.rollbackState.step = "delivering the task";
  const delivery = await deliverCommittedMemberPrompt(params);
  if (params.terminalState === "finished") {
    await params.deps.cleanupTracker.cleanupTerminalRef(params.terminalAddress, params.machineCtx);
  }
  const warning = [params.preChecks.warning, delivery.warning].filter((text) => text !== undefined).join("; ");
  return {
    groupId: params.input.groupId,
    terminalId,
    address: params.terminalAddress,
    machine: target.isLocal ? LOCAL_MACHINE_CODE : target.hcMachineName,
    role: role.id,
    aiProgram: program.id,
    model: role.model,
    degradedToSameVendor: params.preChecks.degradedToSameVendor,
    ...(params.accountSelection !== null ? { accountSelection: params.accountSelection } : {}),
    ...(warning.length > 0 ? { warning } : {}),
    ...(params.commandSandbox !== undefined ? { commandSandbox: params.commandSandbox } : {}),
    ...(delivery.trustConfirmed !== undefined ? { trustConfirmed: delivery.trustConfirmed } : {}),
  };
}
