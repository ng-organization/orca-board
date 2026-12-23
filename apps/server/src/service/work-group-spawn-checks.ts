import {
  LOCAL_MACHINE_CODE,
  isMasterPinnedRole,
  resolveRoleTargetMachine,
  type AiProgramEntry,
  type CheckWorkGroupDeviceInput,
  type CheckWorkGroupDeviceOutput,
  type MachineCode,
  type ProjectOverridesTable,
  type RepoAllowedMergeMethods,
  type RoleEntry,
  type SpawnWorkGroupInput,
  type WorkGroupRosterDoc,
  type WorkflowNode,
} from "@orca-board/contract";
import { failureCode } from "../adapters/failure-code.ts";
import type { HerdrClientPort, HerdrMachineView, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import type { WorkGroupResult, WorkGroupServiceError } from "./work-group-access.ts";
import { DocBackendUnavailableError } from "./work-group-doc-cas.ts";
import { describeModelCheckFailure, verifyTargetDeviceModelUncached, type ProgramMissingProbe, type TargetModelCheckResult } from "./work-group-model-check.ts";
import {
  checkMergeMethodAllowed,
  runPretestsWorkflowGate,
  type MergeMethodOverrideOrigin,
} from "./work-group-node-checks.ts";
import {
  formatPreflightRefusalMessage,
  runControllerDevicePreflight,
} from "./work-group-preflight-expected.ts";
import { evaluateSpawnVendorRules, type SpawnCheckRefusal } from "./work-group-spawn-vendor.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";

export interface ResolvedSpawnTargetMachine {
  readonly isLocal: boolean;
  readonly machineCode: MachineCode;
  readonly hcMachineName: string;
  readonly hcMachineId: string | null;
}

export interface ValidatedRoleAndTarget {
  readonly role: RoleEntry;
  readonly program: AiProgramEntry;
  readonly target: ResolvedSpawnTargetMachine;
}

export interface SpawnPreCheckOutcome {
  readonly degradedToSameVendor: boolean;
  readonly modelCheckUnverified: boolean;
  readonly warning?: string;
}

function invalidInput(field: string, message: string): WorkGroupServiceError {
  return { ok: false, code: "INVALID_INPUT", field, message };
}

export function resolveTargetMachineFromViews(params: {
  readonly rawMachine: string;
  readonly machines: readonly HerdrMachineView[];
  readonly boardService: Pick<BoardService, "listMachineStates">;
  readonly store: Pick<StoragePort, "ensureMachineCode">;
  readonly nowIso: string;
  readonly localCoreId?: string | null;
}): { readonly ok: true; readonly target: ResolvedSpawnTargetMachine } | WorkGroupServiceError {
  if (params.rawMachine === LOCAL_MACHINE_CODE) {
    return {
      ok: true,
      target: {
        isLocal: true,
        machineCode: LOCAL_MACHINE_CODE,
        hcMachineName: LOCAL_MACHINE_CODE,
        hcMachineId: params.localCoreId ?? null,
      },
    };
  }
  for (const view of params.machines) {
    const code = params.store.ensureMachineCode({
      hcMachineId: view.id, hcSession: view.session ?? "", hcName: view.name, nowIso: params.nowIso,
    });
    if (view.name === params.rawMachine || view.id === params.rawMachine || code === params.rawMachine) {
      if (view.state !== "connected") {
        return invalidInput("machine", `Target machine "${view.name}" is not connected (state: ${view.state}).`);
      }
      return { ok: true, target: { isLocal: false, machineCode: code, hcMachineName: view.name, hcMachineId: view.id } };
    }
  }
  const cached = params.boardService.listMachineStates().find(
    (m) => m.hcMachineName === params.rawMachine || m.hcMachineId === params.rawMachine || m.machineCode === params.rawMachine,
  );
  if (cached !== undefined) {
    if (cached.state !== "connected") {
      return invalidInput("machine", `Target machine "${cached.hcMachineName}" is not connected (state: ${cached.state}).`);
    }
    return {
      ok: true,
      target: { isLocal: false, machineCode: cached.machineCode, hcMachineName: cached.hcMachineName, hcMachineId: cached.hcMachineId },
    };
  }
  return invalidInput("machine", `Unknown target machine "${params.rawMachine}".`);
}

class EntryStepError extends Error {
  readonly step: string;

  constructor(step: string, cause: unknown) {
    super(`${step} failed`, { cause });
    this.step = step;
  }
}

/** Names the step a call belongs to, for `entryFailure` to report when it fails. */
export async function atEntryStep<T>(step: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err: unknown) {
    throw new EntryStepError(step, err);
  }
}

