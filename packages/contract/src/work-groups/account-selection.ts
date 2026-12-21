import {
  bindingMatchesTargetMachine,
  isAccountBindingCompatibleWithProgram,
  resolveAccountBindingForMachine,
  resolveQuotaProviderForBindingAdapter,
  type AccountBindingEntry,
} from "../config/account-bindings.ts";
import { resolveQuotaProviderForAiProgram } from "../config/ai-programs.ts";
import type { AccountSelectionStrategy } from "../config/roles.ts";
import type {
  QuotaAccount,
  QuotaProvider,
  QuotaUnavailableReason,
} from "../quota/quota-schemas.ts";
import { LOCAL_MACHINE_CODE } from "../shared/identifiers.ts";
import {
  ACCOUNT_SELECTION_MAX_SKIPPED_SAMPLE,
  buildAccountIdentityKey,
  parseTimestampMs,
  resolveTargetPoolSnapshot,
  type AccountLoadMetrics,
  type AccountSelectionRecord,
  type AccountSelectionSkipReason,
  type AccountSelectionSkippedSample,
  type RankAccountCandidatesInput,
  type RankAccountCandidatesResult,
  type RankedAccountCandidate,
  type SkippedAccountCandidate,
  type TargetPoolSnapshot,
} from "./account-selection-schemas.ts";

export {
  ACCOUNT_SELECTION_MAX_SKIPPED_SAMPLE,
  ACCOUNT_SELECTION_QUOTA_DATA_STATUSES,
  ACCOUNT_SELECTION_SKIP_REASONS,
  AccountSelectionQuotaDataStatusSchema,
  AccountSelectionRecordSchema,
  AccountSelectionSkipReasonSchema,
  AccountSelectionSkippedSampleSchema,
  buildAccountIdentityKey,
  type AccountLoadMetrics,
  type AccountSelectionLimits,
  type AccountSelectionQuotaDataStatus,
  type AccountSelectionRecord,
  type AccountSelectionSkipReason,
  type AccountSelectionSkippedSample,
  type RankAccountCandidatesInput,
  type RankAccountCandidatesResult,
  type RankedAccountCandidate,
  type SkippedAccountCandidate,
} from "./account-selection-schemas.ts";

const HOUR_MS = 3_600_000;
const REQUIRE_SESSION_FLAG = "--require-session";
const UNUSABLE_QUOTA_REASONS: ReadonlySet<QuotaUnavailableReason> = new Set(["login_expired", "not_logged_in", "free_plan"]);
const ZERO_LOAD: AccountLoadMetrics = { effectiveGlobalLoad: 0, effectiveTargetMachineLoad: 0 };

interface EvaluatedQuota {
  readonly known: boolean;
  readonly hasSevenDayReset: boolean;
  readonly sevenDayResetsAtMs: number;
  readonly sevenDayUsedPct: number | null;
  readonly maxRelevantUsedPct: number;
}

interface SortableCandidate {
  readonly accountAlias: string;
  readonly borrowedExpiring: boolean;
  readonly idleBorrowRank: 0 | 1;
  readonly effectiveGlobalLoad: number;
  readonly effectiveTargetMachineLoad: number;
  readonly knownQuotaRank: 0 | 1;
  readonly hasSevenDayReset: boolean;
  readonly sevenDayResetsAtMs: number;
  readonly maxRelevantUsedPct: number;
  readonly configOrder: number;
}

interface EvalContext {
  readonly input: RankAccountCandidatesInput;
  readonly quotaProvider: QuotaProvider | null;
  readonly quotaOk: boolean;
  readonly identityDomain: string;
  readonly excludedSet: ReadonlySet<string>;
  readonly accountsById: ReadonlyMap<string, QuotaAccount>;
}

const UNKNOWN_METRICS: EvaluatedQuota = {
  known: false, hasSevenDayReset: false, sevenDayResetsAtMs: Number.POSITIVE_INFINITY, sevenDayUsedPct: null, maxRelevantUsedPct: 0,
};

