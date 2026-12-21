import { randomBytes } from "node:crypto";
import {
  LOCAL_MACHINE_CODE, WorkGroupRosterDocSchema, workGroupRosterDocName,
  type AgentId, type RoleIdentity, type SpawnWorkGroupInput, type SpawnWorkGroupOutput, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrListResult } from "../adapters/herdr-types.ts";
import { buildScopedIds, parseHerdrAddress } from "./board-helpers.ts";
import { checkSpawnWorkGroupAccess, type WorkGroupResult, type WorkGroupServiceError } from "./work-group-access.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import { resolveSpawnWorkflowNode } from "./work-group-node-checks.ts";
import { GEMINI_APP_RUNNER_FILENAME, buildGeminiAppRunnerScript } from "./work-group-gemini-runner.ts";
import { mergeLiveGroupMembers, registerSpawnedMemberInRoster } from "./work-group-roster-ops.ts";
import { rebindSlotHolderInDoc, type SlotDeps } from "./work-group-slots.ts";
import {
  runSpawnPreChecks, validateSpawnRoleAndTarget, type SpawnPreCheckOutcome, type ValidatedRoleAndTarget,
} from "./work-group-spawn-checks.ts";
import {
  appendExplicitEffortArg, buildSpawnTerminalEnv, buildSpawnTerminalLabels, ensureRemoteQuoteSnapshotSynced,
  provisionOptionalWorktree, reserveSlotsForPendingSpawn, resolveSpawnDisplayName, type SpawnWorkGroupDeps,
} from "./work-group-spawn-helpers.ts";
import {
  buildAndValidateSpawnIdentity, emptyRollbackState, resolveSpawnBackendUrl, rollbackFailedSpawn, type SpawnRollbackState,
} from "./work-group-spawn-rollback.ts";
import {
  applyAccountBindingToCommand, buildEffectiveSlotReservations,
  selectAndValidateGeminiTarget, validateRoleAccountBinding,
} from "./work-group-spawn-wiring.ts";
import { stageWorkGroupRoleAssets, type StagedRoleAssets } from "./work-group-staging.ts";
import { buildMachineLookupFromViews, resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

export type { SpawnWorkGroupDeps };

interface CommitContext {
  readonly deps: SpawnWorkGroupDeps;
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
    await rebindSlotHolderInDoc(
      { herdrClient: params.deps.herdrClient, herdrDispatch: params.deps.herdrDispatch },
      params.pendingHolder,
      terminalId,
      params.machineCtx,
    );
  }
  const wt = params.input.worktree;
  const issueNumber = params.input.ticket ?? params.roster.issueNumber;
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
      agentId,
      stagedDir: params.staged.dirPath,
      ...(params.preChecks.degradedToSameVendor ? { degradedToSameVendor: true } : {}),
    },
    ...(wt !== undefined ? { worktree: { machineCode: target.machineCode, branch: wt.branch, repoPath: wt.repoPath, worktreePath: wt.worktreePath, issueNumber } } : {}),
    pendingCleanupDir: { machineCode: target.machineCode, dirPath: params.staged.dirPath, agentId, issueNumber },
    machineCtx: params.machineCtx,
  });
}

async function commitSpawnedRole(params: CommitContext): Promise<SpawnWorkGroupOutput> {
  const { role, program, target } = params.validated;
  const { agentId, terminalId } = buildScopedIds(target.machineCode, parseHerdrAddress(params.terminalAddress).rawLocalId);
  params.rollbackState.agentId = agentId;
  params.rollbackState.terminalId = terminalId;
  params.deps.activeSpawningAgentIds.add(agentId);
  try {
    registerAndTrackRole(params, agentId, terminalId);
    await persistCommittedMember(params, agentId, terminalId);
    if (params.terminalState === "finished") {
      await params.deps.cleanupTracker.cleanupTerminalRef(params.terminalAddress, params.machineCtx);
    }
    return {
      groupId: params.input.groupId,
      terminalId,
      address: params.terminalAddress,
      machine: target.isLocal ? LOCAL_MACHINE_CODE : target.hcMachineName,
      role: role.id,
      aiProgram: program.id,
      model: role.model,
      degradedToSameVendor: params.preChecks.degradedToSameVendor,
      ...(params.preChecks.warning !== undefined ? { warning: params.preChecks.warning } : {}),
    };
  } finally {
    params.deps.activeSpawningAgentIds.delete(agentId);
  }
}