/** Answers and logs an unexpected error as the step and a code; only wording that is entirely our own is repeated. */
export function entryFailure(logger: ServerLogger, entry: string, err: unknown): WorkGroupServiceError {
  const [step, cause] = err instanceof EntryStepError ? [err.step, err.cause] : [entry, err];
  const message = cause instanceof DocBackendUnavailableError ? `${step} failed: ${cause.message}` : `${step} failed (${failureCode(cause)})`;
  logger.warn("work_group_service_error", { error: message });
  return { ok: false, code: "BACKEND_UNAVAILABLE", message };
}

interface CheckWorkGroupDeviceDeps {
  readonly herdrClient: HerdrClientPort;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly logger: ServerLogger;
  readonly nowIso: string;
}

export async function checkWorkGroupDeviceImpl(
  deps: CheckWorkGroupDeviceDeps,
  input: CheckWorkGroupDeviceInput,
): Promise<WorkGroupResult<CheckWorkGroupDeviceOutput>> {
  try {
    return await checkDeviceNow(deps, input);
  } catch (err: unknown) {
    return entryFailure(deps.logger, "Checking the device", err);
  }
}

async function checkDeviceNow(
  deps: CheckWorkGroupDeviceDeps,
  input: CheckWorkGroupDeviceInput,
): Promise<WorkGroupResult<CheckWorkGroupDeviceOutput>> {
  let hcMachineName = input.machine;
  if (input.machine !== LOCAL_MACHINE_CODE) {
    const machines = await atEntryStep("Listing machines", () => deps.herdrClient.listMachines());
    const resolved = resolveTargetMachineFromViews({
      rawMachine: input.machine, machines, boardService: deps.boardService, store: deps.store, nowIso: deps.nowIso,
    });
    if (resolved.ok) hcMachineName = resolved.target.hcMachineName;
  }
  const result = await runControllerDevicePreflight(deps.herdrClient, hcMachineName);
  return {
    ok: true,
    output: {
      ok: result.ok,
      machine: hcMachineName,
      checks: [...result.checks],
      ...(result.message !== undefined ? { message: result.message } : {}),
    },
  };
}

export function validateSpawnRoleAndTarget(params: {
  readonly input: SpawnWorkGroupInput;
  readonly role: RoleEntry;
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly machines: readonly HerdrMachineView[];
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly nowIso: string;
  readonly localCoreId?: string | null;
}): { readonly ok: true; readonly value: ValidatedRoleAndTarget } | WorkGroupServiceError {
  const { role } = params;
  const program = params.aiPrograms.find((p) => p.id === role.aiProgram);
  if (program === undefined) return invalidInput("role", `Role "${role.id}" references unknown AI program "${role.aiProgram}".`);
  if (role.invocation !== program.mode) {
    return invalidInput("role", `Role "${role.id}" invocation "${role.invocation}" does not match AI program "${program.id}" mode "${program.mode}".`);
  }
  if (isMasterPinnedRole(role) && params.input.machine !== undefined && params.input.machine !== LOCAL_MACHINE_CODE) {
    return invalidInput("machine", `Role "${role.id}" is pinned to master machine m1 and cannot be spawned on remote machine "${params.input.machine}".`);
  }
  const effectiveRawMachine = params.input.machine ?? resolveRoleTargetMachine(role, program);
  if (isMasterPinnedRole(role) && effectiveRawMachine !== LOCAL_MACHINE_CODE) {
    return invalidInput("machine", `Role "${role.id}" must run on master machine m1 (got "${effectiveRawMachine}").`);
  }
  const targetRes = resolveTargetMachineFromViews({
    rawMachine: effectiveRawMachine, machines: params.machines, boardService: params.boardService,
    store: params.store, nowIso: params.nowIso, ...(params.localCoreId !== undefined ? { localCoreId: params.localCoreId } : {}),
  });
  if (!targetRes.ok) return targetRes;
  return { ok: true, value: { role, program, target: targetRes.target } };
}

