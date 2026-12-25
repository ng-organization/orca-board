import {
  WorkGroupRosterDocSchema, workGroupRosterDocName,
  type RoleEntry, type SpawnWorkGroupInput, type SpawnWorkGroupOutput, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { checkSpawnWorkGroupAccess, type WorkGroupResult, type WorkGroupServiceError } from "./work-group-access.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import { resolveSpawnWorkflowNode } from "./work-group-node-checks.ts";
import { mergeLiveGroupMembers } from "./work-group-roster-ops.ts";
import { recordSelectionFailure } from "./work-group-spawn-account.ts";
import { atEntryStep, entryFailure } from "./work-group-spawn-checks.ts";
import { ensureRemoteQuoteSnapshotSynced, type SpawnWorkGroupDeps } from "./work-group-spawn-helpers.ts";
import { launchAndCommitRole } from "./work-group-spawn-launch.ts";
import { withGroupSpawnLock } from "./work-group-spawn-lock.ts";
import { buildMachineLookupFromViews } from "./work-group-terminal-address.ts";
import { readTicketTables, recordTicketTables } from "./work-group-ticket-tables.ts";
import { evaluateSpawnCandidates, type SpawnCandidatesContext, type SpawnCandidatesResult } from "./work-groups/spawn-candidates.ts";

export interface SpawnWorkGroupRoleDeps extends SpawnWorkGroupDeps {
  readonly configVersion?: string;
}

export function spawnWorkGroupRole(
  deps: SpawnWorkGroupRoleDeps,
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

function findSpawnRole(roleId: string, roles: readonly RoleEntry[]): { readonly ok: true; readonly role: RoleEntry } | WorkGroupServiceError {
  const role = roles.find((entry) => entry.id === roleId);
  if (role === undefined) {
    return { ok: false, code: "INVALID_INPUT", field: "role", message: `Unknown role "${roleId}" in orchestration role table.` };
  }
  if (role.kind === "side") {
    return { ok: false, code: "INVALID_INPUT", field: "role", message: `Role "${roleId}" is a side role and cannot join a work group.` };
  }
  return { ok: true, role };
}

async function spawnWorkGroupRoleLocked(
  deps: SpawnWorkGroupRoleDeps,
  input: SpawnWorkGroupInput,
): Promise<WorkGroupResult<SpawnWorkGroupOutput>> {
  if (deps.authService === undefined) {
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: "authService unavailable", explained: true };
  }
  const snapshotCapturedAtMs = deps.accountRuntime?.now() ?? Date.now();
  const [rosterDoc, listed] = await Promise.all([
    atEntryStep("Reading the group's roster", () =>
      readDocOrNull(deps.herdrClient, workGroupRosterDocName(input.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw))),
    atEntryStep("Listing terminals", () => deps.herdrClient.listTerminals(true)),
  ]);
  const roster = rosterDoc.value;
  const currentTables = { roles: deps.roles, aiPrograms: deps.aiPrograms, workflow: deps.workflow };
  const targetTicket = roster !== null ? (input.ticket ?? roster.issueNumber) : undefined;
  const effectiveTables = roster !== null && targetTicket !== undefined
    ? await atEntryStep("Reading the ticket's config tables", () =>
        readTicketTables(deps.herdrClient, roster, targetTicket, currentTables, listed.terminals))
    : currentTables;
  const roles = effectiveTables.roles;
  const denied = checkSpawnWorkGroupAccess(deps.callerIdentity, input.groupId, roster?.pinnedTables?.roles ?? deps.roles);
  if (denied !== null) return denied;
  if (roster === null || targetTicket === undefined) {
    return { ok: false, code: "INVALID_INPUT", field: "groupId", message: `Work group "${input.groupId}" does not exist.` };
  }
  const nodeRes = resolveSpawnWorkflowNode(effectiveTables.workflow, input);
  if (!nodeRes.ok) return nodeRes;
  const roleRes = findSpawnRole(input.role, roles);
  if (!roleRes.ok) return roleRes;
  const machineCtx = buildMachineLookupFromViews({
    boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso: deps.nowIso,
  });

  const evaluated = await evaluateSpawnCandidates({
    deps, input, role: roleRes.role, roster: mergeLiveGroupMembers(roster, listed.terminals, machineCtx), listed, roles,
    aiPrograms: effectiveTables.aiPrograms, workflowNode: nodeRes.node, machineCtx, snapshotCapturedAtMs,
    prepareTarget: (target) => ensureRemoteQuoteSnapshotSynced({ quoteSync: deps.quoteSync, target }),
  });
  if (!evaluated.ok) {
    if (evaluated.failure !== null) await recordSelectionFailure(deps, input.groupId, input.role, evaluated.failure);
    return evaluated.error;
  }
  const configVersion = deps.configVersion;
  const recordTicketConfig = configVersion !== undefined
    ? () => recordTicketTables({
        herdrClient: deps.herdrClient,
        herdrDispatch: deps.herdrDispatch,
        roster,
        ticket: targetTicket,
        configVersion,
        tables: currentTables,
        legacyTerminals: listed.terminals,
      })
    : undefined;
  try {
    return await launchSelected(
      { deps, input, roster, machineCtx, ...(recordTicketConfig !== undefined ? { recordTicketConfig } : {}) },
      evaluated,
    );
  } finally {
    evaluated.ready.pick.reservation?.release();
  }
}

/** From here on things are taken for real: slots, files and the terminal. */
async function launchSelected(
  ctx: Pick<SpawnCandidatesContext, "deps" | "input" | "machineCtx"> & {
    readonly roster: WorkGroupRosterDoc;
    readonly recordTicketConfig?: () => Promise<void>;
  },
  { ready, fallbackSelection }: Extract<SpawnCandidatesResult, { readonly ok: true }>,
): Promise<WorkGroupResult<SpawnWorkGroupOutput>> {
  const { validated, identity, preChecks, backendUrl, pick } = ready;
  const launched = await launchAndCommitRole({
    ...ctx, validated, identity, preChecks, backendUrl, fallbackSelection, accountSelection: pick.selection, reservation: pick.reservation,
  });
  if (!launched.ok) return launched;
  const { id, rootRoleId = id, modelTier } = validated.role;
  const effective = {
    ...(modelTier !== undefined ? { modelTier } : {}),
    rootRoleId,
    fallbackSelection,
  };
  return { ok: true, output: { ...launched.output, ...effective } };
}
