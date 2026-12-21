import { z } from "zod";
import type { AccountBindingEntry } from "../config/account-bindings.ts";
import type { AiProgramEntry } from "../config/ai-programs.ts";
import {
  AccountAliasSchema,
  AccountSelectionStrategySchema,
  type AccountSelectionStrategy,
} from "../config/roles.ts";
import {
  isExplicitThirdPartyModel,
  selectAccountQuotaWindowsForModel,
} from "./quota-functions.ts";
import {
  QuotaUnavailableReasonSchema,
  type QuotaAccount,
  type QuotaExtraPool,
  type QuotaProvider,
  type QuotaProviderGroup,
  type QuotaUnavailableReason,
  type QuotaWindow,
} from "./quota-schemas.ts";

export const ACCOUNT_SELECTION_MAX_SKIPPED_SAMPLE = 8;

export const ACCOUNT_SELECTION_QUOTA_UNKNOWN_REASONS = [
  "quota_unknown:remote_unmapped",
  "quota_unknown:missing_account",
  "quota_unknown:rate_limited",
  "quota_unknown:timeout",
  "quota_unknown:command_failed",
  "quota_unknown:parse_error",
  "quota_unknown:no_data",
  "quota_unknown:window_not_reported",
  "quota_unknown:stale_data",
] as const;
export const AccountSelectionQuotaUnknownReasonSchema = z.enum(
  ACCOUNT_SELECTION_QUOTA_UNKNOWN_REASONS,
);
export type AccountSelectionQuotaUnknownReason = z.infer<
  typeof AccountSelectionQuotaUnknownReasonSchema
>;

export const ACCOUNT_SELECTION_SKIP_REASONS = [
  "no_target_binding",
  "adapter_incompatible",
  "account_is_default_login",
  "recently_exhausted",
  "account_disabled",
  "account_quarantined",
  "account_unusable",
  "quota_exhausted",
  "five_hour_quota_high",
  "pool_rate_limited",
  ...ACCOUNT_SELECTION_QUOTA_UNKNOWN_REASONS,
] as const;
export const AccountSelectionSkipReasonSchema = z.enum(
  ACCOUNT_SELECTION_SKIP_REASONS,
);
export type AccountSelectionSkipReason = z.infer<
  typeof AccountSelectionSkipReasonSchema
>;

export const ACCOUNT_SELECTION_QUOTA_DATA_STATUSES = [
  "ok",
  "unavailable",
] as const;
export const AccountSelectionQuotaDataStatusSchema = z.enum(
  ACCOUNT_SELECTION_QUOTA_DATA_STATUSES,
);
export type AccountSelectionQuotaDataStatus = z.infer<
  typeof AccountSelectionQuotaDataStatusSchema
>;

export const AccountSelectionSkippedSampleSchema = z.strictObject({
  accountAlias: AccountAliasSchema,
  reason: AccountSelectionSkipReasonSchema,
  allReasons: z.array(AccountSelectionSkipReasonSchema).min(1).optional(),
  liveLoad: z.number().int().nonnegative().optional(),
});
export type AccountSelectionSkippedSample = z.infer<
  typeof AccountSelectionSkippedSampleSchema
>;

export const AccountSelectionRecordSchema = z.strictObject({
  strategy: AccountSelectionStrategySchema,
  quotaDataStatus: AccountSelectionQuotaDataStatusSchema,
  quotaUnavailableReason: QuotaUnavailableReasonSchema.optional(),
  selectedAlias: AccountAliasSchema.nullable(),
  borrowedExpiring: z.boolean(),
  totalCandidates: z.number().int().nonnegative(),
  skippedByReason: z.partialRecord(
    AccountSelectionSkipReasonSchema,
    z.number().int().nonnegative(),
  ),
  skippedSample: z
    .array(AccountSelectionSkippedSampleSchema)
    .max(ACCOUNT_SELECTION_MAX_SKIPPED_SAMPLE),
});
export type AccountSelectionRecord = z.infer<
  typeof AccountSelectionRecordSchema
>;

export interface AccountLoadMetrics {
  readonly effectiveGlobalLoad: number;
  readonly effectiveTargetMachineLoad: number;
}

export interface AccountSelectionLimits {
  readonly accountQuotaCapPct: number;
  readonly fiveHourQuotaCapPct: number;
  readonly burnBeforeResetHours: number;
  readonly borrowMinRemainingPct: number;
  readonly quotaMaxStaleSeconds: number;
}

export interface RankAccountCandidatesInput {
  readonly strategy: AccountSelectionStrategy;
  readonly accountAliases: readonly string[];
  readonly aiProgram: Pick<AiProgramEntry, "id" | "mode" | "adapter" | "modelVendorRules">;
  readonly model: string;
  readonly targetMachineId: string;
  readonly localCoreId: string | null | undefined;
  readonly bindings: readonly AccountBindingEntry[];
  readonly quota: QuotaProviderGroup | null | undefined;
  readonly nowMs: number;
  readonly loads: Readonly<Record<string, AccountLoadMetrics>>;
  readonly allowBorrowExpiring: boolean;
  readonly excludeAccountAliases?: readonly string[];
  readonly protectedLiaisonAliases?: ReadonlySet<string>;
  readonly limits: AccountSelectionLimits;
}

export interface RankedAccountCandidate {
  readonly accountAlias: string;
  readonly borrowedExpiring: boolean;
  readonly unknownReason?: AccountSelectionQuotaUnknownReason;
}

export interface SkippedAccountCandidate {
  readonly accountAlias: string;
  readonly reason: AccountSelectionSkipReason;
  readonly allReasons: readonly AccountSelectionSkipReason[];
}