function combineWarnings(first: string | undefined, second: string | undefined): string | undefined {
  if (first !== undefined && second !== undefined) return `${first}; ${second}`;
  return first ?? second;
}

export interface RunSpawnPreChecksParams {
  readonly herdrClient: HerdrClientPort;
  readonly validated: ValidatedRoleAndTarget;
  readonly mergedRoster: WorkGroupRosterDoc;
  readonly terminals: readonly HerdrTerminal[];
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly machineCtx: MachineLookupContext;
  readonly workflowNode?: WorkflowNode;
  readonly pretests?: SpawnWorkGroupInput["pretests"];
  readonly repoAllowedMergeMethods?: RepoAllowedMergeMethods;
  readonly repoSlug?: string;
  readonly projectId?: string;
  readonly projectOverrides?: ProjectOverridesTable;
  readonly projectMergeMethodOrigins?: Readonly<Record<string, MergeMethodOverrideOrigin>>;
  /** True when the picked account already passed its own wrapped model check, replacing the default-account check. */
  readonly accountModelVerified?: boolean;
  /** Vendors a same-vendor launch may be judged against; left out, the target device is asked. */
  readonly availableVendors?: readonly string[];
  /** Asked about programs without a model list, which are otherwise taken to be installed. */
  readonly isProgramMissing?: ProgramMissingProbe;
  readonly logger?: ServerLogger;
}

function runMergeMethodWorkflowGate(params: RunSpawnPreChecksParams): WorkGroupServiceError | null {
  const node = params.workflowNode;
  if (node === undefined || !node.checks.includes("merge_method_allowed")) {
    return null;
  }
  if (params.repoAllowedMergeMethods === undefined) {
    return invalidInput(
      "workflowNode",
      `Workflow node "${node.id}" check "merge_method_allowed" requires repository allowed merge methods (repoAllowedMergeMethods).`,
    );
  }
  const mergeRes = checkMergeMethodAllowed({
    repoAllowed: params.repoAllowedMergeMethods,
    ...(params.repoSlug !== undefined ? { repoSlug: params.repoSlug } : {}),
    ...(params.projectId !== undefined ? { projectId: params.projectId } : {}),
    ...(params.projectOverrides !== undefined ? { projectOverrides: params.projectOverrides } : {}),
    ...(params.projectMergeMethodOrigins !== undefined ? { projectMergeMethodOrigins: params.projectMergeMethodOrigins } : {}),
  });
  return mergeRes.ok
    ? null
    : invalidInput("workflowNode", `Workflow node "${node.id}" check "merge_method_allowed" failed: ${mergeRes.message}`);
}

