import { randomBytes } from "node:crypto";
import {
  LOCAL_MACHINE_CODE,
  SlotScopeSchema,
  WorkGroupRosterDocSchema,
  workGroupRosterDocName,
  type AiProgramEntry,
  type RoleEntry,
  type SpawnWorkGroupInput,
  type SpawnWorkGroupOutput,
  type SpawnWorkGroupWorktreeInput,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AuthService } from "./auth-service.ts";
import { buildScopedIds, parseHerdrAddress } from "./board-helpers.ts";
import type { BoardService } from "./board-service.ts";
import type { WorkGroupResult, WorkGroupServiceError } from "./work-group-access.ts";
import type { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import { mergeLiveGroupMembers, registerSpawnedMemberInRoster } from "./work-group-roster-ops.ts";
import { acquireSlotInDoc, rebindSlotHolderInDoc, releaseGroupHoldersInDoc, type SlotDeps } from "./work-group-slots.ts";
import {
  runSpawnPreChecks, validateSpawnRoleAndTarget, type SpawnPreCheckOutcome, type ValidatedRoleAndTarget,
} from "./work-group-spawn-checks.ts";
import { removeStagedRoleDir, stageWorkGroupRoleAssets, type StagedRoleAssets } from "./work-group-staging.ts";
import { buildMachineLookupFromViews, resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";
import { provisionWorkGroupWorktree } from "./work-group-worktree.ts";

export interface SpawnWorkGroupDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly authService?: AuthService;
  readonly cleanupTracker: WorkGroupCleanupTracker;
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly getApiBaseUrl: () => string;
  readonly logger: ServerLogger;
  readonly nowIso: string;
}

interface SlotReservationSpec {
  readonly scope: string;
  readonly limit?: number;
}

function buildSlotReservations(
  roster: WorkGroupRosterDoc,
  role: RoleEntry,
  extraScopes: readonly string[] | undefined,
): SlotReservationSpec[] {
  const seen = new Set<string>();
  const specs: SlotReservationSpec[] = [];
  if (role.maxConcurrentPerProject !== undefined) {
    const scope = SlotScopeSchema.parse(`project:${roster.projectId}`);
    seen.add(scope);
    specs.push({ scope, limit: role.maxConcurrentPerProject });
  }
  for (const extra of extraScopes ?? []) {
    if (!seen.has(extra)) {
      seen.add(extra);
      specs.push({ scope: extra });
    }
  }
  return specs;
}

async function reserveSlotsForPendingSpawn(
  slotDeps: SlotDeps,
  specs: readonly SlotReservationSpec[],
  pendingHolder: string,
  machineCtx: MachineLookupContext,
): Promise<{ readonly ok: true } | WorkGroupServiceError> {
  for (const spec of specs) {
    const acquired = await acquireSlotInDoc(
      slotDeps,
      { scope: spec.scope, holder: pendingHolder, ...(spec.limit !== undefined ? { limit: spec.limit } : {}) },
      machineCtx,
    );
    if (acquired.status !== "acquired") {
      await releaseGroupHoldersInDoc(slotDeps, [pendingHolder], machineCtx);
      return { ok: false, code: "INVALID_INPUT", field: "slotScopes", message: `Concurrency slot "${spec.scope}" is full.` };
    }
  }
  return { ok: true };
}

function buildSpawnTerminalLabels(
  input: SpawnWorkGroupInput,
  roster: WorkGroupRosterDoc,
  validated: ValidatedRoleAndTarget,
  preChecks: SpawnPreCheckOutcome,
): Record<string, string> {
  const { role, program } = validated;
  return {
    group: input.groupId, "orca.managed": "1", "orca.role": role.id, "orca.provider": program.id,
    ...(input.name !== undefined ? { "orca.name": input.name } : {}),
    "orca.ticket": String(input.ticket ?? roster.issueNumber),
    "orca.model": role.model,
    ...(role.accountAlias !== undefined ? { "orca.account": role.accountAlias } : {}),
    ...(preChecks.degradedToSameVendor ? { "orca.vendor.degraded": "true" } : {}),
  };
}

function buildSpawnTerminalEnv(
  input: SpawnWorkGroupInput,
  validated: ValidatedRoleAndTarget,
  staged: StagedRoleAssets,
  backendUrl: string,
): Record<string, string> {
  const { role, target } = validated;
  return {
    ...staged.providerEnv,
    PATH: `${staged.dirPath}:${staged.devicePath}`,
    ORCA_API_URL: backendUrl,
    ORCA_TOKEN_FILE: staged.credentialFilePath,
    ORCA_WORK_GROUP_ID: input.groupId,
    ORCA_ROLE: role.id,
    ORCA_MACHINE: target.isLocal ? LOCAL_MACHINE_CODE : target.hcMachineName,
  };
}

async function provisionOptionalWorktree(
  deps: SpawnWorkGroupDeps,
  hcMachineName: string,
  wt: SpawnWorkGroupWorktreeInput | undefined,
): Promise<{ readonly ok: true } | WorkGroupServiceError> {
  if (wt === undefined) return { ok: true };
  const res = await provisionWorkGroupWorktree(
    { client: deps.herdrClient, dispatch: deps.herdrDispatch },
    {
      machine: hcMachineName, originUrl: wt.originUrl, repoPath: wt.repoPath,
      worktreePath: wt.worktreePath, branch: wt.branch,
      base: wt.baseRef !== undefined ? { kind: "new_branch", baseRef: wt.baseRef } : { kind: "remote_branch" },
    },
  );
  return res.ok ? { ok: true } : { ok: false, code: "INVALID_INPUT", field: "worktree", message: res.message };
}

async function rollbackFailedSpawn(params: {
  readonly deps: SpawnWorkGroupDeps; readonly validated: ValidatedRoleAndTarget;
  readonly staged: StagedRoleAssets | null; readonly slotSpecs: readonly SlotReservationSpec[];
  readonly pendingHolder: string; readonly machineCtx: MachineLookupContext;
}): Promise<void> {
  const { target } = params.validated;
  if (params.staged !== null) {
    try {
      await removeStagedRoleDir(params.deps.herdrClient, target.hcMachineName, target.isLocal, params.staged.dirPath);
    } catch (cleanupErr: unknown) {
      params.deps.logger.warn("work_group_spawn_rollback_dir_failed", { error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr) });
    }
  }
  if (params.slotSpecs.length > 0) {
    try {
      await releaseGroupHoldersInDoc({ herdrClient: params.deps.herdrClient, herdrDispatch: params.deps.herdrDispatch }, [params.pendingHolder], params.machineCtx);
    } catch (releaseErr: unknown) {
      params.deps.logger.warn("work_group_spawn_rollback_slots_failed", { error: releaseErr instanceof Error ? releaseErr.message : String(releaseErr) });
    }
  }
}