function lookupQuotaAccount(ctx: EvalContext, accountAlias: string): QuotaAccount | null {
  if (!ctx.quotaOk || ctx.quotaProvider === null) return null;
  const localBinding = resolveAccountBindingForMachine(ctx.input.bindings, LOCAL_MACHINE_CODE, ctx.input.localCoreId, accountAlias);
  if (
    localBinding === null ||
    localBinding.accountRef === undefined ||
    resolveQuotaProviderForBindingAdapter(localBinding.adapter) !== ctx.quotaProvider
  ) {
    return null;
  }
  return ctx.accountsById.get(localBinding.accountRef) ?? null;
}

function collectQuotaSkipReasons(
  quotaAccount: QuotaAccount, pool: TargetPoolSnapshot | null, capPct: number, reasons: AccountSelectionSkipReason[],
): void {
  if (quotaAccount.disabled) reasons.push("account_disabled");
  if (quotaAccount.quarantined === true) reasons.push("account_quarantined");
  if (quotaAccount.unavailableReason !== null && UNUSABLE_QUOTA_REASONS.has(quotaAccount.unavailableReason)) {
    reasons.push("account_unusable");
  }
  const exhausted = pool !== null && (
    (pool.fiveHour.measured && pool.fiveHour.usedPct >= capPct) ||
    (pool.sevenDay.measured && pool.sevenDay.usedPct >= capPct)
  );
  if (exhausted) reasons.push("quota_exhausted");
  if (pool?.rateLimitedActive === true) reasons.push("pool_rate_limited");
}

function collectSkipReasons(
  ctx: EvalContext, accountAlias: string, targetBinding: AccountBindingEntry | null,
  quotaAccount: QuotaAccount | null, pool: TargetPoolSnapshot | null,
): readonly AccountSelectionSkipReason[] {
  const reasons: AccountSelectionSkipReason[] = [];
  if (targetBinding === null) {
    reasons.push("no_target_binding");
  } else if (!isAccountBindingCompatibleWithProgram(targetBinding, ctx.input.aiProgram)) {
    reasons.push("adapter_incompatible");
  }
  if (targetBinding !== null && (targetBinding.extraArgs?.includes(REQUIRE_SESSION_FLAG) ?? false) && quotaAccount?.active === true) {
    reasons.push("account_is_default_login");
  }
  if (ctx.excludedSet.has(accountAlias)) reasons.push("recently_exhausted");
  if (quotaAccount !== null) collectQuotaSkipReasons(quotaAccount, pool, ctx.input.limits.accountQuotaCapPct, reasons);
  return reasons;
}

function evaluateQuotaMetrics(ctx: EvalContext, quotaAccount: QuotaAccount | null, pool: TargetPoolSnapshot | null): EvaluatedQuota {
  if (quotaAccount === null || pool === null || quotaAccount.status !== "ok") return UNKNOWN_METRICS;
  if (pool.fiveHour.notReported && pool.sevenDay.notReported) return UNKNOWN_METRICS;
  const updatedAtMs = parseTimestampMs(quotaAccount.dataUpdatedAt);
  if (updatedAtMs === null || ctx.input.nowMs - updatedAtMs > ctx.input.limits.quotaMaxStaleSeconds * 1_000) return UNKNOWN_METRICS;
  const resetsAtMs = pool.sevenDay.measured ? pool.sevenDay.resetsAtMs : null;
  const maxRelevantUsedPct = Math.max(
    pool.fiveHour.measured ? pool.fiveHour.usedPct : 0,
    pool.sevenDay.measured ? pool.sevenDay.usedPct : 0,
  );
  return {
    known: true,
    hasSevenDayReset: resetsAtMs !== null,
    sevenDayResetsAtMs: resetsAtMs ?? Number.POSITIVE_INFINITY,
    sevenDayUsedPct: pool.sevenDay.measured ? pool.sevenDay.usedPct : null,
    maxRelevantUsedPct,
  };
}

function getLoad(ctx: EvalContext, accountAlias: string): AccountLoadMetrics {
  return ctx.input.loads[buildAccountIdentityKey(ctx.identityDomain, accountAlias)] ?? ZERO_LOAD;
}

