import {
  LOCAL_MACHINE_CODE,
  type AccountBindingEntry,
  type AiProgramEntry,
  type ListQuotaOutput,
  type RoleEntry,
  type SupervisorNotice,
  type WorkGroupInboxEntry,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrReadParams, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { QuotaService } from "./quota-service.ts";
import type { AccountSelectionRuntime } from "./work-group-account-runtime.ts";
import { createLeadLauncher } from "./work-group-lead-launch.ts";
import type { LeadRelaunchWiring } from "./work-group-lead-relaunch-launch.ts";
import { formatPreflightRefusalMessage, runControllerDevicePreflight } from "./work-group-preflight-expected.ts";
import type { WorkGroupQuoteSync } from "./work-group-quote-sync.ts";
import { mergeLiveGroupMembers } from "./work-group-roster-ops.ts";
import { ensureRemoteQuoteSnapshotSynced } from "./work-group-spawn-helpers.ts";
import { detectLeadQuotaExhaustion } from "./work-group-supervisor-detectors.ts";
import { findLeadTerminal } from "./work-group-supervisor-quota.ts";
import {
  relaunchQuotaExhaustedLead,
  type QuotaRelaunchThrottle,
} from "./work-group-supervisor-relaunch.ts";
import type { ResolvedSpawnTargetMachine } from "./work-group-spawn-checks.ts";
import { resolveTerminalRef, sameTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

export interface QuotaScanDeps extends LeadRelaunchWiring {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly accountBindings: readonly AccountBindingEntry[];
  readonly quotaService?: QuotaService;
  readonly quoteSync?: WorkGroupQuoteSync;
  readonly accountRuntime?: AccountSelectionRuntime;
  readonly getLocalCoreId: () => string | null;
  readonly throttle: QuotaRelaunchThrottle;
  readonly logger: ServerLogger;
}

export type QuotaReadOutcome =
  | { readonly ok: true; readonly output: ListQuotaOutput }
  | { readonly ok: false; readonly reason: string };

export async function readQuotaOutputOutcome(
  quotaService: QuotaService | undefined,
  logger: ServerLogger,
): Promise<QuotaReadOutcome> {
  if (quotaService === undefined) return { ok: false, reason: "quota_service_unavailable" };
  try {
    return { ok: true, output: await quotaService.listQuota() };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn("supervisor_quota_read_failed", { error: reason });
    return { ok: false, reason };
  }
}

type RoleTables = Pick<QuotaScanDeps, "roles" | "aiPrograms">;

/** Role and program come from one set of tables: those pinned when the group started, or else the current ones. */
function resolveLeadRoleAndProgram(
  roster: WorkGroupRosterDoc, lead: HerdrTerminal, current: RoleTables,
): { readonly leadRole: RoleEntry; readonly aiProgram: AiProgramEntry } | null {
  const tables: RoleTables = roster.pinnedTables ?? current;
  const labelRole = lead.labels["orca.role"];
  const leadRole =
    (labelRole !== undefined ? tables.roles.find((r) => r.id === labelRole) : undefined) ??
    tables.roles.find((r) => r.id === "lead") ??
    tables.roles.find((r) => r.canSpawnChildren);
  if (leadRole === undefined) return null;
  const aiProgram = tables.aiPrograms.find((p) => p.id === leadRole.aiProgram);
  return aiProgram !== undefined ? { leadRole, aiProgram } : null;
}

function resolveMasterMachineId(
  accountBindings: readonly AccountBindingEntry[],
  localCoreId: string | null,
): string {
  if (localCoreId !== null && accountBindings.some((entry) => entry.machineId === localCoreId)) {
    return localCoreId;
  }
  return LOCAL_MACHINE_CODE;
}

function buildQuotaNotice(params: {
  readonly roster: WorkGroupRosterDoc;
  readonly lead: HerdrTerminal;
  readonly outcome: Awaited<ReturnType<typeof relaunchQuotaExhaustedLead>>;
  readonly source: string | null;
  readonly nowIso: string;
}): SupervisorNotice {
  const { roster, lead, outcome, source, nowIso } = params;
  if (outcome.ok) {
    const trustNote = outcome.trustConfirmed === undefined
      ? ""
      : ` (${outcome.trustConfirmed === "repository" ? "confirmed the trust dialog of the whole repository once" : "confirmed the trust dialog of this directory once"})`;
    return {
      kind: "quota_relaunched",
      dedupeKey: `quota-relaunched:${roster.groupId}:${lead.address}:${outcome.newTerminalAddress}`,
      time: nowIso,
      summary: `Lead "${lead.address}" relaunched as "${outcome.newTerminalAddress}" on account "${outcome.newAccountAlias}"${trustNote}`,
      groupId: roster.groupId,
      terminal: outcome.newTerminalAddress,
      links: [],
      meta: {
        previousLead: lead.address,
        newLead: outcome.newTerminalAddress,
        newAccountAlias: outcome.newAccountAlias,
        source,
        ...(outcome.trustConfirmed !== undefined ? { trustConfirmed: outcome.trustConfirmed } : {}),
      },
    };
  }
  return {
    kind: "quota_relaunch_failed",
    dedupeKey: `quota-relaunch-failed:${roster.groupId}:${lead.address}:${String(lead.status_ms ?? 0)}:${outcome.code}`,
    time: nowIso,
    summary: `Failed to relaunch quota-exhausted lead "${lead.address}" (${outcome.code}): ${outcome.reason}`,
    groupId: roster.groupId,
    terminal: lead.address,
    links: [],
    meta: { code: outcome.code, reason: outcome.reason, source },
  };
}

async function readTerminalScreenSafely(
  herdrClient: HerdrClientPort,
  params: HerdrReadParams,
): Promise<string> {
  if (herdrClient.readTerminalScreen === undefined) return "";
  try {
    return (await herdrClient.readTerminalScreen(params)).text;
  } catch (err: unknown) {
    if (extractHerdrRpcErrorKind(err) === "not_found") return "";
    throw err;
  }
}

export interface LeadQuotaCheckOutcome {
  readonly handledQuota: boolean;
  readonly relaunched: boolean;
  readonly notice: SupervisorNotice | null;
}

const NO_QUOTA_ACTION: LeadQuotaCheckOutcome = { handledQuota: false, relaunched: false, notice: null };

function buildMissingRoleNotice(
  roster: WorkGroupRosterDoc,
  lead: HerdrTerminal,
  source: string | null,
  nowIso: string,
): SupervisorNotice {
  return {
    kind: "quota_relaunch_failed",
    dedupeKey: `quota-relaunch-failed:${roster.groupId}:${lead.address}:${String(lead.status_ms ?? 0)}:missing_role`,
    time: nowIso,
    summary: `Failed to relaunch quota-exhausted lead "${lead.address}": missing lead role or AI program config`,
    groupId: roster.groupId,
    terminal: lead.address,
    links: [],
    meta: { code: "missing_role", source },
  };
}

type LeadRelaunchTargetOutcome =
  | { readonly ok: true; readonly target: ResolvedSpawnTargetMachine; readonly machineId: string }
  | { readonly ok: false; readonly reason: string };

function resolveLeadRelaunchTarget(params: {
  readonly leadAddress: string;
  readonly machineCtx: MachineLookupContext;
  readonly accountBindings: readonly AccountBindingEntry[];
  readonly localCoreId: string | null;
}): LeadRelaunchTargetOutcome {
  const leadResolved = resolveTerminalRef(params.leadAddress, params.machineCtx);
  const colonIdx = leadResolved.terminalId.indexOf(":");
  if (leadResolved.isOffline || colonIdx <= 0) {
    return {
      ok: false,
      reason: `Refusing to relaunch lead "${params.leadAddress}": cannot determine a connected target machine`,
    };
  }
  const leadMachineCode = leadResolved.terminalId.slice(0, colonIdx);
  if (leadMachineCode === LOCAL_MACHINE_CODE) {
    return {
      ok: true,
      target: { isLocal: true, machineCode: LOCAL_MACHINE_CODE, hcMachineName: LOCAL_MACHINE_CODE, hcMachineId: params.localCoreId },
      machineId: resolveMasterMachineId(params.accountBindings, params.localCoreId),
    };
  }
  const remoteEntry = params.machineCtx.byCode.get(leadMachineCode);
  if (remoteEntry === undefined || remoteEntry.state !== "connected") {
    const stateDesc = remoteEntry === undefined ? "missing" : remoteEntry.state;
    return { ok: false, reason: `Refusing to relaunch lead "${params.leadAddress}": remote machine "${leadMachineCode}" is unavailable (state: ${stateDesc})` };
  }
  return {
    ok: true,
    target: { isLocal: false, machineCode: remoteEntry.machineCode, hcMachineName: remoteEntry.hcMachineName, hcMachineId: remoteEntry.hcMachineId },
    machineId: remoteEntry.hcMachineId,
  };
}

async function runRemoteRelaunchPreflightAndQuoteSync(
  deps: QuotaScanDeps,
  target: ResolvedSpawnTargetMachine,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  if (target.isLocal) return { ok: true };
  const preflight = await runControllerDevicePreflight(deps.herdrClient, target.hcMachineName);
  if (!preflight.ok) return { ok: false, reason: formatPreflightRefusalMessage(preflight) };
  const quoteRes = await ensureRemoteQuoteSnapshotSynced({ quoteSync: deps.quoteSync, target });
  if (!quoteRes.ok) {
    const reason = "message" in quoteRes && typeof quoteRes.message === "string"
      ? quoteRes.message
      : `Refusing to relaunch lead on "${target.hcMachineName}": quote snapshot sync failed`;
    return { ok: false, reason };
  }
  return { ok: true };
}

export async function checkAndRelaunchQuotaLead(params: {
  readonly deps: QuotaScanDeps;
  readonly roster: WorkGroupRosterDoc;
  readonly inbox: readonly WorkGroupInboxEntry[];
  readonly terminals: readonly HerdrTerminal[];
  readonly machineCtx: MachineLookupContext;
  readonly getQuotaOutcome: () => Promise<QuotaReadOutcome>;
  readonly waitingForBackground?: boolean;
  readonly nowMs: number;
  readonly nowIso: string;
}): Promise<LeadQuotaCheckOutcome> {
  const { deps, roster, terminals, nowMs, nowIso } = params;
  const lead = findLeadTerminal(
    terminals,
    roster.leadTerminalId,
    (address, ref) => sameTerminalRef(address, ref, params.machineCtx),
  );
  const state = lead?.status?.state;
  if (lead === undefined || lead.state !== "live" || (state !== "error" && state !== "done" && state !== "blocked")) {
    return NO_QUOTA_ACTION;
  }
  const quotaRes = await params.getQuotaOutcome();
  const quotaOutput = quotaRes.ok ? quotaRes.output : undefined;
  const verdict = await detectLeadQuotaExhaustion({
    lead,
    terminals,
    ...(deps.herdrClient.readTerminalScreen !== undefined
      ? { readScreen: (readParams) => readTerminalScreenSafely(deps.herdrClient, readParams) }
      : {}),
    ...(quotaOutput !== undefined ? { quotaOutput } : {}),
    ...(params.waitingForBackground !== undefined ? { waitingForBackground: params.waitingForBackground } : {}),
  });
  if (!verdict.exhausted) return NO_QUOTA_ACTION;
  const resolved = resolveLeadRoleAndProgram(roster, lead, deps);
  if (resolved === null) {
    return { handledQuota: true, relaunched: false, notice: buildMissingRoleNotice(roster, lead, verdict.source, nowIso) };
  }
  const localCoreId = deps.getLocalCoreId();
  const targetRes = resolveLeadRelaunchTarget({
    leadAddress: lead.address, machineCtx: params.machineCtx, accountBindings: deps.accountBindings, localCoreId,
  });
  if (!targetRes.ok) {
    return {
      handledQuota: true,
      relaunched: false,
      notice: buildQuotaNotice({ roster, lead, outcome: { ok: false, code: "launch_failed", reason: targetRes.reason }, source: verdict.source, nowIso }),
    };
  }
  const { target, machineId } = targetRes;
  const outcome = await relaunchQuotaExhaustedLead({
    roster: mergeLiveGroupMembers(roster, terminals, params.machineCtx),
    inbox: params.inbox,
    leadTerminal: lead,
    leadRole: resolved.leadRole,
    aiProgram: resolved.aiProgram,
    machineId,
    target,
    localCoreId, // Current tables, not the pinned ones: they tell which account is the liaison's, and the one liaison follows no group.
    aiPrograms: deps.aiPrograms, allRoles: deps.roles,
    ...(deps.accountRuntime !== undefined ? { accountRuntime: deps.accountRuntime } : {}),
    accountBindings: deps.accountBindings,
    terminals,
    ...(quotaOutput !== undefined ? { quotaOutput } : {}),
    throttle: deps.throttle,
    herdrClient: deps.herdrClient,
    herdrDispatch: deps.herdrDispatch,
    beforeLaunch: () => runRemoteRelaunchPreflightAndQuoteSync(deps, target),
    launchWiring: { ...deps, leadLauncher: deps.leadLauncher ?? createLeadLauncher(deps) },
    reason: verdict.reason ?? "quota exhausted",
    nowMs,
  });
  return { handledQuota: true, relaunched: outcome.ok, notice: buildQuotaNotice({ roster, lead, outcome, source: verdict.source, nowIso }) };
}
