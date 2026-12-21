import {
  bindingMatchesTargetMachine, isAccountBindingCompatibleWithProgram, isLocalMachineBindingKey,
  resolveAccountBindingForMachine, resolveQuotaProviderForBindingAdapter, type AccountBindingEntry,
} from "../config/account-bindings.ts";
import { resolveQuotaProviderForAiProgram } from "../config/ai-programs.ts";
import type { AccountSelectionStrategy } from "../config/roles.ts";
import type { QuotaAccount, QuotaProvider, QuotaUnavailableReason } from "./quota-schemas.ts";
import { LOCAL_MACHINE_CODE } from "../shared/identifiers.ts";
import { computeBurnRate, type WindowScaleRank } from "./account-selection-burn.ts";
import {
  ACCOUNT_SELECTION_MAX_SKIPPED_SAMPLE, buildAccountIdentityKey, compareLex, compareNumber, firstNonZero,
  mapUnavailableReasonToQuotaUnknown, parseTimestampMs, resolveTargetPoolSnapshot,
  type AccountLoadMetrics, type AccountSelectionLimits, type AccountSelectionQuotaUnknownReason, type AccountSelectionRecord,
  type AccountSelectionSkipReason, type AccountSelectionSkippedSample, type RankAccountCandidatesInput,
  type RankAccountCandidatesResult, type RankedAccountCandidate, type SkippedAccountCandidate, type TargetPoolSnapshot,
} from "./account-selection-schemas.ts";

export {
  ACCOUNT_SELECTION_MAX_SKIPPED_SAMPLE, ACCOUNT_SELECTION_QUOTA_DATA_STATUSES, ACCOUNT_SELECTION_QUOTA_UNKNOWN_REASONS,
  ACCOUNT_SELECTION_SKIP_REASONS, AccountSelectionQuotaDataStatusSchema, AccountSelectionQuotaUnknownReasonSchema,
  AccountSelectionRecordSchema, AccountSelectionSkipReasonSchema, AccountSelectionSkippedSampleSchema, buildAccountIdentityKey,
  type AccountLoadMetrics, type AccountSelectionLimits, type AccountSelectionQuotaDataStatus, type AccountSelectionQuotaUnknownReason,
  type AccountSelectionRecord, type AccountSelectionSkipReason, type AccountSelectionSkippedSample,
  type RankAccountCandidatesInput, type RankAccountCandidatesResult, type RankedAccountCandidate, type SkippedAccountCandidate,
} from "./account-selection-schemas.ts";

const HOUR_MS = 3_600_000;
const REQUIRE_SESSION_FLAG = "--require-session";
const UNUSABLE_QUOTA_REASONS: ReadonlySet<QuotaUnavailableReason> = new Set(["login_expired", "not_logged_in", "free_plan"]);
const ZERO_LOAD: AccountLoadMetrics = { effectiveGlobalLoad: 0, effectiveTargetMachineLoad: 0 };

interface EvaluatedQuota {
  readonly known: boolean; readonly unknownReason: AccountSelectionQuotaUnknownReason | null;
  readonly hasSevenDayReset: boolean; readonly sevenDayResetsAtMs: number;
  readonly sevenDayUsedPct: number | null; readonly maxRelevantUsedPct: number;
  readonly windowScaleRank: WindowScaleRank; readonly burnRateScore: number;
}

interface SortableCandidate {
  readonly accountAlias: string; readonly borrowedExpiring: boolean;
  readonly unknownReason: AccountSelectionQuotaUnknownReason | null; readonly idleBorrowRank: 0 | 1;
  readonly effectiveGlobalLoad: number; readonly effectiveTargetMachineLoad: number;
  readonly knownQuotaRank: 0 | 1; readonly windowScaleRank: WindowScaleRank;
  readonly burnRateScore: number; readonly maxRelevantUsedPct: number; readonly configOrder: number;
}

interface EvalContext {
  readonly input: RankAccountCandidatesInput; readonly quotaProvider: QuotaProvider | null;
  readonly quotaOk: boolean; readonly targetIsLocal: boolean; readonly identityDomain: string;
  readonly excludedSet: ReadonlySet<string>; readonly accountsById: ReadonlyMap<string, QuotaAccount>;
}

type QuotaAccountLookup =
  | { readonly found: true; readonly account: QuotaAccount }
  | { readonly found: false; readonly unknownReason: AccountSelectionQuotaUnknownReason };

function unknownMetrics(reason: AccountSelectionQuotaUnknownReason): EvaluatedQuota {
  return {
    known: false, unknownReason: reason, hasSevenDayReset: false, sevenDayResetsAtMs: Number.POSITIVE_INFINITY,
    sevenDayUsedPct: null, maxRelevantUsedPct: 0, windowScaleRank: 2, burnRateScore: 0,
  };
}