async function commitSpawnedRole(params: {
  readonly deps: SpawnWorkGroupDeps;
  readonly input: SpawnWorkGroupInput;
  readonly roster: WorkGroupRosterDoc;
  readonly validated: ValidatedRoleAndTarget;
  readonly preChecks: SpawnPreCheckOutcome;
  readonly staged: StagedRoleAssets;
  readonly preparedToken: string;
  readonly pendingHolder: string;
  readonly hasSlots: boolean;
  readonly terminalAddress: string;
  readonly terminalState: "live" | "finished";
  readonly machineCtx: MachineLookupContext;
}): Promise<SpawnWorkGroupOutput> {
  const { role, program, target } = params.validated;
  const { agentId, terminalId } = buildScopedIds(target.machineCode, parseHerdrAddress(params.terminalAddress).rawLocalId);
  params.deps.authService?.registerPreparedCredential({
    token: params.preparedToken,
    identity: {
      kind: "role", role: role.id, machineCode: target.machineCode, projectId: params.roster.projectId,
      workGroupId: `${LOCAL_MACHINE_CODE}:${params.input.groupId}`, issueNumber: params.input.ticket ?? params.roster.issueNumber,
    },
    origin: "restricted_role", boundAgentId: agentId, isWorkerRole: role.toolPolicy === "worker",
  });
  params.deps.cleanupTracker.track({
    groupId: params.input.groupId, agentId, terminalId, address: params.terminalAddress,
    hcMachineName: target.hcMachineName, isLocal: target.isLocal, dirPath: params.staged.dirPath,
  });
  if (params.hasSlots) {
    await rebindSlotHolderInDoc(
      { herdrClient: params.deps.herdrClient, herdrDispatch: params.deps.herdrDispatch },
      params.pendingHolder, terminalId, params.machineCtx,
    );
  }
  const wt = params.input.worktree;
  await registerSpawnedMemberInRoster({
    herdrClient: params.deps.herdrClient, herdrDispatch: params.deps.herdrDispatch, groupId: params.input.groupId,
    member: {
      terminalId, address: params.terminalAddress, role: role.id, deliveredReportSeq: 0,
      aiProgram: program.id, model: role.model, ...(params.preChecks.degradedToSameVendor ? { degradedToSameVendor: true } : {}),
    },
    ...(wt !== undefined ? { worktree: { machineCode: target.machineCode, branch: wt.branch, repoPath: wt.repoPath, worktreePath: wt.worktreePath } } : {}),
    machineCtx: params.machineCtx,
  });
  if (params.terminalState === "finished") {
    await params.deps.cleanupTracker.cleanupTerminalRef(params.terminalAddress, params.machineCtx);
  }
  return {
    groupId: params.input.groupId, terminalId, address: params.terminalAddress,
    machine: target.isLocal ? LOCAL_MACHINE_CODE : target.hcMachineName,
    role: role.id, aiProgram: program.id, model: role.model,
    degradedToSameVendor: params.preChecks.degradedToSameVendor,
    ...(params.preChecks.warning !== undefined ? { warning: params.preChecks.warning } : {}),
  };
}