function buildSortableCandidate(
  accountAlias: string, borrowedExpiring: boolean, load: AccountLoadMetrics, metrics: EvaluatedQuota, configOrder: number,
): SortableCandidate {
  return {
    accountAlias,
    borrowedExpiring,
    idleBorrowRank: borrowedExpiring && load.effectiveGlobalLoad === 0 ? 0 : 1,
    effectiveGlobalLoad: load.effectiveGlobalLoad,
    effectiveTargetMachineLoad: load.effectiveTargetMachineLoad,
    knownQuotaRank: metrics.known ? 0 : 1,
    hasSevenDayReset: metrics.hasSevenDayReset,
    sevenDayResetsAtMs: metrics.sevenDayResetsAtMs,
    maxRelevantUsedPct: metrics.maxRelevantUsedPct,
    configOrder,
  };
}

function isBorrowEligibleBinding(ctx: EvalContext, binding: AccountBindingEntry, poolSet: ReadonlySet<string>, seen: ReadonlySet<string>): boolean {
  return (
    binding.lendable === true &&
    !poolSet.has(binding.accountAlias) &&
    !seen.has(binding.accountAlias) &&
    bindingMatchesTargetMachine(binding.machineId, ctx.input.targetMachineId, ctx.input.localCoreId) &&
    isAccountBindingCompatibleWithProgram(binding, ctx.input.aiProgram)
  );
}