function lookupQuotaAccount(ctx: EvalContext, accountAlias: string): QuotaAccountLookup {
  if (!ctx.quotaOk || ctx.quotaProvider === null) {
    return { found: false, unknownReason: mapUnavailableReasonToQuotaUnknown(ctx.input.quota?.unavailableReason) };
  }
  const localBinding = resolveAccountBindingForMachine(ctx.input.bindings, LOCAL_MACHINE_CODE, ctx.input.localCoreId, accountAlias);
  if (
    localBinding === null ||
    localBinding.accountRef === undefined ||
    resolveQuotaProviderForBindingAdapter(localBinding.adapter) !== ctx.quotaProvider
  ) {
    return { found: false, unknownReason: "quota_unknown:remote_unmapped" };
  }
  const account = ctx.accountsById.get(localBinding.accountRef);
  return account !== undefined
    ? { found: true, account }
    : { found: false, unknownReason: "quota_unknown:missing_account" };
}

function collectQuotaSkipReasons(
  quotaAccount: QuotaAccount, pool: TargetPoolSnapshot | null, limits: AccountSelectionLimits, reasons: AccountSelectionSkipReason[],
): void {
  const capPct = limits.accountQuotaCapPct;
  if (quotaAccount.disabled) reasons.push("account_disabled");
  if (quotaAccount.quarantined === true) reasons.push("account_quarantined");
  if (quotaAccount.unavailableReason !== null && UNUSABLE_QUOTA_REASONS.has(quotaAccount.unavailableReason)) {
    reasons.push("account_unusable");
  }
  const exhausted = pool !== null && (
    (pool.fiveHour.kind === "measured" && pool.fiveHour.usedPct >= capPct) ||
    (pool.sevenDay.kind === "measured" && pool.sevenDay.usedPct >= capPct)
  );
  if (exhausted) reasons.push("quota_exhausted");
  if (pool?.fiveHour.kind === "measured" && pool.fiveHour.usedPct >= limits.fiveHourQuotaCapPct && pool.fiveHour.usedPct < capPct) {
    reasons.push("five_hour_quota_high");
  }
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
  if (
    ctx.targetIsLocal &&
    targetBinding !== null &&
    (targetBinding.extraArgs?.includes(REQUIRE_SESSION_FLAG) ?? false) &&
    quotaAccount?.active === true
  ) {
    reasons.push("account_is_default_login");
  }
  if (ctx.excludedSet.has(accountAlias)) reasons.push("recently_exhausted");
  if (quotaAccount !== null) collectQuotaSkipReasons(quotaAccount, pool, ctx.input.limits, reasons);
  return reasons;
}

function evaluateQuotaMetrics(ctx: EvalContext, lookup: QuotaAccountLookup, pool: TargetPoolSnapshot | null): EvaluatedQuota {
  if (!lookup.found) return unknownMetrics(lookup.unknownReason);
  const { account } = lookup;
  if (account.status !== "ok") return unknownMetrics(mapUnavailableReasonToQuotaUnknown(account.unavailableReason));
  if (pool === null || (pool.fiveHour.kind === "not_reported" && pool.sevenDay.kind === "not_reported")) {
    return unknownMetrics("quota_unknown:window_not_reported");
  }
  const hasUsableWindow =
    pool.fiveHour.kind === "measured" || pool.fiveHour.kind === "unlimited" ||
    pool.sevenDay.kind === "measured" || pool.sevenDay.kind === "unlimited";
  if (!hasUsableWindow) {
    return unknownMetrics(mapUnavailableReasonToQuotaUnknown(pool.fiveHour.unavailableReason ?? pool.sevenDay.unavailableReason));
  }
  const updatedAtMs = parseTimestampMs(account.dataUpdatedAt);
  if (updatedAtMs === null || ctx.input.nowMs - updatedAtMs > ctx.input.limits.quotaMaxStaleSeconds * 1_000) {
    return unknownMetrics("quota_unknown:stale_data");
  }
  const resetsAtMs = pool.sevenDay.kind === "measured" ? pool.sevenDay.resetsAtMs : null;
  const maxRelevantUsedPct = Math.max(
    pool.fiveHour.kind === "measured" ? pool.fiveHour.usedPct : 0,
    pool.sevenDay.kind === "measured" ? pool.sevenDay.usedPct : 0,
  );
  const burn = computeBurnRate(pool, ctx.input.nowMs);
  return {
    known: true,
    unknownReason: null,
    windowScaleRank: burn.windowScaleRank,
    burnRateScore: burn.burnRateScore,
    hasSevenDayReset: resetsAtMs !== null,
    sevenDayResetsAtMs: resetsAtMs ?? Number.POSITIVE_INFINITY,
    sevenDayUsedPct: pool.sevenDay.kind === "measured" ? pool.sevenDay.usedPct : null,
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
    unknownReason: metrics.unknownReason,
    idleBorrowRank: borrowedExpiring && load.effectiveGlobalLoad === 0 ? 0 : 1,
    effectiveGlobalLoad: load.effectiveGlobalLoad,
    effectiveTargetMachineLoad: load.effectiveTargetMachineLoad,
    knownQuotaRank: metrics.known ? 0 : 1,
    windowScaleRank: metrics.windowScaleRank,
    burnRateScore: metrics.burnRateScore,
    maxRelevantUsedPct: metrics.maxRelevantUsedPct,
    configOrder,
  };
}

