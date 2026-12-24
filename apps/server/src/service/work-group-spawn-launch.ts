import { randomBytes } from "node:crypto";
import {
  LOCAL_MACHINE_CODE,
  type AccountSelectionRecord, type AgentId, type FallbackSelection, type RoleIdentity, type SpawnCommandSandbox,
  type SpawnWorkGroupInput, type SpawnWorkGroupOutput, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { DescribedError, describeFailure } from "../adapters/failure-code.ts";
import { buildScopedIds, parseHerdrAddress } from "./board-helpers.ts";
import type { AccountReservation } from "./work-group-account-reservations.ts";
import type { WorkGroupResult } from "./work-group-access.ts";
import { DocBackendUnavailableError } from "./work-group-doc-cas.ts";
import { SpawnDeliveryError, deliverSpawnPrompt, deliveryNextStep } from "./work-group-spawn-delivery.ts";
import { GEMINI_APP_RUNNER_FILENAME, buildGeminiAppRunnerScript } from "./work-group-gemini-runner.ts";
import { registerSpawnedMemberInRoster } from "./work-group-roster-ops.ts";
import { rebindSlotHolderInDoc, type SlotDeps } from "./work-group-slots.ts";
import type { SpawnPreCheckOutcome, ValidatedRoleAndTarget } from "./work-group-spawn-checks.ts";
import {
  appendExplicitEffortArg, buildSpawnTerminalEnv, buildSpawnTerminalLabels, provisionOptionalWorktree,
  reserveSlotsForPendingSpawn, resolveSpawnDisplayName, type SpawnWorkGroupDeps,
} from "./work-group-spawn-helpers.ts";
import { emptyRollbackState, rollbackFailedSpawn, type SpawnRollbackState } from "./work-group-spawn-rollback.ts";
import { applyAccountBindingToCommand, buildEffectiveSlotReservations, resolveSelectionMachineId } from "./work-group-spawn-wiring.ts";
import { removeStagedRoleDir, stageWorkGroupRoleAssets, type StagedRoleAssets } from "./work-group-staging.ts";
import { resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";
import { shownPath } from "./work-group-worktree-helpers.ts";
import { boundAccount, sandboxStartFailure } from "./work-groups/command-sandbox/launch.ts";
import { dropExitedAttempt, leftoverDirRecorder } from "./work-groups/command-sandbox/leftover-dir.ts";
import { watchSandboxedStartup } from "./work-groups/command-sandbox/startup.ts";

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

async function commitSpawnedRole(params: CommitContext): Promise<SpawnWorkGroupOutput> {
  const { role, program, target } = params.validated;
  const { agentId, terminalId } = buildScopedIds(target.machineCode, parseHerdrAddress(params.terminalAddress).rawLocalId);
  params.rollbackState.agentId = agentId;
  params.rollbackState.terminalId = terminalId;
  params.deps.activeSpawningAgentIds.add(agentId);
  registerAndTrackRole(params, agentId, terminalId);
  await persistCommittedMember(params, agentId, terminalId);
  params.rollbackState.step = "delivering the task";
  const deliveryWarning = params.input.prompt !== undefined && program.mode !== "gemini_app"
    ? await deliverSpawnPrompt({
        herdrClient: params.deps.herdrClient,
        herdrDispatch: params.deps.herdrDispatch,
        address: params.terminalAddress,
        prompt: params.input.prompt,
        program,
      })
    : undefined;
  if (params.terminalState === "finished") {
    await params.deps.cleanupTracker.cleanupTerminalRef(params.terminalAddress, params.machineCtx);
  }
  const warning = [params.preChecks.warning, deliveryWarning].filter((text) => text !== undefined).join("; ");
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
  };
}

export interface LaunchParams {
  readonly deps: SpawnWorkGroupDeps;
  readonly input: SpawnWorkGroupInput;
  readonly roster: WorkGroupRosterDoc;
  readonly validated: ValidatedRoleAndTarget;
  readonly identity: RoleIdentity;
  readonly preChecks: SpawnPreCheckOutcome;
  readonly backendUrl: string;
  readonly machineCtx: MachineLookupContext;
  readonly accountSelection: AccountSelectionRecord | null;
  readonly reservation: AccountReservation | null;
  /** Which candidate of the role was started and which were passed over; kept on the roster member. */
  readonly fallbackSelection: FallbackSelection;
}

function recordLeftover({ deps, input, roster, validated }: LaunchParams) {
  return leftoverDirRecorder({
    ...deps, groupId: input.groupId, machineCode: validated.target.machineCode, issueNumber: input.ticket ?? roster.issueNumber,
  });
}

async function stageAndRunRole(
  params: LaunchParams, rollbackState: SpawnRollbackState, preparedToken: string, withoutCommandSandbox = false,
) {
  const { role, program, target } = params.validated;
  const staged = await stageWorkGroupRoleAssets({
    herdrClient: params.deps.herdrClient,
    herdrDispatch: params.deps.herdrDispatch,
    logger: params.deps.logger,
    hcMachineName: target.hcMachineName,
    isLocal: target.isLocal,
    role,
    program,
    wrapCliCommand: (command) =>
      applyAccountBindingToCommand({
        command: appendExplicitEffortArg(command, role, program),
        role,
        targetMachineCoreId: resolveSelectionMachineId(target),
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
    sandboxAccount: boundAccount({ role, machineId: resolveSelectionMachineId(target), bindings: params.deps.accountBindings, localCoreId: params.deps.localCoreId }),
    withoutCommandSandbox,
    onLeftoverDir: recordLeftover(params),
  });
  rollbackState.staged = staged;
  rollbackState.step = "starting the role terminal";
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

function bindAccount(params: LaunchParams, rollbackState: SpawnRollbackState, address: string): void {
  params.reservation?.bind(address);
  rollbackState.accountBound = params.reservation !== null;
}

/** Starts the role; one that exits with the command sandbox on, before its task, is started once more without it. */
async function startRole(params: LaunchParams, rollbackState: SpawnRollbackState, preparedToken: string) {
  const first = await stageAndRunRole(params, rollbackState, preparedToken);
  const report = first.staged.commandSandbox;
  const startup = report?.enabled === true
    ? await watchSandboxedStartup(params.deps.herdrClient, first.terminal, params.validated.program.statusReporting !== "unknown")
    : undefined;
  if (startup?.exited !== true) {
    bindAccount(params, rollbackState, first.terminal.address);
    return { ...first, commandSandbox: report };
  }
  const { target } = params.validated, { address } = first.terminal;
  await dropExitedAttempt({
    ...params.deps,
    address,
    // It may still be running: the rollback then has to keep what it occupies.
    onStillRunning: () => { bindAccount(params, rollbackState, address); },
    onStopped: () => { rollbackState.terminalAddress = null; rollbackState.staged = null; },
    removeDir: () => removeStagedRoleDir(params.deps.herdrClient, target.hcMachineName, target.isLocal, first.staged.dirPath),
    recordDir: () => recordLeftover(params)(first.staged.dirPath, buildScopedIds(target.machineCode, parseHerdrAddress(address).rawLocalId).agentId),
  });
  params.deps.logger.warn("work_group_spawn_command_sandbox_start_failed", {
    machine: params.validated.target.hcMachineName, ...(startup.exitCode !== undefined ? { exitCode: startup.exitCode } : {}),
  });
  const second = await stageAndRunRole(params, rollbackState, preparedToken, true);
  bindAccount(params, rollbackState, second.terminal.address);
  const commandSandbox = sandboxStartFailure({
    programId: params.validated.program.id, target: params.validated.target, worktreePath: params.input.worktree?.worktreePath, exitCode: startup.exitCode,
  });
  return { ...second, commandSandbox };
}

/** Why the spawn failed, in our own wording only; a failed delivery also says how to look into it. */
function spawnFailureReason(params: LaunchParams, state: SpawnRollbackState, err: unknown): string {
  // What the shared documents say about themselves is our own wording too.
  const failure = describeFailure(
    state.step,
    err instanceof DocBackendUnavailableError ? new DescribedError(`${state.step} failed: ${err.message}`, { cause: err }) : err,
  );
  if (!(failure instanceof SpawnDeliveryError)) return failure.message;
  const { program, target } = params.validated;
  const worktreePath = params.input.worktree?.worktreePath;
  const nextStep = deliveryNextStep({
    terminalStopped: state.terminalStopped,
    programId: program.id,
    machine: target.isLocal ? LOCAL_MACHINE_CODE : target.hcMachineName,
    ...(worktreePath !== undefined ? { directory: shownPath(worktreePath) } : {}),
    directoryRemoved: state.worktreeRemoved,
  });
  return `${failure.message} ${nextStep}`;
}

export async function launchAndCommitRole(params: LaunchParams): Promise<WorkGroupResult<SpawnWorkGroupOutput>> {
  const slotDeps: SlotDeps = { herdrClient: params.deps.herdrClient, herdrDispatch: params.deps.herdrDispatch };
  const slotSpecsRes = buildEffectiveSlotReservations({
    roster: params.roster, validated: params.validated, extraScopes: params.input.slotScopes,
  });
  if (!slotSpecsRes.ok) return slotSpecsRes;
  const slotSpecs = slotSpecsRes.specs;
  const pendingHolder = `${LOCAL_MACHINE_CODE}:t_pending_${randomBytes(6).toString("hex")}`;
  const rollbackState = emptyRollbackState(false);
  const wtOpt = params.input.worktree !== undefined ? { worktree: params.input.worktree } : {};
  const rollback = (): Promise<string> =>
    rollbackFailedSpawn({ deps: params.deps, validated: params.validated, rosterBefore: params.roster, recordLeftover: recordLeftover(params), ...wtOpt, state: rollbackState, slotSpecs, pendingHolder, machineCtx: params.machineCtx });
  params.deps.activePendingSlotHolders.add(pendingHolder);
  try {
    if (slotSpecs.length > 0) {
      rollbackState.step = "reserving concurrency slots";
      const reserved = await reserveSlotsForPendingSpawn(slotDeps, slotSpecs, pendingHolder, params.machineCtx);
      if (!reserved.ok) return reserved;
    }
    rollbackState.step = "creating the worktree";
    const wtRes = await provisionOptionalWorktree(params.deps, params.validated.target.hcMachineName, params.input.worktree);
    if (!wtRes.ok) {
      await rollback();
      return wtRes;
    }
    rollbackState.worktreeCreated = wtRes.created;
    const preparedToken = params.deps.authService?.generateSecretToken() ?? "";
    const { staged, terminal, commandSandbox } = await startRole(params, rollbackState, preparedToken);
    const output = await commitSpawnedRole({
      ...params, staged, commandSandbox, preparedToken, pendingHolder, hasSlots: slotSpecs.length > 0,
      terminalAddress: terminal.address, terminalState: terminal.state, rollbackState,
    });
    return { ok: true, output };
  } catch (err: unknown) {
    const leftovers = await rollback();
    const reason = spawnFailureReason(params, rollbackState, err);
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: leftovers.length > 0 ? `${leftovers} ${reason}` : reason };
  } finally {
    params.deps.activePendingSlotHolders.delete(pendingHolder);
    if (rollbackState.agentId !== null) params.deps.activeSpawningAgentIds.delete(rollbackState.agentId);
  }
}

