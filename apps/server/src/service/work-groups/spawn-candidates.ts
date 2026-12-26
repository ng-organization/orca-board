import {
  describeRoleCandidate, isModelTierAtLeast, resolveRoleCandidates,
  type AiProgramEntry, type FallbackSelection, type RoleCandidate, type RoleCandidateSkipReason,
  type RoleEntry, type RoleIdentity, type SpawnWorkGroupInput, type WorkGroupRosterDoc, type WorkflowNode,
} from "@orca-board/contract";
import type { HerdrListResult } from "../../adapters/herdr-types.ts";
import type { WorkGroupServiceError } from "../work-group-access.ts";
import { createProgramMissingProbe, type ProgramMissingProbe } from "../work-group-model-check.ts";
import { pickSpawnAccount, type SelectionFailure, type SpawnAccountPick } from "../work-group-spawn-account.ts";
import {
  atEntryStep, runSpawnPreChecks, validateSpawnRoleAndTarget,
  type ResolvedSpawnTargetMachine, type SpawnPreCheckOutcome, type ValidatedRoleAndTarget,
} from "../work-group-spawn-checks.ts";
import type { SpawnWorkGroupDeps } from "../work-group-spawn-helpers.ts";
import { buildAndValidateSpawnIdentity, resolveSpawnBackendUrl } from "../work-group-spawn-rollback.ts";
import { checkSpawnVendorRules, peerVendorMatches, type SpawnCheckRefusal } from "../work-group-spawn-vendor.ts";
import {
  checkRoleAccountCommands, resolveSelectionMachineId, selectAndValidateGeminiTarget, validateRoleAccountBinding,
} from "../work-group-spawn-wiring.ts";
import { resolveTerminalRef, type MachineLookupContext } from "../work-group-terminal-address.ts";
import { collectUsableVendors } from "./spawn-candidate-vendors.ts";

export interface SpawnCandidatesContext {
  readonly deps: SpawnWorkGroupDeps;
  readonly input: SpawnWorkGroupInput;
  readonly role: RoleEntry;
  /** The roster including live terminals of the group that never registered. */
  readonly roster: WorkGroupRosterDoc;
  readonly listed: HerdrListResult;
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly workflowNode: WorkflowNode | undefined;
  readonly machineCtx: MachineLookupContext;
  readonly snapshotCapturedAtMs: number;
  /** Runs before the device is checked, and stops the spawn when it fails. A dry run leaves it out: it may write to the device. */
  readonly prepareTarget?: (target: ResolvedSpawnTargetMachine) => Promise<{ readonly ok: true } | WorkGroupServiceError>;
}

interface ProbingContext extends SpawnCandidatesContext {
  /** Shared by the whole evaluation, so each program is looked up once per device. */
  readonly isProgramMissing: ProgramMissingProbe;
  /** The time limit for checking accounts counts from here, over all candidates and both passes. */
  readonly checksStartedAtMs?: number;
}

interface ReadySpawnCandidate {
  readonly validated: ValidatedRoleAndTarget;
  readonly identity: RoleIdentity;
  readonly backendUrl: string;
  readonly preChecks: SpawnPreCheckOutcome;
  /** Holds the only thing taken so far, the account reservation; the caller must release it. */
  readonly pick: SpawnAccountPick;
}

export type SpawnCandidatesResult =
  | { readonly ok: true; readonly ready: ReadySpawnCandidate; readonly fallbackSelection: FallbackSelection }
  /** `failure` is what the roster records about it, if anything. */
  | { readonly ok: false; readonly error: WorkGroupServiceError; readonly failure: SelectionFailure | null };

interface Skip {
  readonly kind: "skip";
  readonly reason: RoleCandidateSkipReason;
  readonly error: WorkGroupServiceError;
  readonly failure: SelectionFailure | null;
}

interface Stop {
  readonly kind: "stop";
  readonly error: WorkGroupServiceError;
  readonly failure?: SelectionFailure;
}

type Attempt =
  | { readonly kind: "ready"; readonly ready: ReadySpawnCandidate }
  | Stop
  | Skip;

interface SkippedCandidate {
  readonly candidate: RoleCandidate;
  readonly skip: Skip;
}

