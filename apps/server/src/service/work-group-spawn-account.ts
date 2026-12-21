import {
  ACCOUNT_SELECTION_FAILURES_MAX, AccountSelectionFailureRecordSchema, LOCAL_MACHINE_CODE, WorkGroupRosterDocSchema, workGroupRosterDocName,
  wrapCommandWithAccountBinding,
  type AccountBindingEntry, type AccountSelectionRecord, type AiProgramEntry, type RoleEntry, type SpawnWorkGroupInput,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrListResult } from "../adapters/herdr-types.ts";
import { collectOfflineMemberLoads, type OfflineMemberLoad } from "./work-group-account-load.ts";
import type { AccountReservation } from "./work-group-account-reservations.ts";
import type { AccountSelectionRuntime } from "./work-group-account-runtime.ts";
import { selectAccountForRole, type CandidateVerdict } from "./work-group-account-select.ts";
import type { WorkGroupServiceError } from "./work-group-access.ts";
import { casUpdateDoc } from "./work-group-doc-cas.ts";
import type { SpawnWorkGroupDeps } from "./work-group-spawn-helpers.ts";
import type { ValidatedRoleAndTarget } from "./work-group-spawn-checks.ts";
import { validateRoleAccountBinding } from "./work-group-spawn-wiring.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";

/** One execution (one spawn call) may spend at most this long on per-account model checks. */
const ACCOUNT_MODEL_CHECK_BUDGET_MS = 90_000;

export interface SpawnAccountPick {
  readonly validated: ValidatedRoleAndTarget;
  readonly selection: AccountSelectionRecord | null;
  readonly reservation: AccountReservation | null;
  readonly accountModelVerified: boolean;
}

interface VerifierContext {
  readonly runtime: AccountSelectionRuntime;
  readonly program: AiProgramEntry;
  readonly model: string;
  readonly machine: string;
  readonly machineId: string;
  readonly localCoreId: string | null;
  readonly bindings: readonly AccountBindingEntry[];
}

/** Per-account model check through the account wrapper; errors are classified without ever exposing raw output. */
export function buildCandidateVerifier(ctx: VerifierContext): ((c: { accountAlias: string; binding: AccountBindingEntry }) => Promise<CandidateVerdict>) | undefined {
  const command = ctx.program.modelCheckCommand;
  const { modelChecker } = ctx.runtime;
  if (command === undefined || command.length === 0 || modelChecker === undefined) return undefined;
  const startedAtMs = ctx.runtime.now();
  let isolationUnavailable = false;
  let deviceProbe: Promise<boolean> | null = null;
  const bareProbe = async (): Promise<boolean> => {
    const bare = await modelChecker.check({ machine: ctx.machine, program: ctx.program, model: ctx.model });
    return bare.ok || bare.reason !== "command_not_installed";
  };
  return async ({ accountAlias, binding }) => {
    deviceProbe ??= bareProbe();
    if (!(await deviceProbe)) return { ok: false, scope: "device", reason: "command_not_installed" };
    if (ctx.runtime.now() - startedAtMs >= ACCOUNT_MODEL_CHECK_BUDGET_MS) {
      return { ok: false, scope: "device", reason: "model_check_budget_exceeded" };
    }
    if (isolationUnavailable && binding.adapter !== "default") {
      return { ok: false, scope: "account", reason: "account_isolation_unavailable" };
    }
    const wrapped = wrapCommandWithAccountBinding({
      bindings: [...ctx.bindings], machineId: ctx.machineId, localCoreId: ctx.localCoreId, accountAlias,
      innerCommand: command[0] ?? ctx.program.id, innerArgs: command.slice(1),
    });
    const result = await modelChecker.check({
      machine: ctx.machine, program: ctx.program, model: ctx.model, accountAlias, argv: wrapped.argv,
    });
    if (result.ok) return { ok: true };
    if (result.reason === "account_isolation_unavailable") isolationUnavailable = true;
    return { ok: false, scope: result.reason === "command_not_installed" ? "device" : "account", reason: result.reason };
  };
}

async function loadOfflineMembers(
  deps: SpawnWorkGroupDeps, listed: HerdrListResult, snapshot: { capturedAtMs: number }, machineCtx: MachineLookupContext,
): Promise<readonly OfflineMemberLoad[]> {
  if (deps.listRosters === undefined || listed.machines.every((machine) => machine.state === "connected")) return [];
  const rosters = await deps.listRosters();
  return collectOfflineMemberLoads(rosters, machineCtx, { capturedAtMs: snapshot.capturedAtMs, terminals: listed.terminals }, deps.aiPrograms);
}