function isBorrowEligibleBinding(ctx: EvalContext, binding: AccountBindingEntry, poolSet: ReadonlySet<string>, seen: ReadonlySet<string>): boolean {
  return (
    binding.lendable === true &&
    ctx.input.protectedLiaisonAliases?.has(binding.accountAlias) !== true &&
    !poolSet.has(binding.accountAlias) &&
    !seen.has(binding.accountAlias) &&
    bindingMatchesTargetMachine(binding.machineId, ctx.input.targetMachineId, ctx.input.localCoreId) &&
    isAccountBindingCompatibleWithProgram(binding, ctx.input.aiProgram)
  );
}

function tryBuildBorrowCandidate(
  ctx: EvalContext, binding: AccountBindingEntry, configOrder: number,
): SortableCandidate | null {
  const { input } = ctx;
  const lookup = lookupQuotaAccount(ctx, binding.accountAlias);
  const quotaAccount = lookup.found ? lookup.account : null;
  const pool = quotaAccount !== null ? resolveTargetPoolSnapshot(quotaAccount, ctx.quotaProvider, input.model, input.nowMs) : null;
  if (collectSkipReasons(ctx, binding.accountAlias, binding, quotaAccount, pool).length > 0) return null;
  const metrics = evaluateQuotaMetrics(ctx, lookup, pool);
  if (!metrics.known || !metrics.hasSevenDayReset || metrics.sevenDayUsedPct === null) return null;
  const hoursUntilReset = (metrics.sevenDayResetsAtMs - input.nowMs) / HOUR_MS;
  if (hoursUntilReset <= 0 || hoursUntilReset > input.limits.burnBeforeResetHours) return null;
  if (100 - metrics.sevenDayUsedPct < input.limits.borrowMinRemainingPct) return null;
  return buildSortableCandidate(binding.accountAlias, true, getLoad(ctx, binding.accountAlias), metrics, configOrder);
}

function collectBorrowCandidates(ctx: EvalContext, poolSet: ReadonlySet<string>, startOrder: number): readonly SortableCandidate[] {
  const { input } = ctx;
  if (!ctx.quotaOk || !input.allowBorrowExpiring || input.limits.burnBeforeResetHours <= 0) return [];
  const seenAliases = new Set<string>();
  const borrowed: SortableCandidate[] = [];
  for (const binding of input.bindings) {
    if (!isBorrowEligibleBinding(ctx, binding, poolSet, seenAliases)) continue;
    seenAliases.add(binding.accountAlias);
    const candidate = tryBuildBorrowCandidate(ctx, binding, startOrder + borrowed.length);
    if (candidate !== null) borrowed.push(candidate);
  }
  return borrowed;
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
    a.windowScaleRank - b.windowScaleRank,
    compareNumber(b.burnRateScore, a.burnRateScore),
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
  const unavailableReason: QuotaUnavailableReason | undefined = !ctx.quotaOk
    ? (ctx.input.quota?.unavailableReason ?? "not_configured")
    : undefined;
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
  const lookup = lookupQuotaAccount(ctx, accountAlias);
  const quotaAccount = lookup.found ? lookup.account : null;
  const pool = quotaAccount !== null ? resolveTargetPoolSnapshot(quotaAccount, ctx.quotaProvider, ctx.input.model, ctx.input.nowMs) : null;
  const reasons = collectSkipReasons(ctx, accountAlias, targetBinding, quotaAccount, pool);
  if (reasons.length > 0 && reasons[0] !== undefined) {
    return { kind: "skipped", entry: { accountAlias, reason: reasons[0], allReasons: reasons } };
  }
  const metrics = evaluateQuotaMetrics(ctx, lookup, pool);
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
    targetIsLocal: isLocalMachineBindingKey(input.targetMachineId, input.localCoreId),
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
    ...(item.unknownReason !== null ? { unknownReason: item.unknownReason } : {}),
  }));
  return { ranked, skipped, record: buildSelectionRecord(ctx, ranked, skipped) };
}