export interface RankAccountCandidatesResult {
  readonly ranked: readonly RankedAccountCandidate[];
  readonly skipped: readonly SkippedAccountCandidate[];
  readonly record: AccountSelectionRecord;
}

/**
 * Builds the canonical account identity key `${quotaSourceOrAdapter}\0${accountAlias}`
 * shared by load tracking, reservation tracking, and candidate ranking.
 */
export function buildAccountIdentityKey(
  quotaSourceOrAdapter: string,
  accountAlias: string,
): string {
  return `${quotaSourceOrAdapter}\0${accountAlias}`;
}

interface EffectiveWindow {
  readonly kind: "measured" | "unlimited" | "not_reported" | "unavailable";
  readonly usedPct: number;
  readonly resetsAtMs: number | null;
  readonly unavailableReason: QuotaUnavailableReason | null;
}

export interface TargetPoolSnapshot {
  readonly fiveHour: EffectiveWindow;
  readonly sevenDay: EffectiveWindow;
  readonly rateLimitedActive: boolean;
}

const NOT_REPORTED_WINDOW: EffectiveWindow = {
  kind: "not_reported",
  usedPct: 0,
  resetsAtMs: null,
  unavailableReason: null,
};

export function parseTimestampMs(iso: string | null | undefined): number | null {
  if (iso === null || iso === undefined) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function mapUnavailableReasonToQuotaUnknown(
  reason: QuotaUnavailableReason | null | undefined,
): AccountSelectionQuotaUnknownReason {
  switch (reason) {
    case "rate_limited":
      return "quota_unknown:rate_limited";
    case "timeout":
      return "quota_unknown:timeout";
    case "command_failed":
      return "quota_unknown:command_failed";
    case "parse_error":
      return "quota_unknown:parse_error";
    case "no_data":
    case "not_configured":
    case "command_not_found":
    case "not_logged_in":
    case "login_expired":
    case "free_plan":
    case null:
    case undefined:
      return "quota_unknown:no_data";
  }
}

function toEffectiveWindow(window: QuotaWindow, nowMs: number): EffectiveWindow {
  if (window.status === "measured") {
    const resetsAtMs = parseTimestampMs(window.resetsAt);
    if (resetsAtMs !== null && resetsAtMs <= nowMs) {
      return { kind: "measured", usedPct: 0, resetsAtMs: null, unavailableReason: null };
    }
    return { kind: "measured", usedPct: window.usedPct, resetsAtMs, unavailableReason: null };
  }
  if (window.status === "unavailable") {
    return { kind: "unavailable", usedPct: 0, resetsAtMs: null, unavailableReason: window.reason };
  }
  return { kind: window.status, usedPct: 0, resetsAtMs: null, unavailableReason: null };
}

function isRateLimitActive(rateLimited: boolean | undefined, until: string | null | undefined, nowMs: number): boolean {
  if (rateLimited !== true) return false;
  const untilMs = parseTimestampMs(until);
  return untilMs === null || untilMs > nowMs;
}

function mergeHigherUsageWindow(primary: EffectiveWindow, scoped: EffectiveWindow): EffectiveWindow {
  if (scoped.kind !== "measured") return primary;
  if (primary.kind !== "measured") return scoped;
  return scoped.usedPct > primary.usedPct ? scoped : primary;
}

function findMatchingScopedPools(account: QuotaAccount, model: string): readonly QuotaExtraPool[] {
  const normalized = model.trim().toLowerCase();
  if (normalized.length === 0) return [];
  const tokens = new Set(normalized.split(/[^a-z0-9]+/u).filter((token) => token.length > 0));
  return account.extraPools.filter((pool) => {
    const key = pool.poolKey.trim().toLowerCase();
    return key.length > 0 && (key === normalized || tokens.has(key));
  });
}

export function resolveTargetPoolSnapshot(
  account: QuotaAccount, quotaProvider: QuotaProvider | null, model: string, nowMs: number,
): TargetPoolSnapshot {
  const selected = selectAccountQuotaWindowsForModel(account, model);
  if (selected.poolKey !== null) {
    const matched = account.extraPools.find((pool) => pool.poolKey === selected.poolKey);
    return {
      fiveHour: toEffectiveWindow(selected.fiveHour, nowMs),
      sevenDay: toEffectiveWindow(selected.sevenDay, nowMs),
      rateLimitedActive: isRateLimitActive(matched?.rateLimited, matched?.rateLimitedUntil, nowMs),
    };
  }
  if (quotaProvider === "agy" && isExplicitThirdPartyModel(model.trim().toLowerCase())) {
    return { fiveHour: NOT_REPORTED_WINDOW, sevenDay: NOT_REPORTED_WINDOW, rateLimitedActive: false };
  }
  let fiveHour = toEffectiveWindow(account.fiveHour, nowMs);
  let sevenDay = toEffectiveWindow(account.sevenDay, nowMs);
  let rateLimitedActive = isRateLimitActive(account.rateLimited, account.rateLimitedUntil, nowMs);
  if (quotaProvider === "claude_code" && account.extraPools.length > 0) {
    for (const scoped of findMatchingScopedPools(account, model)) {
      fiveHour = mergeHigherUsageWindow(fiveHour, toEffectiveWindow(scoped.fiveHour, nowMs));
      sevenDay = mergeHigherUsageWindow(sevenDay, toEffectiveWindow(scoped.sevenDay, nowMs));
      rateLimitedActive = rateLimitedActive || isRateLimitActive(scoped.rateLimited, scoped.rateLimitedUntil, nowMs);
    }
  }
  return { fiveHour, sevenDay, rateLimitedActive };
}

export function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareNumber(a: number, b: number): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

export function firstNonZero(diffs: readonly number[]): number {
  for (const diff of diffs) {
    if (diff !== 0) return diff;
  }
  return 0;
}
