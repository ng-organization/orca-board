import {
  LOCAL_MACHINE_CODE,
  isMasterPinnedRole,
  resolveModelVendor,
  resolveRoleTargetMachine,
  type AiProgramEntry,
  type CheckWorkGroupDeviceInput,
  type CheckWorkGroupDeviceOutput,
  type MachineCode,
  type RoleEntry,
  type SpawnWorkGroupInput,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrClientPort, HerdrMachineView, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import type { WorkGroupResult, WorkGroupServiceError } from "./work-group-access.ts";
import {
  evaluateVendorDifference,
  listTargetDeviceModels,
  verifyTargetDeviceModelUncached,
  type TargetModelCheckResult,
  type VendorCheckPeer,
} from "./work-group-model-check.ts";
import {
  formatPreflightRefusalMessage,
  runControllerDevicePreflight,
} from "./work-group-preflight-expected.ts";
import { sameTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

interface ResolvedSpawnTargetMachine {
  readonly isLocal: boolean;
  readonly machineCode: MachineCode;
  readonly hcMachineName: string;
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

function resolveTargetMachineFromViews(params: {
  readonly rawMachine: string;
  readonly machines: readonly HerdrMachineView[];
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly nowIso: string;
}): { readonly ok: true; readonly target: ResolvedSpawnTargetMachine } | WorkGroupServiceError {
  if (params.rawMachine === LOCAL_MACHINE_CODE) {
    return {
      ok: true,
      target: { isLocal: true, machineCode: LOCAL_MACHINE_CODE, hcMachineName: LOCAL_MACHINE_CODE },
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
      return { ok: true, target: { isLocal: false, machineCode: code, hcMachineName: view.name } };
    }
  }
  const cached = params.boardService.listMachineStates().find(
    (m) => m.hcMachineName === params.rawMachine || m.hcMachineId === params.rawMachine || m.machineCode === params.rawMachine,
  );
  if (cached !== undefined) {
    if (cached.state !== "connected") {
      return invalidInput("machine", `Target machine "${cached.hcMachineName}" is not connected (state: ${cached.state}).`);
    }
    return { ok: true, target: { isLocal: false, machineCode: cached.machineCode, hcMachineName: cached.hcMachineName } };
  }
  return invalidInput("machine", `Unknown target machine "${params.rawMachine}".`);
}

export async function checkWorkGroupDeviceImpl(
  deps: {
    readonly herdrClient: HerdrClientPort;
    readonly boardService: BoardService;
    readonly store: StoragePort;
    readonly nowIso: string;
  },
  input: CheckWorkGroupDeviceInput,
): Promise<WorkGroupResult<CheckWorkGroupDeviceOutput>> {
  let hcMachineName = input.machine;
  if (input.machine !== LOCAL_MACHINE_CODE) {
    const machines = await deps.herdrClient.listMachines();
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
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly machines: readonly HerdrMachineView[];
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly nowIso: string;
}): { readonly ok: true; readonly value: ValidatedRoleAndTarget } | WorkGroupServiceError {
  const role = params.roles.find((r) => r.id === params.input.role);
  if (role === undefined) return invalidInput("role", `Unknown role "${params.input.role}" in orchestration role table.`);
  const program = params.aiPrograms.find((p) => p.id === role.aiProgram);
  if (program === undefined) return invalidInput("role", `Role "${role.id}" references unknown AI program "${role.aiProgram}".`);
  if (role.invocation !== "cli" || program.mode !== "cli") {
    return invalidInput("role", `Role "${role.id}" uses non-CLI invocation "${role.invocation}" (program mode "${program.mode}").`);
  }
  if (isMasterPinnedRole(role) && params.input.machine !== undefined && params.input.machine !== LOCAL_MACHINE_CODE) {
    return invalidInput("machine", `Role "${role.id}" is pinned to master machine m1 and cannot be spawned on remote machine "${params.input.machine}".`);
  }
  const effectiveRawMachine = params.input.machine ?? resolveRoleTargetMachine(role, program);
  if (isMasterPinnedRole(role) && effectiveRawMachine !== LOCAL_MACHINE_CODE) {
    return invalidInput("machine", `Role "${role.id}" must run on master machine m1 (got "${effectiveRawMachine}").`);
  }
  const targetRes = resolveTargetMachineFromViews({
    rawMachine: effectiveRawMachine, machines: params.machines, boardService: params.boardService, store: params.store, nowIso: params.nowIso,
  });
  if (!targetRes.ok) return targetRes;
  return { ok: true, value: { role, program, target: targetRes.target } };
}

function collectGroupPeers(
  mergedRoster: WorkGroupRosterDoc,
  terminals: readonly HerdrTerminal[],
  roles: readonly RoleEntry[],
  machineCtx: MachineLookupContext,
): VendorCheckPeer[] {
  const peers: VendorCheckPeer[] = [];
  for (const member of mergedRoster.members) {
    const live = terminals.find(
      (t) => sameTerminalRef(t.address, member.address, machineCtx) || sameTerminalRef(t.address, member.terminalId, machineCtx),
    );
    const defaults = roles.find((r) => r.id === member.role);
    const aiProgram = member.aiProgram ?? live?.labels["orca.provider"] ?? defaults?.aiProgram;
    const model = member.model ?? live?.labels["orca.model"] ?? defaults?.model;
    if (aiProgram !== undefined && model !== undefined) {
      peers.push({ roleId: member.role, aiProgram, model });
    }
  }
  return peers;
}

function addVendorsFromModels(vendors: Set<string>, models: Iterable<string>, program: AiProgramEntry): void {
  for (const model of models) {
    const vendor = resolveModelVendor(model, program);
    if (vendor !== null) vendors.add(vendor);
  }
}

async function collectOneProgramVendors(params: {
  readonly vendors: Set<string>;
  readonly program: AiProgramEntry;
  readonly herdrClient: HerdrClientPort;
  readonly hcMachineName: string;
  readonly primaryProgram: AiProgramEntry;
  readonly primaryModelCheck: TargetModelCheckResult;
  readonly roles: readonly RoleEntry[];
}): Promise<{ readonly ok: true } | WorkGroupServiceError> {
  if (
    params.program.id === params.primaryProgram.id &&
    params.primaryModelCheck.ok &&
    params.primaryModelCheck.verified &&
    params.primaryModelCheck.models !== undefined
  ) {
    addVendorsFromModels(params.vendors, params.primaryModelCheck.models, params.program);
    return { ok: true };
  }
  if (params.program.modelCheckCommand !== undefined && params.program.modelCheckCommand.length > 0) {
    const listed = await listTargetDeviceModels(params.herdrClient, params.hcMachineName, params.program);
    if (listed.ok) {
      addVendorsFromModels(params.vendors, listed.models, params.program);
      return { ok: true };
    }
    if (listed.reason === "command_not_installed") {
      return { ok: true };
    }
    return invalidInput(
      "role",
      `Cannot verify available model vendors because AI program "${params.program.id}" model check failed on "${params.hcMachineName}" (${listed.reason}): ${listed.message}. Refusing to downgrade vendor check.`,
    );
  }
  const referencedModels = params.roles.filter((r) => r.aiProgram === params.program.id).map((r) => r.model);
  addVendorsFromModels(params.vendors, referencedModels, params.program);
  return { ok: true };
}

async function collectAvailableVendors(params: {
  readonly herdrClient: HerdrClientPort;
  readonly hcMachineName: string;
  readonly primaryProgram: AiProgramEntry;
  readonly primaryModelCheck: TargetModelCheckResult;
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly roles: readonly RoleEntry[];
}): Promise<{ readonly ok: true; readonly vendors: string[] } | WorkGroupServiceError> {
  const vendors = new Set<string>();
  for (const program of params.aiPrograms) {
    const res = await collectOneProgramVendors({ ...params, vendors, program });
    if (!res.ok) return res;
  }
  return { ok: true, vendors: [...vendors] };
}

function combineWarnings(first: string | undefined, second: string | undefined): string | undefined {
  if (first !== undefined && second !== undefined) return `${first}; ${second}`;
  return first ?? second;
}

export async function runSpawnPreChecks(params: {
  readonly herdrClient: HerdrClientPort;
  readonly validated: ValidatedRoleAndTarget;
  readonly mergedRoster: WorkGroupRosterDoc;
  readonly terminals: readonly HerdrTerminal[];
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly machineCtx: MachineLookupContext;
  readonly logger?: ServerLogger;
}): Promise<{ readonly ok: true; readonly value: SpawnPreCheckOutcome } | WorkGroupServiceError> {
  const { role, program, target } = params.validated;
  const preflight = await runControllerDevicePreflight(params.herdrClient, target.hcMachineName);
  if (!preflight.ok) return invalidInput("machine", formatPreflightRefusalMessage(preflight));
  const modelCheck = await verifyTargetDeviceModelUncached(params.herdrClient, {
    machine: target.hcMachineName, program, model: role.model,
  });
  if (!modelCheck.ok) return invalidInput("role", modelCheck.message);
  const modelCheckUnverified = !modelCheck.verified;
  let modelWarning: string | undefined;
  if (modelCheckUnverified) {
    modelWarning = `Model "${role.model}" for AI program "${program.id}" on "${target.hcMachineName}" was not verified (no model_check_command configured).`;
    params.logger?.warn("work_group_spawn_model_unverified", {
      groupId: params.mergedRoster.groupId,
      role: role.id,
      aiProgram: program.id,
      model: role.model,
      machine: target.hcMachineName,
      reason: modelCheck.reason,
    });
  }
  if (role.mustDifferVendorFrom.length === 0) {
    return {
      ok: true,
      value: {
        degradedToSameVendor: false,
        modelCheckUnverified,
        ...(modelWarning !== undefined ? { warning: modelWarning } : {}),
      },
    };
  }

  const peers = collectGroupPeers(params.mergedRoster, params.terminals, params.roles, params.machineCtx);
  const availableRes = await collectAvailableVendors({
    herdrClient: params.herdrClient, hcMachineName: target.hcMachineName,
    primaryProgram: program, primaryModelCheck: modelCheck, aiPrograms: params.aiPrograms, roles: params.roles,
  });
  if (!availableRes.ok) return availableRes;
  const vendorRes = evaluateVendorDifference({
    role, peers, programs: params.aiPrograms, availableVendors: availableRes.vendors,
  });
  if (!vendorRes.ok) return invalidInput("role", vendorRes.message);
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