function skipFor(reason: RoleCandidateSkipReason, error: WorkGroupServiceError, failure: SelectionFailure | null = null): Skip {
  return { kind: "skip", reason, error, failure };
}

function invalidRole(message: string): WorkGroupServiceError {
  return { ok: false, code: "INVALID_INPUT", field: "role", message };
}

/** A mistake in the config: switching to the next candidate would hide it, so the spawn stops and names the setting. */
function accountSetupError(candidate: RoleCandidate, error: WorkGroupServiceError): WorkGroupServiceError {
  const table = `[roles.${candidate.role.id}${candidate.fallback === null ? "" : `.fallbacks.${candidate.fallback.id}`}]`;
  const cause = "message" in error ? (error.message ?? error.code) : error.code;
  return invalidRole(
    `Cannot start ${describeRoleCandidate(candidate)}: ${cause} Fix account_alias of ${table}, or machine_id and adapter of its [[account_bindings]] entry.`,
  );
}

function fromRefusal({ skipReason, ...error }: SpawnCheckRefusal): Attempt {
  return skipReason === undefined ? { kind: "stop", error } : skipFor(skipReason, error);
}

function vendorRuleParams(ctx: SpawnCandidatesContext, role: RoleEntry) {
  return {
    role, mergedRoster: ctx.roster, terminals: ctx.listed.terminals, roles: ctx.roles, aiPrograms: ctx.aiPrograms, machineCtx: ctx.machineCtx,
    issueNumber: ctx.input.ticket ?? ctx.roster.issueNumber,
    ...(ctx.workflowNode !== undefined ? { workflowNode: ctx.workflowNode } : {}),
  };
}

type LocateCandidateResult =
  | { readonly ok: true; readonly value: ValidatedRoleAndTarget }
  | (WorkGroupServiceError & { readonly sameMachineMismatch?: boolean });

function resolveGroupLeadMachine(
  ctx: SpawnCandidatesContext,
): { readonly ok: true; readonly machineCode: string } | { readonly ok: false; readonly error: WorkGroupServiceError } {
  const resolved = resolveTerminalRef(ctx.roster.leadTerminalId, ctx.machineCtx);
  if (resolved.isOffline) {
    return {
      ok: false,
      error: invalidRole(
        `Cannot determine or reach the machine for work group lead "${ctx.roster.leadTerminalId}" (state: ${resolved.machineState}).`,
      ),
    };
  }
  const colonIdx = resolved.terminalId.indexOf(":");
  const machineCode = colonIdx > 0 ? resolved.terminalId.slice(0, colonIdx) : "";
  if (machineCode.length === 0) {
    return {
      ok: false,
      error: invalidRole(`Cannot determine the machine for work group lead "${ctx.roster.leadTerminalId}".`),
    };
  }
  return { ok: true, machineCode };
}

function sameMachineMismatchError(ctx: SpawnCandidatesContext, roleId: string, leadMachineCode: string): WorkGroupServiceError & { readonly sameMachineMismatch: true } {
  const leadDevice = ctx.machineCtx.byCode.get(leadMachineCode);
  const leadLabel = leadDevice !== undefined ? `${leadDevice.hcMachineName} (${leadMachineCode})` : leadMachineCode;
  return {
    ...invalidRole(`Role "${roleId}" must run on the same machine as the work group lead: ${leadLabel}.`),
    sameMachineMismatch: true,
  };
}

function locateCandidate(ctx: SpawnCandidatesContext, role: RoleEntry): LocateCandidateResult {
  const leadMachine = resolveGroupLeadMachine(ctx);
  if (!leadMachine.ok) return leadMachine.error;
  const { boardService, store, nowIso, localCoreId } = ctx.deps;
  const located = validateSpawnRoleAndTarget({
    input: ctx.input, role, aiPrograms: ctx.aiPrograms, machines: ctx.listed.machines, boardService, store, nowIso, localCoreId,
  });
  if (!located.ok) return located;
  if (leadMachine.machineCode !== "m1" && located.value.target.machineCode !== leadMachine.machineCode) {
    return sameMachineMismatchError(ctx, role.id, leadMachine.machineCode);
  }
  return located;
}

/**
 * A command a swap tool would cut short stops the spawn before anything of the candidate can run. It is looked at
 * ahead of the vendor rules: a candidate set aside for its vendor comes back only after the model lists were read.
 */
