import {
  resolveModelVendor,
  type AiProgramEntry,
  type RoleCandidateSkipReason,
  type RoleEntry,
  type RoleFallback,
  type WorkGroupRosterDoc,
  type WorkflowNode,
} from "@orca-board/contract";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { WorkGroupServiceError } from "./work-group-access.ts";
import {
  describeModelCheckFailure,
  evaluateVendorDifference,
  listTargetDeviceModels,
  type TargetModelCheckResult,
  type VendorCheckPeer,
} from "./work-group-model-check.ts";
import { normalizeVendorName } from "./work-group-vendor-check.ts";
import { isSideTaskRole } from "./work-group-side-role.ts";
import { sameTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

/** A refusal that only rules out this launch candidate carries `skipReason`; without it the whole spawn stops. */
export type SpawnCheckRefusal = WorkGroupServiceError & { readonly skipReason?: RoleCandidateSkipReason };

function invalidInput(field: string, message: string): WorkGroupServiceError {
  return { ok: false, code: "INVALID_INPUT", field, message };
}

interface GroupPeer extends VendorCheckPeer {
  readonly rootRoleId: string;
  readonly issueNumber: number | null;
}

interface GroupPeerParams {
  /** Every member of the group, finished ones included. */
  readonly mergedRoster: WorkGroupRosterDoc;
  readonly terminals: readonly HerdrTerminal[];
  readonly roles: readonly RoleEntry[];
  readonly machineCtx: MachineLookupContext;
  readonly issueNumber?: number;
}

function rootRoleIdOf(roleId: string, roles: readonly RoleEntry[]): string {
  return roles.find((entry) => entry.id === roleId)?.rootRoleId ?? roleId;
}

function parseMemberTicket(raw: string | undefined): number | null {
  if (raw === undefined || !/^[1-9]\d*$/u.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function findCleanupIssueNumber(
  member: WorkGroupRosterDoc["members"][number],
  roster: WorkGroupRosterDoc,
): number | null {
  if (member.agentId !== undefined) {
    const byAgent =
      roster.pendingCleanupDirs.find((entry) => entry.agentId === member.agentId)?.issueNumber ??
      roster.isolatedSessions.find((entry) => entry.agentId === member.agentId)?.issueNumber;
    if (byAgent !== undefined) return byAgent;
  }
  if (member.stagedDir === undefined) return null;
  const byDir = roster.pendingCleanupDirs.find(
    (entry) => entry.agentId === undefined && entry.dirPath === member.stagedDir,
  );
  return byDir?.issueNumber ?? null;
}

function resolveExitedMemberClosedIssue(
  member: WorkGroupRosterDoc["members"][number],
  terminal: HerdrTerminal | undefined,
  roster: WorkGroupRosterDoc,
): number | null {
  if (member.closed !== undefined) return member.closed.issueNumber;
  const memberIssue = parseMemberTicket(terminal?.labels["orca.ticket"]) ?? findCleanupIssueNumber(member, roster);
  return memberIssue !== null && roster.completedIssues.includes(memberIssue) ? memberIssue : null;
}

function isExcludedClosedIssueMember(
  member: WorkGroupRosterDoc["members"][number],
  terminal: HerdrTerminal | undefined,
  roster: WorkGroupRosterDoc,
  targetIssue: number,
): boolean {
  if (terminal?.state === "live") return false;
  const closedIssue = resolveExitedMemberClosedIssue(member, terminal, roster);
  return closedIssue !== null && closedIssue !== targetIssue;
}

function resolveMemberIssueNumber(
  member: WorkGroupRosterDoc["members"][number],
  terminal: HerdrTerminal | undefined,
  roster: WorkGroupRosterDoc,
): number | null {
  return member.closed?.issueNumber ?? parseMemberTicket(terminal?.labels["orca.ticket"]) ?? findCleanupIssueNumber(member, roster);
}

function collectGroupPeers({ mergedRoster, terminals, roles, machineCtx, issueNumber }: GroupPeerParams): GroupPeer[] {
  const targetIssue = issueNumber ?? mergedRoster.issueNumber;
  const peers: GroupPeer[] = [];
  for (const member of mergedRoster.members) {
    const terminal = terminals.find(
      (t) => sameTerminalRef(t.address, member.address, machineCtx) || sameTerminalRef(t.address, member.terminalId, machineCtx),
    );
    if (isExcludedClosedIssueMember(member, terminal, mergedRoster, targetIssue)) continue;
    const defaults = roles.find((r) => r.id === member.role);
    const aiProgram = member.aiProgram ?? member.closed?.aiProgram ?? terminal?.labels["orca.provider"] ?? defaults?.aiProgram;
    const model = member.model ?? member.closed?.model ?? terminal?.labels["orca.model"] ?? defaults?.model;
    if (aiProgram !== undefined && model !== undefined) {
      peers.push({
        roleId: member.role,
        rootRoleId: member.rootRoleId ?? rootRoleIdOf(member.role, roles),
        aiProgram,
        model,
        issueNumber: resolveMemberIssueNumber(member, terminal, mergedRoster),
      });
    }
  }
  return peers;
}

/** Whether a member of that root role, running or finished, actually uses a model of that vendor. */
export function peerVendorMatches(
  params: GroupPeerParams & { readonly when: NonNullable<RoleFallback["when"]>; readonly aiPrograms: readonly AiProgramEntry[] },
): boolean {
  const { role, vendor } = params.when.peerVendorIs;
  const root = rootRoleIdOf(role, params.roles);
  return collectGroupPeers(params).some((peer) => {
    const program = params.aiPrograms.find((entry) => entry.id === peer.aiProgram);
    const actual = program === undefined ? null : resolveModelVendor(peer.model, program);
    return peer.rootRoleId === root && actual !== null && normalizeVendorName(actual) === normalizeVendorName(vendor);
  });
}

function isWorkerPeer(peer: GroupPeer, roles: readonly RoleEntry[]): boolean {
  return peer.rootRoleId === "worker" || roles.some((entry) => entry.id === peer.roleId && entry.toolPolicy === "worker");
}

/** Peers whose root role the role must differ from, or whose own rule names the role's root. */
function peersRequiredToDiffer(role: RoleEntry, peers: readonly GroupPeer[], roles: readonly RoleEntry[]): GroupPeer[] {
  const ownRoot = role.rootRoleId ?? role.id;
  const mustDifferFrom = new Set(role.mustDifferVendorFrom.map((id) => rootRoleIdOf(id, roles)));
  const differsFromWorkerPolicy = mustDifferFrom.has("worker");
  return peers.filter((peer) => {
    const peerRules = roles.find((entry) => entry.id === peer.roleId)?.mustDifferVendorFrom ?? [];
    return (
      mustDifferFrom.has(peer.rootRoleId) ||
      (differsFromWorkerPolicy && isWorkerPeer(peer, roles)) ||
      peerRules.some((id) => rootRoleIdOf(id, roles) === ownRoot)
    );
  });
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
      `Cannot verify available model vendors because AI program "${params.program.id}" model check failed on "${params.hcMachineName}" (${describeModelCheckFailure(listed)}). Refusing to downgrade vendor check.`,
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

export interface SpawnVendorRuleParams extends GroupPeerParams {
  readonly role: RoleEntry;
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly workflowNode?: WorkflowNode;
}

type SpawnVendorResult =
  | { readonly ok: true; readonly degradedToSameVendor: boolean; readonly sameVendorReview: boolean; readonly warning?: string }
  | SpawnCheckRefusal;

function compareWithPeers(params: SpawnVendorRuleParams, peers: readonly GroupPeer[], availableVendors: readonly string[]) {
  return evaluateVendorDifference({
    role: { ...params.role, mustDifferVendorFrom: peers.map((peer) => peer.roleId) },
    peers, programs: params.aiPrograms, availableVendors,
  });
}

function vendorRefusal(field: string, message: string, reason: string): SpawnCheckRefusal {
  const skippable = reason === "same_vendor_conflict" || reason === "same_model_conflict";
  return { ...invalidInput(field, message), ...(skippable ? { skipReason: reason } : {}) };
}

function isReviewOrVerifierRole(role: RoleEntry): boolean {
  const root = role.rootRoleId ?? role.id;
  return root === "reviewer" || root === "verifier" || role.toolPolicy === "verifier";
}

function resolveNormalizedPeerVendor(
  programId: string,
  model: string,
  aiPrograms: readonly AiProgramEntry[],
): string | null {
  const program = aiPrograms.find((entry) => entry.id === programId);
  const raw = program === undefined ? null : resolveModelVendor(model, program);
  if (raw === null) return null;
  const normalized = normalizeVendorName(raw);
  return normalized.length > 0 ? normalized : null;
}

function isSameVendorAsGroupWorker(
  params: SpawnVendorRuleParams,
  peers: readonly GroupPeer[],
  degradedToSameVendor: boolean,
): boolean {
  if (degradedToSameVendor || !isReviewOrVerifierRole(params.role)) return false;
  const ownVendor = resolveNormalizedPeerVendor(params.role.aiProgram, params.role.model, params.aiPrograms);
  if (ownVendor === null) return false;
  const targetIssue = params.issueNumber ?? params.mergedRoster.issueNumber;
  return peers.some(
    (peer) =>
      (peer.issueNumber === null || peer.issueNumber === targetIssue) &&
      isWorkerPeer(peer, params.roles) &&
      resolveNormalizedPeerVendor(peer.aiProgram, peer.model, params.aiPrograms) === ownVendor,
  );
}

/**
 * Compares the role with the group's members, touching no device. The same vendor is only let through when it is
 * the single entry of `availableVendors`; pass an empty list to refuse it outright.
 */
export function checkSpawnVendorRules(params: SpawnVendorRuleParams, availableVendors: readonly string[]): SpawnVendorResult {
  const peers = collectGroupPeers(params);
  const required = peersRequiredToDiffer(params.role, peers, params.roles);
  const node = params.workflowNode?.checks.includes("vendor_differs_from_worker") === true ? params.workflowNode : undefined;
  if (node !== undefined) {
    const requiredWorkers = required.filter((peer) => isWorkerPeer(peer, params.roles));
    const nodeRes = compareWithPeers(params, requiredWorkers, availableVendors);
    if (!nodeRes.ok) {
      const message = `Workflow node "${node.id}" check "vendor_differs_from_worker" failed: ${nodeRes.message}`;
      return vendorRefusal("workflowNode", message, nodeRes.reason);
    }
  }
  const res = compareWithPeers(params, required, availableVendors);
  if (!res.ok) return vendorRefusal("role", res.message, res.reason);
  return {
    ok: true,
    degradedToSameVendor: res.degradedToSameVendor,
    sameVendorReview: isSameVendorAsGroupWorker(params, peers, res.degradedToSameVendor),
    ...(res.warning !== undefined ? { warning: res.warning } : {}),
  };
}

export interface EvaluateSpawnVendorParams extends SpawnVendorRuleParams {
  readonly herdrClient: HerdrClientPort;
  readonly hcMachineName: string;
  readonly primaryProgram: AiProgramEntry;
  readonly primaryModelCheck: TargetModelCheckResult;
  /** Vendors already known to be usable; left out, the device is asked when the same vendor turns up. */
  readonly availableVendors?: readonly string[];
}

export async function evaluateSpawnVendorRules(params: EvaluateSpawnVendorParams): Promise<SpawnVendorResult> {
  const known = checkSpawnVendorRules(params, params.availableVendors ?? []);
  if (known.ok || known.skipReason !== "same_vendor_conflict" || params.availableVendors !== undefined) return known;
  const availableRes = await collectAvailableVendors({
    herdrClient: params.herdrClient,
    hcMachineName: params.hcMachineName,
    primaryProgram: params.primaryProgram,
    primaryModelCheck: params.primaryModelCheck,
    aiPrograms: params.aiPrograms,
    roles: params.roles.filter((r) => !isSideTaskRole(r)),
  });
  return availableRes.ok ? checkSpawnVendorRules(params, availableRes.vendors) : availableRes;
}
