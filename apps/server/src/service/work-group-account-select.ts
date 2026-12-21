import {
  LOCAL_MACHINE_CODE, buildAccountIdentityKey, isLocalMachineBindingKey, normalizeRoleAccountAliases,
  rankAccountCandidates, resolveAccountBindingForMachine, resolveQuotaProviderForAiProgram, resolveQuotaProviderForBindingAdapter,
  type AccountBindingEntry, type AccountSelectionRecord, type AiProgramEntry, type ListQuotaOutput,
  type QuotaProviderGroup, type RoleEntry,
} from "@orca-board/contract";
import {
  buildAccountLoads, collectManualProcessLoads, identityDomainOfProgram, type OfflineMemberLoad,
} from "./work-group-account-load.ts";
import type { AccountSelectionRuntime } from "./work-group-account-runtime.ts";
import {
  ACCOUNT_SNAPSHOT_MAX_AGE_MS, type AccountReservation, type AccountSnapshot,
} from "./work-group-account-reservations.ts";

const LIAISON_ROLE_ID = "liaison";

export type CandidateVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly scope: "account" | "device"; readonly reason: string };

export interface SelectAccountForRoleInput {
  readonly runtime: AccountSelectionRuntime;
  readonly role: Pick<RoleEntry, "id" | "accountAlias" | "accountSelectionStrategy" | "allowBorrowExpiring">;
  readonly aiProgram: AiProgramEntry;
  readonly model: string;
  /** Machine key used to resolve account bindings (core id or the local machine code). */
  readonly targetMachineId: string;
  /** Machine key terminals of the target machine carry in their address (local machine code or host name). */
  readonly targetMachineKey: string;
  readonly localCoreId: string | null;
  readonly bindings: readonly AccountBindingEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly allRoles: readonly RoleEntry[];
  readonly snapshot?: AccountSnapshot;
  readonly quotaOutput?: ListQuotaOutput;
  readonly forceRefreshQuota?: boolean;
  readonly excludeAccountAliases?: readonly string[];
  readonly offlineMembers?: readonly OfflineMemberLoad[];
  readonly verifyCandidate?: (candidate: { readonly accountAlias: string; readonly binding: AccountBindingEntry }) => Promise<CandidateVerdict>;
}

export type SelectAccountForRoleResult =
  | {
      readonly ok: true; readonly accountAlias: string; readonly binding: AccountBindingEntry;
      readonly record: AccountSelectionRecord; readonly reservation: AccountReservation;
    }
  | {
      readonly ok: false; readonly code: "NO_ACCOUNT_AVAILABLE" | "DEVICE_UNAVAILABLE"; readonly message: string;
      readonly record: AccountSelectionRecord | null;
    };

async function resolveSnapshot(input: SelectAccountForRoleInput): Promise<AccountSnapshot> {
  const { runtime } = input;
  const given = input.snapshot;
  if (given !== undefined && runtime.now() - given.capturedAtMs <= ACCOUNT_SNAPSHOT_MAX_AGE_MS) return given;
  if (runtime.herdrClient === undefined) return given ?? { capturedAtMs: runtime.now(), terminals: [] };
  const capturedAtMs = runtime.now();
  const listed = await runtime.herdrClient.listTerminals(true);
  return { capturedAtMs, terminals: listed.terminals };
}

function findQuotaGroup(output: ListQuotaOutput | null, provider: string | null): QuotaProviderGroup | null {
  if (output === null || provider === null) return null;
  return output.providers.find((group) => group.provider === provider) ?? null;
}

function aliasesOfRole(role: Pick<RoleEntry, "accountAlias">): readonly string[] {
  return normalizeRoleAccountAliases(role.accountAlias);
}

function liveLiaisonTerminalAliases(snapshot: AccountSnapshot): readonly string[] {
  const aliases: string[] = [];
  for (const terminal of snapshot.terminals) {
    const alias = terminal.labels["orca.account"];
    if (terminal.state === "live" && terminal.labels["orca.role"] === LIAISON_ROLE_ID && alias !== undefined) aliases.push(alias);
  }
  return aliases;
}

/** Local bindings of the liaison program's default login account (used when the liaison has no configured account). */
function defaultLoginAliases(input: Pick<SelectAccountForRoleInput, "aiPrograms" | "bindings" | "localCoreId">, liaison: RoleEntry, quota: ListQuotaOutput | null): readonly string[] {
  const program = input.aiPrograms.find((candidate) => candidate.id === liaison.aiProgram);
  const provider = program !== undefined ? resolveQuotaProviderForAiProgram(program) : null;
  const group = findQuotaGroup(quota, provider);
  const activeIds = new Set((group?.accounts ?? []).filter((account) => account.active).map((account) => account.accountId));
  return input.bindings
    .filter((binding) => binding.accountRef !== undefined && activeIds.has(binding.accountRef))
    .filter((binding) => resolveQuotaProviderForBindingAdapter(binding.adapter) === provider)
    .filter((binding) => isLocalMachineBindingKey(binding.machineId, input.localCoreId))
    .map((binding) => binding.accountAlias);
}

/**
 * Accounts that must never be lent out: the liaison role's configured accounts, accounts of live liaison
 * terminals, and (when the liaison has no configured account) the default login account of its program.
 */
export function buildProtectedLiaisonAliases(
  input: Pick<SelectAccountForRoleInput, "allRoles" | "aiPrograms" | "bindings" | "localCoreId">, snapshot: AccountSnapshot, quota: ListQuotaOutput | null,
): ReadonlySet<string> {
  const liaison = input.allRoles.find((role) => role.id === LIAISON_ROLE_ID);
  const configured = liaison !== undefined ? aliasesOfRole(liaison) : [];
  const fromDefaultLogin = liaison !== undefined && configured.length === 0 ? defaultLoginAliases(input, liaison, quota) : [];
  return new Set([...configured, ...liveLiaisonTerminalAliases(snapshot), ...fromDefaultLogin]);
}

