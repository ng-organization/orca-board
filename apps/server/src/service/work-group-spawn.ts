import {
  WorkGroupRosterDocSchema, workGroupRosterDocName,
  type SpawnWorkGroupInput, type SpawnWorkGroupOutput, type WorkGroupRosterDoc, type WorkflowNode,
} from "@orca-board/contract";
import type { HerdrListResult } from "../adapters/herdr-types.ts";
import { checkSpawnWorkGroupAccess, type WorkGroupResult, type WorkGroupServiceError } from "./work-group-access.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import { resolveSpawnWorkflowNode } from "./work-group-node-checks.ts";
import { mergeLiveGroupMembers } from "./work-group-roster-ops.ts";
import { launchAndCommitRole } from "./work-group-spawn-launch.ts";
import { withGroupSpawnLock } from "./work-group-spawn-lock.ts";
import { pickSpawnAccount, type SpawnAccountPick } from "./work-group-spawn-account.ts";
import { atEntryStep, entryFailure, runSpawnPreChecks, validateSpawnRoleAndTarget, type ValidatedRoleAndTarget } from "./work-group-spawn-checks.ts";
import { ensureRemoteQuoteSnapshotSynced, type SpawnWorkGroupDeps } from "./work-group-spawn-helpers.ts";
import { buildAndValidateSpawnIdentity, resolveSpawnBackendUrl } from "./work-group-spawn-rollback.ts";
import { selectAndValidateGeminiTarget, validateRoleAccountBinding } from "./work-group-spawn-wiring.ts";
import { buildMachineLookupFromViews, type MachineLookupContext } from "./work-group-terminal-address.ts";

export type { SpawnWorkGroupDeps };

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

export function spawnWorkGroupRole(
  deps: SpawnWorkGroupDeps,
  input: SpawnWorkGroupInput,
): Promise<WorkGroupResult<SpawnWorkGroupOutput>> {
  return withGroupSpawnLock(input.groupId, async () => {
    try {
      return await spawnWorkGroupRoleLocked(deps, input);
    } catch (err: unknown) {
      return entryFailure(deps.logger, "Starting the role", err);
    }
  });
}

async function spawnWorkGroupRoleLocked(
  deps: SpawnWorkGroupDeps,
  input: SpawnWorkGroupInput,
): Promise<WorkGroupResult<SpawnWorkGroupOutput>> {
  if (deps.authService === undefined) {
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: "authService unavailable" };
  }
  const snapshotCapturedAtMs = deps.accountRuntime?.now() ?? Date.now();
  const [rosterDoc, listed] = await Promise.all([
    atEntryStep("Reading the group's roster", () =>
      readDocOrNull(deps.herdrClient, workGroupRosterDocName(input.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw))),
    atEntryStep("Listing terminals", () => deps.herdrClient.listTerminals(true)),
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

  const pick = await pickSpawnAccount({
    deps, input, validated: initialRes.value, roles, aiPrograms, listed, snapshotCapturedAtMs, machineCtx,
  });
  if (!("validated" in pick)) return pick;
  try {
    return await spawnWithPickedAccount({
      deps, input, roster: rosterDoc.value, listed, pick, roles, aiPrograms, nodeNode: nodeRes.node, machineCtx,
    });
  } finally {
    pick.reservation?.release();
  }
}

interface PickedSpawnParams {
  readonly deps: SpawnWorkGroupDeps;
  readonly input: SpawnWorkGroupInput;
  readonly roster: WorkGroupRosterDoc;
  readonly listed: HerdrListResult;
  readonly pick: SpawnAccountPick;
  readonly roles: SpawnWorkGroupDeps["roles"];
  readonly aiPrograms: SpawnWorkGroupDeps["aiPrograms"];
  readonly nodeNode: WorkflowNode | undefined;
  readonly machineCtx: MachineLookupContext;
}

async function spawnWithPickedAccount(params: PickedSpawnParams): Promise<WorkGroupResult<SpawnWorkGroupOutput>> {
  const { deps, input, roster, listed, pick, roles, aiPrograms, machineCtx } = params;
  const targetRes = await resolveModeAndAccountTarget(deps, input, pick.validated, listed);
  if (!targetRes.ok) return targetRes;
  const validated = targetRes.value;

  const identityRes = buildAndValidateSpawnIdentity({ input, roster, validated });
  if (!identityRes.ok) return identityRes;

  const backendUrlRes = resolveSpawnBackendUrl(deps, validated.target.isLocal);
  if (!backendUrlRes.ok) return backendUrlRes;

  const quoteRes = await ensureRemoteQuoteSnapshotSynced({ quoteSync: deps.quoteSync, target: validated.target });
  if (!quoteRes.ok) return quoteRes;

  const mergedRoster = mergeLiveGroupMembers(roster, listed.terminals, machineCtx);
  const preChecksRes = await runSpawnPreChecks({
    herdrClient: deps.herdrClient, validated, mergedRoster,
    terminals: listed.terminals, roles, aiPrograms, machineCtx, logger: deps.logger,
    projectId: roster.projectId, accountModelVerified: pick.accountModelVerified,
    ...(deps.projectOverrides !== undefined ? { projectOverrides: deps.projectOverrides } : {}),
    ...(deps.projectMergeMethodOrigins !== undefined ? { projectMergeMethodOrigins: deps.projectMergeMethodOrigins } : {}),
    ...(params.nodeNode !== undefined ? { workflowNode: params.nodeNode } : {}),
    ...(input.pretests !== undefined ? { pretests: input.pretests } : {}),
  });
  if (!preChecksRes.ok) return preChecksRes;

  return launchAndCommitRole({
    deps, input, roster, validated, identity: identityRes.identity,
    preChecks: preChecksRes.value, backendUrl: backendUrlRes.url, machineCtx,
    accountSelection: pick.selection, reservation: pick.reservation,
  });
}