function checkAccountCommands(ctx: SpawnCandidatesContext, candidate: RoleCandidate): Stop | null {
  const located = locateCandidate(ctx, candidate.role);
  // A target that cannot be settled is reported where it always was.
  if (!located.ok) return null;
  const { program, target } = located.value;
  const refused = checkRoleAccountCommands({
    role: candidate.role, program, machineId: resolveSelectionMachineId(target),
    accountBindings: ctx.deps.accountBindings, localCoreId: ctx.deps.localCoreId,
  });
  if (refused === null) return null;
  // Not an account setup error: the command is what has to change, so no advice about account_alias.
  const message = `Cannot start ${describeRoleCandidate(candidate)}: ${refused.message}`;
  return { kind: "stop", error: invalidRole(message), failure: { code: refused.code, message, selection: null } };
}

/** Rules that need no device: the fallback's `when`, the lowest allowed tier, and the vendors already in the group. */
function checkRules(
  ctx: SpawnCandidatesContext, candidate: RoleCandidate, availableVendors: readonly string[],
): Attempt | null {
  const { fallback, role } = candidate;
  const rules = vendorRuleParams(ctx, role);
  if (fallback?.when !== undefined && !peerVendorMatches({ ...rules, when: fallback.when })) {
    const { role: peerRole, vendor } = fallback.when.peerVendorIs;
    return skipFor("when_not_matched", invalidRole(`No "${peerRole}" member of the group uses vendor "${vendor}".`));
  }
  // A table pinned before tiers were recorded has none; its models were checked when the group started.
  const { modelTier, minModelTier } = role;
  if (modelTier !== undefined && minModelTier !== undefined && !isModelTierAtLeast(modelTier, minModelTier)) {
    return skipFor("below_min_model_tier", invalidRole(
      `Model "${role.model}" (tier ${modelTier}) is below min_model_tier "${minModelTier}" of role "${role.id}".`,
    ));
  }
  const dropped = checkAccountCommands(ctx, candidate);
  if (dropped !== null) return dropped;
  const vendorRes = checkSpawnVendorRules(rules, availableVendors);
  return vendorRes.ok ? null : fromRefusal(vendorRes);
}

async function settleTarget(
  ctx: SpawnCandidatesContext, candidate: RoleCandidate, validated: ValidatedRoleAndTarget,
): Promise<ValidatedRoleAndTarget | Skip | Stop> {
  const { deps } = ctx;
  if (validated.program.mode === "gemini_app") {
    const leadMachine = resolveGroupLeadMachine(ctx);
    if (!leadMachine.ok) return { kind: "stop", error: leadMachine.error };
    const { accountBindings, localCoreId, geminiPreflight, boardService, store, nowIso } = deps;
    const res = await atEntryStep("Checking the Gemini app", () => selectAndValidateGeminiTarget({
      input: ctx.input, validated, machines: ctx.listed.machines, accountBindings, localCoreId, geminiPreflight, boardService, store, nowIso,
      lockToTarget: leadMachine.machineCode !== "m1",
    }));
    if (res.ok) {
      if (leadMachine.machineCode !== "m1" && res.value.target.machineCode !== leadMachine.machineCode) {
        return { kind: "stop", error: sameMachineMismatchError(ctx, candidate.role.id, leadMachine.machineCode) };
      }
      return res.value;
    }
    // Only the account setup is reported against the role; everything else means the app cannot be used there.
    if (res.code === "INVALID_INPUT" && res.field === "role") return { kind: "stop", error: accountSetupError(candidate, res) };
    // Whoever writes code never moves from the app to another program on its own (ADR 0033 section 4).
    return validated.role.toolPolicy === "worker" ? { kind: "stop", error: res } : skipFor("command_not_installed", res);
  }
  const { role, program, target } = validated;
  const binding = validateRoleAccountBinding({
    role, program, target, accountBindings: deps.accountBindings, localCoreId: deps.localCoreId,
  });
  return binding.ok ? validated : { kind: "stop", error: accountSetupError(candidate, binding) };
}