function noCandidateMessage(roleId: string, record: AccountSelectionRecord): string {
  const parts = Object.entries(record.skippedByReason).map(([reason, count]) => `${reason}=${String(count)}`);
  return `No usable account for role "${roleId}" (${String(record.totalCandidates)} candidates${parts.length > 0 ? `; skipped: ${parts.join(", ")}` : ""}).`;
}

/**
 * The one account-pick entry point shared by work-group role spawn and quota relaunch: reads (or reuses) a
 * recent terminal snapshot, ranks the pool with `rankAccountCandidates`, reserves the winner so concurrent
 * groups spread out, and optionally verifies each candidate before settling on it. The caller must wrap the
 * rest of its work in try/finally and call `reservation.release()`, and `reservation.bind(address)` once the
 * terminal exists.
 */
export async function selectAccountForRole(input: SelectAccountForRoleInput): Promise<SelectAccountForRoleResult> {
  const { runtime } = input;
  const pool = aliasesOfRole(input.role);
  const snapshot = await resolveSnapshot(input);
  const quotaRead = input.quotaOutput !== undefined ? undefined : await runtime.readQuota(input.forceRefreshQuota === true);
  const quotaOutput = input.quotaOutput ?? (quotaRead?.ok === true ? quotaRead.output : null);
  const quotaProvider = resolveQuotaProviderForAiProgram(input.aiProgram);
  const domain = identityDomainOfProgram(input.aiProgram);
  const loads = buildAccountLoads({
    snapshot, registry: runtime.registry, aiPrograms: input.aiPrograms, targetDomain: domain,
    targetMachineKey: input.targetMachineKey, offlineMembers: input.offlineMembers ?? [],
    manualProcesses: quotaProvider === null ? [] : collectManualProcessLoads({
      runningCounts: runtime.runningAccountCounts(quotaProvider), bindings: input.bindings, snapshot, identityDomain: domain, quotaProvider, aiPrograms: input.aiPrograms,
      isLocalBinding: (binding) => isLocalMachineBindingKey(binding.machineId, input.localCoreId),
    }),
  });
  const ranking = rankAccountCandidates({
    strategy: input.role.accountSelectionStrategy ?? "quota_and_load", accountAliases: pool,
    aiProgram: input.aiProgram, model: input.model, targetMachineId: input.targetMachineId,
    localCoreId: input.localCoreId, bindings: input.bindings, quota: findQuotaGroup(quotaOutput, quotaProvider),
    nowMs: runtime.now(), loads, allowBorrowExpiring: input.role.allowBorrowExpiring ?? false,
    limits: runtime.limits, protectedLiaisonAliases: buildProtectedLiaisonAliases(input, snapshot, quotaOutput),
    ...(input.excludeAccountAliases !== undefined ? { excludeAccountAliases: input.excludeAccountAliases } : {}),
  });
  if (ranking.ranked.length === 0) {
    return { ok: false, code: "NO_ACCOUNT_AVAILABLE", message: noCandidateMessage(input.role.id, ranking.record), record: ranking.record };
  }
  return pickVerifiedCandidate(input, ranking, domain);
}

async function verifyOrRelease(
  input: SelectAccountForRoleInput, accountAlias: string, binding: AccountBindingEntry, reservation: AccountReservation,
): Promise<CandidateVerdict> {
  if (input.verifyCandidate === undefined) return { ok: true };
  try {
    return await input.verifyCandidate({ accountAlias, binding });
  } catch (err: unknown) {
    reservation.release();
    throw err;
  }
}

async function pickVerifiedCandidate(
  input: SelectAccountForRoleInput, ranking: ReturnType<typeof rankAccountCandidates>, domain: string,
): Promise<SelectAccountForRoleResult> {
  const { runtime } = input;
  let deviceFailure: string | null = null;
  for (const candidate of ranking.ranked) {
    const binding = resolveAccountBindingForMachine(input.bindings, input.targetMachineId, input.localCoreId, candidate.accountAlias);
    if (binding === null) continue;
    const reservation = runtime.registry.reserve(buildAccountIdentityKey(domain, candidate.accountAlias), input.targetMachineKey);
    const verdict = await verifyOrRelease(input, candidate.accountAlias, binding, reservation);
    if (verdict.ok) {
      const record = { ...ranking.record, selectedAlias: candidate.accountAlias, borrowedExpiring: candidate.borrowedExpiring };
      return { ok: true, accountAlias: candidate.accountAlias, binding, record, reservation };
    }
    reservation.release();
    runtime.logger.info("account_selection_candidate_rejected", { accountAlias: candidate.accountAlias, scope: verdict.scope, reason: verdict.reason });
    if (verdict.scope === "device") {
      deviceFailure = verdict.reason;
      break;
    }
  }
  const machine = input.targetMachineKey === LOCAL_MACHINE_CODE ? LOCAL_MACHINE_CODE : "target device";
  return {
    ok: false, code: deviceFailure !== null ? "DEVICE_UNAVAILABLE" : "NO_ACCOUNT_AVAILABLE",
    message: deviceFailure !== null
      ? `Account check stopped on ${machine} for role "${input.role.id}": ${deviceFailure}.`
      : `No ranked account of role "${input.role.id}" passed the model check.`,
    record: ranking.record,
  };
}