interface LaunchParams {
  readonly deps: SpawnWorkGroupDeps;
  readonly input: SpawnWorkGroupInput;
  readonly roster: WorkGroupRosterDoc;
  readonly validated: ValidatedRoleAndTarget;
  readonly identity: RoleIdentity;
  readonly preChecks: SpawnPreCheckOutcome;
  readonly backendUrl: string;
  readonly machineCtx: MachineLookupContext;
}

async function stageAndRunRole(params: LaunchParams, rollbackState: SpawnRollbackState, preparedToken: string) {
  const { role, program, target } = params.validated;
  const staged = await stageWorkGroupRoleAssets({
    herdrClient: params.deps.herdrClient,
    herdrDispatch: params.deps.herdrDispatch,
    hcMachineName: target.hcMachineName,
    isLocal: target.isLocal,
    role,
    program,
    wrapCliCommand: (command) =>
      applyAccountBindingToCommand({
        command: appendExplicitEffortArg(command, role, program),
        role,
        targetMachineCoreId: target.hcMachineId,
        targetMachineName: target.hcMachineName,
        accountBindings: params.deps.accountBindings,
        localCoreId: params.deps.localCoreId,
      }),
    ...(program.mode === "gemini_app"
      ? { geminiRunner: { filename: GEMINI_APP_RUNNER_FILENAME, script: buildGeminiAppRunnerScript() } }
      : {}),
    token: preparedToken,
    backendUrl: params.backendUrl,
    ...(params.input.worktree !== undefined ? { cwd: params.input.worktree.worktreePath } : {}),
    ticket: params.input.ticket ?? params.roster.issueNumber,
    ...(params.input.prompt !== undefined ? { prompt: params.input.prompt } : {}),
  });
  rollbackState.staged = staged;
  const terminal = await params.deps.herdrDispatch.runTerminal({
    ...(target.isLocal ? {} : { on: target.hcMachineName }),
    caller: resolveTerminalRef(params.roster.leadTerminalId, params.machineCtx).address,
    ...(params.input.worktree !== undefined ? { cwd: params.input.worktree.worktreePath } : {}),
    name: resolveSpawnDisplayName(params.input, params.roster, role),
    argv: staged.command,
    labels: buildSpawnTerminalLabels(params.input, params.roster, params.validated, params.preChecks),
    env: buildSpawnTerminalEnv(params.input, params.validated, staged, params.backendUrl),
  });
  rollbackState.terminalAddress = terminal.address;
  return { staged, terminal };
}

async function launchAndCommitRole(params: LaunchParams): Promise<WorkGroupResult<SpawnWorkGroupOutput>> {
  const slotDeps: SlotDeps = { herdrClient: params.deps.herdrClient, herdrDispatch: params.deps.herdrDispatch };
  const slotSpecsRes = buildEffectiveSlotReservations({
    roster: params.roster, validated: params.validated, extraScopes: params.input.slotScopes,
  });
  if (!slotSpecsRes.ok) return slotSpecsRes;
  const slotSpecs = slotSpecsRes.specs;
  const pendingHolder = `${LOCAL_MACHINE_CODE}:t_pending_${randomBytes(6).toString("hex")}`;
  const rollbackState = emptyRollbackState(false);
  const wtOpt = params.input.worktree !== undefined ? { worktree: params.input.worktree } : {};
  params.deps.activePendingSlotHolders.add(pendingHolder);
  try {
    if (slotSpecs.length > 0) {
      const reserved = await reserveSlotsForPendingSpawn(slotDeps, slotSpecs, pendingHolder, params.machineCtx);
      if (!reserved.ok) return reserved;
    }
    const wtRes = await provisionOptionalWorktree(params.deps, params.validated.target.hcMachineName, params.input.worktree);
    if (!wtRes.ok) {
      await rollbackFailedSpawn({ deps: params.deps, validated: params.validated, ...wtOpt, state: rollbackState, slotSpecs, pendingHolder, machineCtx: params.machineCtx });
      return wtRes;
    }
    rollbackState.worktreeCreated = wtRes.created;
    const preparedToken = params.deps.authService?.generateSecretToken() ?? "";
    const { staged, terminal } = await stageAndRunRole(params, rollbackState, preparedToken);
    const output = await commitSpawnedRole({
      ...params, staged, preparedToken, pendingHolder, hasSlots: slotSpecs.length > 0,
      terminalAddress: terminal.address, terminalState: terminal.state, rollbackState,
    });
    return { ok: true, output };
  } catch (err: unknown) {
    await rollbackFailedSpawn({ deps: params.deps, validated: params.validated, ...wtOpt, state: rollbackState, slotSpecs, pendingHolder, machineCtx: params.machineCtx });
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: err instanceof Error ? err.message : String(err) };
  } finally {
    params.deps.activePendingSlotHolders.delete(pendingHolder);
  }
}