async function checkPicked(
  ctx: ProbingContext, candidate: RoleCandidate, pick: SpawnAccountPick, availableVendors: readonly string[],
): Promise<Attempt> {
  const { deps, input, roster } = ctx;
  const validated = await settleTarget(ctx, candidate, pick.validated);
  if ("kind" in validated) return validated;
  const identityRes = buildAndValidateSpawnIdentity({ input, roster, validated });
  if (!identityRes.ok) return { kind: "stop", error: identityRes };
  const backendUrlRes = resolveSpawnBackendUrl(deps, validated.target.isLocal);
  if (!backendUrlRes.ok) return { kind: "stop", error: backendUrlRes };
  const { prepareTarget } = ctx;
  const prepared = prepareTarget === undefined ? undefined : await atEntryStep("Preparing the target device", () => prepareTarget(validated.target));
  if (prepared?.ok === false) return { kind: "stop", error: prepared };
  const { role, ...rules } = vendorRuleParams(ctx, validated.role);
  const preChecks = await atEntryStep("Checking the target device", () => runSpawnPreChecks({
    ...rules, herdrClient: deps.herdrClient, validated: { ...validated, role }, availableVendors, isProgramMissing: ctx.isProgramMissing, logger: deps.logger,
    projectId: roster.projectId, accountModelVerified: pick.accountModelVerified,
    ...(deps.projectOverrides !== undefined ? { projectOverrides: deps.projectOverrides } : {}),
    ...(deps.projectMergeMethodOrigins !== undefined ? { projectMergeMethodOrigins: deps.projectMergeMethodOrigins } : {}),
    ...(input.pretests !== undefined ? { pretests: input.pretests } : {}),
  }));
  if (!preChecks.ok) return fromRefusal(preChecks);
  return {
    kind: "ready",
    ready: { validated, identity: identityRes.identity, backendUrl: backendUrlRes.url, preChecks: preChecks.value, pick },
  };
}

async function tryCandidate(ctx: ProbingContext, candidate: RoleCandidate, availableVendors: readonly string[]): Promise<Attempt> {
  const ruledOut = checkRules(ctx, candidate, availableVendors);
  if (ruledOut !== null) return ruledOut;
  const located = locateCandidate(ctx, candidate.role);
  if (!located.ok) {
    if (located.sameMachineMismatch === true && ctx.input.machine === undefined) {
      return skipFor("when_not_matched", located);
    }
    return { kind: "stop", error: located };
  }
  const pick = await pickSpawnAccount({
    deps: ctx.deps, validated: located.value, aiPrograms: ctx.aiPrograms, listed: ctx.listed,
    snapshotCapturedAtMs: ctx.snapshotCapturedAtMs, machineCtx: ctx.machineCtx,
    ...(ctx.checksStartedAtMs !== undefined ? { checksStartedAtMs: ctx.checksStartedAtMs } : {}),
  });
  if ("skipReason" in pick) {
    const { skipReason, error, failure } = pick;
    return skipReason === null ? { kind: "stop", error: accountSetupError(candidate, error), failure } : skipFor(skipReason, error, failure);
  }
  let ready = false;
  try {
    const attempt = await checkPicked(ctx, candidate, pick, availableVendors);
    ready = attempt.kind === "ready";
    return attempt;
  } finally {
    if (!ready) pick.reservation?.release();
  }
}

function selected(candidate: RoleCandidate, ready: ReadySpawnCandidate, before: readonly SkippedCandidate[]): SpawnCandidatesResult {
  const skipped = before.map((entry) => ({ candidate: entry.candidate.fallback?.id ?? null, reason: entry.skip.reason }));
  return { ok: true, ready, fallbackSelection: { selected: candidate.fallback?.id ?? null, skipped } };
}

function stopped({ error, failure }: Stop): SpawnCandidatesResult {
  return { ok: false, error, failure: failure ?? null };
}