async function recordSelectionFailure(
  deps: Pick<SpawnWorkGroupDeps, "herdrClient" | "herdrDispatch" | "nowIso" | "logger">,
  groupId: string, role: string, code: string, message: string, selection: AccountSelectionRecord | null,
): Promise<void> {
  const entry = AccountSelectionFailureRecordSchema.parse({
    role, at: deps.nowIso, code, message: message.slice(0, 500), ...(selection !== null ? { accountSelection: selection } : {}),
  });
  try {
    await casUpdateDoc<WorkGroupRosterDoc, null>({
      herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch, docName: workGroupRosterDocName(groupId),
      parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
      mutate: (current) => {
        if (current === null) return { nextDoc: null, shouldWrite: false, result: null };
        const failures = [...(current.recentSelectionFailures ?? []), entry].slice(-ACCOUNT_SELECTION_FAILURES_MAX);
        return { nextDoc: { ...current, recentSelectionFailures: failures }, shouldWrite: true, result: null };
      },
    });
  } catch (err: unknown) {
    deps.logger.warn("work_group_selection_failure_not_recorded", { groupId, error: err instanceof Error ? err.name : "unknown" });
  }
}

const BINDING_SKIP_REASONS: ReadonlySet<string> = new Set(["no_target_binding", "adapter_incompatible"]);

/** When every candidate was skipped only for missing or incompatible bindings, explain it with the binding error. */
function bindingOnlyFailure(params: PickSpawnAccountParams, record: AccountSelectionRecord | null): WorkGroupServiceError | null {
  const reasons = Object.keys(record?.skippedByReason ?? {});
  if (reasons.length === 0 || !reasons.every((reason) => BINDING_SKIP_REASONS.has(reason))) return null;
  const { role, program, target } = params.validated;
  const checked = validateRoleAccountBinding({
    role, program, target, accountBindings: params.deps.accountBindings, localCoreId: params.deps.localCoreId,
  });
  return checked.ok ? null : checked;
}

/** Machine key used to resolve bindings; the local machine keeps picking before its core id is known. */
export function resolveSelectionMachineId(target: { readonly isLocal: boolean; readonly hcMachineId: string | null }): string | null {
  return target.hcMachineId ?? (target.isLocal ? LOCAL_MACHINE_CODE : null);
}

export interface PickSpawnAccountParams {
  readonly deps: SpawnWorkGroupDeps;
  readonly input: SpawnWorkGroupInput;
  readonly validated: ValidatedRoleAndTarget;
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly listed: HerdrListResult;
  readonly snapshotCapturedAtMs: number;
  readonly machineCtx: MachineLookupContext;
}

/**
 * Picks the concrete account of a role's account pool before the terminal is launched. Roles without an
 * account pool, `gemini_app` roles (single account) and spawns without a selection runtime keep their role as is.
 */
export async function pickSpawnAccount(params: PickSpawnAccountParams): Promise<SpawnAccountPick | WorkGroupServiceError> {
  const { deps, validated } = params;
  const { role, program, target } = validated;
  const runtime = deps.accountRuntime;
  const unchanged: SpawnAccountPick = { validated, selection: null, reservation: null, accountModelVerified: false };
  const machineId = resolveSelectionMachineId(target);
  if (runtime === undefined || program.mode === "gemini_app" || role.accountAlias === undefined || machineId === null) {
    return unchanged;
  }
  const snapshot = { capturedAtMs: params.snapshotCapturedAtMs, terminals: params.listed.terminals };
  const verifyCandidate = buildCandidateVerifier({
    runtime, program, model: role.model, machine: target.hcMachineName, machineId,
    localCoreId: deps.localCoreId, bindings: deps.accountBindings,
  });
  const result = await selectAccountForRole({
    runtime, role, aiProgram: program, model: role.model, targetMachineId: machineId,
    targetMachineKey: target.hcMachineName, localCoreId: deps.localCoreId, bindings: deps.accountBindings,
    aiPrograms: params.aiPrograms, allRoles: params.roles, snapshot,
    offlineMembers: await loadOfflineMembers(deps, params.listed, snapshot, params.machineCtx),
    ...(verifyCandidate !== undefined ? { verifyCandidate } : {}),
  });
  if (!result.ok) {
    await recordSelectionFailure(deps, params.input.groupId, role.id, result.code, result.message, result.record);
    const bindingError = bindingOnlyFailure(params, result.record);
    return bindingError ?? { ok: false, code: "INVALID_INPUT", field: "role", message: result.message };
  }
  return {
    validated: { role: { ...role, accountAlias: result.accountAlias }, program, target },
    selection: result.record, reservation: result.reservation, accountModelVerified: verifyCandidate !== undefined,
  };
}