async function resolveModeAndAccountTarget(
  deps: SpawnWorkGroupDeps,
  input: SpawnWorkGroupInput,
  initial: ValidatedRoleAndTarget,
  listed: HerdrListResult,
): Promise<{ readonly ok: true; readonly value: ValidatedRoleAndTarget } | WorkGroupServiceError> {
  if (initial.program.mode === "gemini_app") {
    return selectAndValidateGeminiTarget({
      input,
      validated: initial,
      machines: listed.machines,
      accountBindings: deps.accountBindings,
      localCoreId: deps.localCoreId,
      geminiPreflight: deps.geminiPreflight,
      boardService: deps.boardService,
      store: deps.store,
      nowIso: deps.nowIso,
    });
  }
  const bindingRes = validateRoleAccountBinding({
    role: initial.role,
    program: initial.program,
    target: initial.target,
    accountBindings: deps.accountBindings,
    localCoreId: deps.localCoreId,
  });
  return bindingRes.ok ? { ok: true, value: initial } : bindingRes;
}

export async function spawnWorkGroupRole(
  deps: SpawnWorkGroupDeps,
  input: SpawnWorkGroupInput,
): Promise<WorkGroupResult<SpawnWorkGroupOutput>> {
  if (deps.authService === undefined) {
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: "authService unavailable" };
  }
  const [rosterDoc, listed] = await Promise.all([
    readDocOrNull(deps.herdrClient, workGroupRosterDocName(input.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw)),
    deps.herdrClient.listTerminals(true),
  ]);
  const pinned = rosterDoc.value?.pinnedTables;
  const roles = pinned?.roles ?? deps.roles;
  const denied = checkSpawnWorkGroupAccess(deps.callerIdentity, input.groupId, roles);
  if (denied !== null) return denied;
  if (rosterDoc.value === null) {
    return { ok: false, code: "INVALID_INPUT", field: "groupId", message: `Work group "${input.groupId}" does not exist.` };
  }
  const aiPrograms = pinned?.aiPrograms ?? deps.aiPrograms;
  const workflow = pinned?.workflow ?? deps.workflow;
  const nodeRes = resolveSpawnWorkflowNode(workflow, input);
  if (!nodeRes.ok) return nodeRes;
  const machineCtx = buildMachineLookupFromViews({
    boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso: deps.nowIso,
  });
  const initialRes = validateSpawnRoleAndTarget({
    input, roles, aiPrograms, machines: listed.machines,
    boardService: deps.boardService, store: deps.store, nowIso: deps.nowIso, localCoreId: deps.localCoreId,
  });
  if (!initialRes.ok) return initialRes;

  const targetRes = await resolveModeAndAccountTarget(deps, input, initialRes.value, listed);
  if (!targetRes.ok) return targetRes;
  const validated = targetRes.value;

  const identityRes = buildAndValidateSpawnIdentity({ input, roster: rosterDoc.value, validated });
  if (!identityRes.ok) return identityRes;

  const backendUrlRes = resolveSpawnBackendUrl(deps, validated.target.isLocal);
  if (!backendUrlRes.ok) return backendUrlRes;

  const quoteRes = await ensureRemoteQuoteSnapshotSynced({ quoteSync: deps.quoteSync, target: validated.target });
  if (!quoteRes.ok) return quoteRes;

  const mergedRoster = mergeLiveGroupMembers(rosterDoc.value, listed.terminals, machineCtx);
  const preChecksRes = await runSpawnPreChecks({
    herdrClient: deps.herdrClient, validated, mergedRoster,
    terminals: listed.terminals, roles, aiPrograms, machineCtx, logger: deps.logger,
    projectId: rosterDoc.value.projectId,
    ...(deps.projectOverrides !== undefined ? { projectOverrides: deps.projectOverrides } : {}),
    ...(deps.projectMergeMethodOrigins !== undefined ? { projectMergeMethodOrigins: deps.projectMergeMethodOrigins } : {}),
    ...(nodeRes.node !== undefined ? { workflowNode: nodeRes.node } : {}),
    ...(input.pretests !== undefined ? { pretests: input.pretests } : {}),
  });
  if (!preChecksRes.ok) return preChecksRes;

  return launchAndCommitRole({
    deps, input, roster: rosterDoc.value, validated, identity: identityRes.identity,
    preChecks: preChecksRes.value, backendUrl: backendUrlRes.url, machineCtx,
  });
}