function exhausted(roleId: string, skipped: readonly SkippedCandidate[]): SpawnCandidatesResult {
  const [first, ...others] = skipped;
  if (first !== undefined && others.length === 0) return { ok: false, error: first.skip.error, failure: first.skip.failure };
  const nameOf = ({ candidate }: SkippedCandidate): string => candidate.fallback?.id ?? "main config";
  const details = skipped.map((entry) => {
    const { reason, error } = entry.skip;
    return `${nameOf(entry)}: ${reason} (${"message" in error ? (error.message ?? error.code) : error.code})`;
  });
  return {
    ok: false,
    error: invalidRole(`No usable candidate for role "${roleId}". ${details.join("; ")}`),
    // The roster only gets ids and reason codes: the details may carry device names and command output.
    failure: {
      code: "NO_CANDIDATE_AVAILABLE",
      message: `No usable candidate for role "${roleId}" (${skipped.map((entry) => `${nameOf(entry)}: ${entry.skip.reason}`).join(", ")}).`,
      selection: skipped.find((entry) => entry.skip.failure !== null)?.skip.failure?.selection ?? null,
    },
  };
}

const NEVER_LAUNCHABLE: ReadonlySet<RoleCandidateSkipReason> = new Set(["when_not_matched", "below_min_model_tier"]);

async function usableVendorsForChain(
  ctx: ProbingContext, skipped: readonly SkippedCandidate[],
): Promise<{ readonly kind: "vendors"; readonly vendors: readonly string[] } | Stop | Skip> {
  const machineNames = new Set<string>();
  for (const { candidate, skip } of skipped) {
    if (NEVER_LAUNCHABLE.has(skip.reason)) continue;
    const located = locateCandidate(ctx, candidate.role);
    if (!located.ok) {
      if (located.sameMachineMismatch === true && ctx.input.machine === undefined) continue;
      return { kind: "stop", error: located };
    }
    machineNames.add(located.value.target.hcMachineName);
  }
  const usable = await atEntryStep("Finding out which AI programs the device has", () => collectUsableVendors({
    deps: ctx.deps, machineNames: [...machineNames], roles: ctx.roles, aiPrograms: ctx.aiPrograms, isProgramMissing: ctx.isProgramMissing,
  }));
  return usable.ok ? { kind: "vendors", vendors: usable.vendors } : skipFor("same_vendor_conflict", usable);
}

/** Second look at the candidates that only failed for sharing a vendor: allowed when no other vendor is usable at all. */
async function retrySameVendor(ctx: ProbingContext, firstPass: readonly SkippedCandidate[]): Promise<SpawnCandidatesResult> {
  const usable = await usableVendorsForChain(ctx, firstPass);
  if (usable.kind === "stop") return stopped(usable);
  const skipped = [...firstPass];
  for (const [index, { candidate, skip }] of firstPass.entries()) {
    if (skip.reason !== "same_vendor_conflict") continue;
    const attempt = usable.kind === "skip" ? usable : await tryCandidate(ctx, candidate, usable.vendors);
    if (attempt.kind === "ready") return selected(candidate, attempt.ready, skipped.slice(0, index));
    if (attempt.kind === "stop") return stopped(attempt);
    skipped[index] = { candidate, skip: attempt };
  }
  return exhausted(ctx.role.id, skipped);
}

/**
 * Finds the first candidate of the role (main config, then fallbacks by `order`) that can start right now. Does
 * not start the role, takes no slot and writes no document, so a dry run can use it too, without `prepareTarget`: it
 * then just releases the reservation. A Gemini app candidate is not free of side effects, though: checking the app
 * really opens a temporary terminal on the target device and may record that installing its helpers was asked about.
 * Calls that throw name their step; answer them with `entryFailure`.
 */
export async function evaluateSpawnCandidates(params: SpawnCandidatesContext): Promise<SpawnCandidatesResult> {
  const ctx: ProbingContext = {
    ...params, isProgramMissing: createProgramMissingProbe(params.deps.herdrClient),
    ...(params.deps.accountRuntime !== undefined ? { checksStartedAtMs: params.deps.accountRuntime.now() } : {}),
  };
  const skipped: SkippedCandidate[] = [];
  for (const candidate of resolveRoleCandidates(ctx.role)) {
    const attempt = await tryCandidate(ctx, candidate, []);
    if (attempt.kind === "ready") return selected(candidate, attempt.ready, skipped);
    if (attempt.kind === "stop") return stopped(attempt);
    skipped.push({ candidate, skip: attempt });
  }
  return skipped.some(({ skip }) => skip.reason === "same_vendor_conflict")
    ? retrySameVendor(ctx, skipped)
    : exhausted(ctx.role.id, skipped);
}