function collectBorrowCandidates(ctx: EvalContext, poolSet: ReadonlySet<string>, startOrder: number): readonly SortableCandidate[] {
  const { input } = ctx;
  if (!ctx.quotaOk || !input.allowBorrowExpiring || input.limits.burnBeforeResetHours <= 0) return [];
  const seenAliases = new Set<string>();
  const borrowed: SortableCandidate[] = [];
  for (const binding of input.bindings) {
    if (!isBorrowEligibleBinding(ctx, binding, poolSet, seenAliases)) continue;
    seenAliases.add(binding.accountAlias);
    const quotaAccount = lookupQuotaAccount(ctx, binding.accountAlias);
    const pool = quotaAccount !== null ? resolveTargetPoolSnapshot(quotaAccount, ctx.quotaProvider, input.model, input.nowMs) : null;
    if (collectSkipReasons(ctx, binding.accountAlias, binding, quotaAccount, pool).length > 0) continue;
    const metrics = evaluateQuotaMetrics(ctx, quotaAccount, pool);
    if (!metrics.known || !metrics.hasSevenDayReset || metrics.sevenDayUsedPct === null) continue;
    const hoursUntilReset = (metrics.sevenDayResetsAtMs - input.nowMs) / HOUR_MS;
    if (hoursUntilReset <= 0 || hoursUntilReset > input.limits.burnBeforeResetHours) continue;
    if (100 - metrics.sevenDayUsedPct < input.limits.borrowMinRemainingPct) continue;
    borrowed.push(buildSortableCandidate(binding.accountAlias, true, getLoad(ctx, binding.accountAlias), metrics, startOrder + borrowed.length));
  }
  return borrowed;
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareNumber(a: number, b: number): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

function firstNonZero(diffs: readonly number[]): number {
  for (const diff of diffs) {
    if (diff !== 0) return diff;
  }
  return 0;
}

function compareCandidates(strategy: AccountSelectionStrategy, a: SortableCandidate, b: SortableCandidate): number {
  if (strategy === "ordered_first_available") {
    return firstNonZero([a.idleBorrowRank - b.idleBorrowRank, a.knownQuotaRank - b.knownQuotaRank, a.configOrder - b.configOrder, compareLex(a.accountAlias, b.accountAlias)]);
  }
  return firstNonZero([
    a.idleBorrowRank - b.idleBorrowRank,
    a.effectiveGlobalLoad - b.effectiveGlobalLoad,
    a.effectiveTargetMachineLoad - b.effectiveTargetMachineLoad,
    a.knownQuotaRank - b.knownQuotaRank,
    (a.hasSevenDayReset ? 0 : 1) - (b.hasSevenDayReset ? 0 : 1),
    compareNumber(a.sevenDayResetsAtMs, b.sevenDayResetsAtMs),
    compareNumber(a.maxRelevantUsedPct, b.maxRelevantUsedPct),
    a.configOrder - b.configOrder,
    compareLex(a.accountAlias, b.accountAlias),
  ]);
}

function buildSelectionRecord(
  ctx: EvalContext, ranked: readonly RankedAccountCandidate[], skipped: readonly SkippedAccountCandidate[],
): AccountSelectionRecord {
  const skippedByReason: Partial<Record<AccountSelectionSkipReason, number>> = {};
  for (const item of skipped) skippedByReason[item.reason] = (skippedByReason[item.reason] ?? 0) + 1;
  const skippedSample: AccountSelectionSkippedSample[] = skipped.slice(0, ACCOUNT_SELECTION_MAX_SKIPPED_SAMPLE).map((item) => {
    const liveLoad = getLoad(ctx, item.accountAlias).effectiveGlobalLoad;
    return { accountAlias: item.accountAlias, reason: item.reason, allReasons: [...item.allReasons], ...(liveLoad > 0 ? { liveLoad } : {}) };
  });
  const top = ranked[0];
  const rawReason = ctx.input.quota?.unavailableReason;
  const unavailableReason = !ctx.quotaOk && rawReason !== null && rawReason !== undefined ? rawReason : undefined;
  return {
    strategy: ctx.input.strategy,
    quotaDataStatus: ctx.quotaOk ? "ok" : "unavailable",
    ...(unavailableReason !== undefined ? { quotaUnavailableReason: unavailableReason } : {}),
    selectedAlias: top?.accountAlias ?? null,
    borrowedExpiring: top?.borrowedExpiring ?? false,
    totalCandidates: ranked.length + skipped.length,
    skippedByReason,
    skippedSample,
  };
}

function evaluatePoolEntry(
  ctx: EvalContext, accountAlias: string, configOrder: number,
): { readonly kind: "ranked"; readonly candidate: SortableCandidate } | { readonly kind: "skipped"; readonly entry: SkippedAccountCandidate } {
  const targetBinding = resolveAccountBindingForMachine(ctx.input.bindings, ctx.input.targetMachineId, ctx.input.localCoreId, accountAlias);
  const quotaAccount = lookupQuotaAccount(ctx, accountAlias);
  const pool = quotaAccount !== null ? resolveTargetPoolSnapshot(quotaAccount, ctx.quotaProvider, ctx.input.model, ctx.input.nowMs) : null;
  const reasons = collectSkipReasons(ctx, accountAlias, targetBinding, quotaAccount, pool);
  if (reasons.length > 0 && reasons[0] !== undefined) {
    return { kind: "skipped", entry: { accountAlias, reason: reasons[0], allReasons: reasons } };
  }
  const metrics = evaluateQuotaMetrics(ctx, quotaAccount, pool);
  return { kind: "ranked", candidate: buildSortableCandidate(accountAlias, false, getLoad(ctx, accountAlias), metrics, configOrder) };
}

/**
 * Pure, side-effect-free account pool ranking function shared by work-group spawn
 * and future quota-exhaustion relaunch.
 */
export function rankAccountCandidates(input: RankAccountCandidatesInput): RankAccountCandidatesResult {
  const quotaProvider = resolveQuotaProviderForAiProgram(input.aiProgram);
  const quotaOk = quotaProvider !== null && input.quota !== null && input.quota !== undefined && input.quota.status === "ok";
  const ctx: EvalContext = {
    input,
    quotaProvider,
    quotaOk,
    identityDomain: quotaProvider ?? input.aiProgram.adapter,
    excludedSet: new Set(input.excludeAccountAliases ?? []),
    accountsById: new Map<string, QuotaAccount>(quotaOk ? input.quota.accounts.map((acc) => [acc.accountId, acc]) : []),
  };
  const candidates: SortableCandidate[] = [];
  const skipped: SkippedAccountCandidate[] = [];
  for (let i = 0; i < input.accountAliases.length; i += 1) {
    const accountAlias = input.accountAliases[i];
    if (accountAlias === undefined) continue;
    const outcome = evaluatePoolEntry(ctx, accountAlias, i);
    if (outcome.kind === "skipped") skipped.push(outcome.entry);
    else candidates.push(outcome.candidate);
  }
  candidates.push(...collectBorrowCandidates(ctx, new Set(input.accountAliases), input.accountAliases.length));
  candidates.sort((a, b) => compareCandidates(input.strategy, a, b));
  const ranked: readonly RankedAccountCandidate[] = candidates.map((item) => ({
    accountAlias: item.accountAlias,
    borrowedExpiring: item.borrowedExpiring,
  }));
  return { ranked, skipped, record: buildSelectionRecord(ctx, ranked, skipped) };
}