async function launchAndCommitRole(params: {
  readonly deps: SpawnWorkGroupDeps;
  readonly input: SpawnWorkGroupInput;
  readonly roster: WorkGroupRosterDoc;
  readonly validated: ValidatedRoleAndTarget;
  readonly preChecks: SpawnPreCheckOutcome;
  readonly machineCtx: MachineLookupContext;
}): Promise<WorkGroupResult<SpawnWorkGroupOutput>> {
  const { role, program, target } = params.validated;
  const slotDeps: SlotDeps = { herdrClient: params.deps.herdrClient, herdrDispatch: params.deps.herdrDispatch };
  const slotSpecs = buildSlotReservations(params.roster, role, params.input.slotScopes);
  const pendingHolder = `${LOCAL_MACHINE_CODE}:t_pending_${randomBytes(6).toString("hex")}`;
  if (slotSpecs.length > 0) {
    const reserved = await reserveSlotsForPendingSpawn(slotDeps, slotSpecs, pendingHolder, params.machineCtx);
    if (!reserved.ok) return reserved;
  }
  const preparedToken = params.deps.authService?.generateSecretToken() ?? "";
  const backendUrl = params.deps.getApiBaseUrl();
  let staged: StagedRoleAssets | null = null;
  try {
    staged = await stageWorkGroupRoleAssets({
      herdrClient: params.deps.herdrClient, herdrDispatch: params.deps.herdrDispatch,
      hcMachineName: target.hcMachineName, isLocal: target.isLocal, role, program,
      token: preparedToken, backendUrl, cwd: params.input.worktree?.worktreePath ?? "/tmp",
      ...(params.input.prompt !== undefined ? { prompt: params.input.prompt } : {}),
    });
    const terminal = await params.deps.herdrDispatch.runTerminal({
      ...(target.isLocal ? {} : { on: target.hcMachineName }),
      caller: resolveTerminalRef(params.roster.leadTerminalId, params.machineCtx).address,
      ...(params.input.worktree !== undefined ? { cwd: params.input.worktree.worktreePath } : {}),
      ...(params.input.name !== undefined ? { name: params.input.name } : {}),
      argv: staged.command,
      labels: buildSpawnTerminalLabels(params.input, params.roster, params.validated, params.preChecks),
      env: buildSpawnTerminalEnv(params.input, params.validated, staged, backendUrl),
    });
    const output = await commitSpawnedRole({
      ...params, staged, preparedToken, pendingHolder, hasSlots: slotSpecs.length > 0,
      terminalAddress: terminal.address, terminalState: terminal.state,
    });
    return { ok: true, output };
  } catch (err: unknown) {
    await rollbackFailedSpawn({ deps: params.deps, validated: params.validated, staged, slotSpecs, pendingHolder, machineCtx: params.machineCtx });
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: err instanceof Error ? err.message : String(err) };
  }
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
  if (rosterDoc.value === null) {
    return { ok: false, code: "INVALID_INPUT", field: "groupId", message: `Work group "${input.groupId}" does not exist.` };
  }
  const machineCtx = buildMachineLookupFromViews({
    boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso: deps.nowIso,
  });
  const validatedRes = validateSpawnRoleAndTarget({
    input, roles: deps.roles, aiPrograms: deps.aiPrograms, machines: listed.machines,
    boardService: deps.boardService, store: deps.store, nowIso: deps.nowIso,
  });
  if (!validatedRes.ok) return validatedRes;

  const mergedRoster = mergeLiveGroupMembers(rosterDoc.value, listed.terminals, machineCtx);
  const preChecksRes = await runSpawnPreChecks({
    herdrClient: deps.herdrClient, validated: validatedRes.value, mergedRoster,
    terminals: listed.terminals, roles: deps.roles, aiPrograms: deps.aiPrograms, machineCtx,
  });
  if (!preChecksRes.ok) return preChecksRes;

  const wtRes = await provisionOptionalWorktree(deps, validatedRes.value.target.hcMachineName, input.worktree);
  if (!wtRes.ok) return wtRes;

  return launchAndCommitRole({
    deps, input, roster: rosterDoc.value, validated: validatedRes.value, preChecks: preChecksRes.value, machineCtx,
  });
}