async function runModelAvailabilityCheck(
  params: RunSpawnPreChecksParams,
): Promise<{ readonly ok: true; readonly check: Extract<TargetModelCheckResult, { readonly ok: true }> } | SpawnCheckRefusal> {
  const { role, program, target } = params.validated;
  const modelNode =
    params.workflowNode !== undefined && params.workflowNode.checks.includes("model_id_available")
      ? params.workflowNode
      : undefined;
  const modelCheck: TargetModelCheckResult = params.accountModelVerified === true
    ? { ok: true, verified: true }
    : await verifyTargetDeviceModelUncached(params.herdrClient, {
      machine: target.hcMachineName,
      program,
      model: role.model,
      requireVerified: modelNode !== undefined,
    });
  if (modelCheck.ok) {
    if (modelCheck.verified || (await params.isProgramMissing?.(target.hcMachineName, program)) !== true) return { ok: true, check: modelCheck };
    return {
      ...invalidInput("role", `AI program "${program.id}" of role "${role.id}" is not installed on "${target.hcMachineName}".`),
      skipReason: "command_not_installed",
    };
  }
  const failure = `Model check failed on machine "${target.hcMachineName}" for AI program "${program.id}" and model "${role.model}": ${describeModelCheckFailure(modelCheck)}`;
  const [field, message] = modelNode !== undefined
    ? ["workflowNode", `Workflow node "${modelNode.id}" check "model_id_available" failed: ${failure}`]
    : ["role", failure];
  // Nothing is known about the model: the setting is missing, and moving on to another candidate would hide that.
  if (modelCheck.reason === "no_model_check_command") return invalidInput(field, `${message}. Set model_check_command of [ai_programs.${program.id}].`);
  return { ...invalidInput(field, message), skipReason: modelCheck.reason === "command_not_installed" ? "command_not_installed" : "model_not_available" };
}

export async function runSpawnPreChecks(
  params: RunSpawnPreChecksParams,
): Promise<{ readonly ok: true; readonly value: SpawnPreCheckOutcome } | SpawnCheckRefusal> {
  const { role, program, target } = params.validated;
  const preflight = await runControllerDevicePreflight(params.herdrClient, target.hcMachineName);
  if (!preflight.ok) return invalidInput("machine", formatPreflightRefusalMessage(preflight));

  const modelRes = await runModelAvailabilityCheck(params);
  if (!modelRes.ok) return modelRes;
  const modelCheck = modelRes.check;

  if (params.workflowNode !== undefined && params.workflowNode.checks.includes("pretests_unchanged")) {
    const pretestsRes = await runPretestsWorkflowGate(params.herdrClient, target.hcMachineName, params.workflowNode, params.pretests);
    if (!pretestsRes.ok) return pretestsRes;
  }

  const mergeGateError = runMergeMethodWorkflowGate(params);
  if (mergeGateError !== null) return mergeGateError;

  const modelCheckUnverified = !modelCheck.verified;
  let modelWarning: string | undefined;
  if (modelCheckUnverified) {
    modelWarning = `Model "${role.model}" for AI program "${program.id}" on "${target.hcMachineName}" was not verified (no model_check_command configured).`;
    params.logger?.warn("work_group_spawn_model_unverified", {
      groupId: params.mergedRoster.groupId, role: role.id, aiProgram: program.id, model: role.model, machine: target.hcMachineName, reason: modelCheck.reason,
    });
  }

  const vendorRes = await evaluateSpawnVendorRules({
    herdrClient: params.herdrClient,
    hcMachineName: target.hcMachineName,
    role,
    primaryProgram: program,
    primaryModelCheck: modelCheck,
    mergedRoster: params.mergedRoster,
    terminals: params.terminals,
    roles: params.roles,
    aiPrograms: params.aiPrograms,
    machineCtx: params.machineCtx,
    ...(params.availableVendors !== undefined ? { availableVendors: params.availableVendors } : {}),
    ...(params.workflowNode !== undefined ? { workflowNode: params.workflowNode } : {}),
  });
  if (!vendorRes.ok) return vendorRes;
  const warning = combineWarnings(modelWarning, vendorRes.warning);
  return {
    ok: true,
    value: {
      degradedToSameVendor: vendorRes.degradedToSameVendor,
      modelCheckUnverified,
      ...(warning !== undefined ? { warning } : {}),
    },
  };
}
