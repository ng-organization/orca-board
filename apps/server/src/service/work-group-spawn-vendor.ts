import {
  resolveModelVendor,
  type AiProgramEntry,
  type RoleEntry,
  type WorkGroupRosterDoc,
  type WorkflowNode,
} from "@orca-board/contract";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { WorkGroupServiceError } from "./work-group-access.ts";
import {
  evaluateVendorDifference,
  listTargetDeviceModels,
  type TargetModelCheckResult,
  type VendorCheckPeer,
} from "./work-group-model-check.ts";
import { isSideTaskRole } from "./work-group-side-role.ts";
import { sameTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

function invalidInput(field: string, message: string): WorkGroupServiceError {
  return { ok: false, code: "INVALID_INPUT", field, message };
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
  readonly herdrClient: Pick<HerdrClientPort, "execOnMachine">;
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

export async function collectAvailableVendors(params: {
  readonly herdrClient: Pick<HerdrClientPort, "execOnMachine">;
  readonly hcMachineName: string;
  readonly primaryProgram?: AiProgramEntry;
  readonly primaryModelCheck?: TargetModelCheckResult;
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly roles: readonly RoleEntry[];
}): Promise<{ readonly ok: true; readonly vendors: string[] } | WorkGroupServiceError> {
  const vendors = new Set<string>();
  const dummyCheck: TargetModelCheckResult = { ok: true, verified: false, reason: "no_model_check_command" };
  for (const program of params.aiPrograms) {
    const res = await collectOneProgramVendors({
      herdrClient: params.herdrClient,
      hcMachineName: params.hcMachineName,
      primaryProgram: params.primaryProgram ?? program,
      primaryModelCheck: params.primaryModelCheck ?? dummyCheck,
      roles: params.roles,
      vendors,
      program,
    });
    if (!res.ok) return res;
  }
  return { ok: true, vendors: [...vendors] };
}

export interface EvaluateSpawnVendorParams {
  readonly herdrClient: HerdrClientPort;
  readonly hcMachineName: string;
  readonly role: RoleEntry;
  readonly primaryProgram: AiProgramEntry;
  readonly primaryModelCheck: TargetModelCheckResult;
  readonly mergedRoster: WorkGroupRosterDoc;
  readonly terminals: readonly HerdrTerminal[];
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly machineCtx: MachineLookupContext;
  readonly workflowNode?: WorkflowNode;
}

export async function evaluateSpawnVendorRules(
  params: EvaluateSpawnVendorParams,
): Promise<{ readonly ok: true; readonly degradedToSameVendor: boolean; readonly warning?: string } | WorkGroupServiceError> {
  const vendorNode =
    params.workflowNode !== undefined && params.workflowNode.checks.includes("vendor_differs_from_worker")
      ? params.workflowNode
      : undefined;
  const workerRoleIds =
    vendorNode !== undefined
      ? params.roles.filter((r) => r.toolPolicy === "worker").map((r) => r.id)
      : [];
  const mustDifferIds =
    vendorNode !== undefined
      ? [...new Set([...workerRoleIds, ...params.role.mustDifferVendorFrom])]
      : params.role.mustDifferVendorFrom;
  if (mustDifferIds.length === 0) {
    return { ok: true, degradedToSameVendor: false };
  }
  const peers = collectGroupPeers(params.mergedRoster, params.terminals, params.roles, params.machineCtx);
  const availableRes = await collectAvailableVendors({
    herdrClient: params.herdrClient,
    hcMachineName: params.hcMachineName,
    primaryProgram: params.primaryProgram,
    primaryModelCheck: params.primaryModelCheck,
    aiPrograms: params.aiPrograms,
    roles: params.roles.filter((r) => !isSideTaskRole(r)),
  });
  if (!availableRes.ok) return availableRes;
  if (vendorNode !== undefined && workerRoleIds.length > 0) {
    const workerRes = evaluateVendorDifference({
      role: { ...params.role, mustDifferVendorFrom: workerRoleIds },
      peers,
      programs: params.aiPrograms,
      availableVendors: availableRes.vendors,
    });
    if (!workerRes.ok) {
      return invalidInput(
        "workflowNode",
        `Workflow node "${vendorNode.id}" check "vendor_differs_from_worker" failed: ${workerRes.message}`,
      );
    }
  }
  const vendorRes = evaluateVendorDifference({
    role: { ...params.role, mustDifferVendorFrom: [...mustDifferIds] },
    peers,
    programs: params.aiPrograms,
    availableVendors: availableRes.vendors,
  });
  if (!vendorRes.ok) return invalidInput("role", vendorRes.message);
  return {
    ok: true,
    degradedToSameVendor: vendorRes.degradedToSameVendor,
    ...(vendorRes.warning !== undefined ? { warning: vendorRes.warning } : {}),
  };
}
