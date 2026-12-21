import {
  IsoTimestampSchema,
  QuotaAccountIdSchema,
  containsEmailLikeText,
  type QuotaAccount,
  type QuotaAccountId,
  type QuotaPlanLabel,
  type QuotaUnavailableReason,
} from "@orca-board/contract";
import { z } from "zod";

export interface QuotaRunningInstance {
  readonly pid: number;
  readonly accountNumber: number;
}

interface QuotaParseSuccess {
  readonly ok: true;
  readonly accounts: readonly QuotaAccount[];
  readonly runningInstances: readonly QuotaRunningInstance[];
  readonly groupDataUpdatedAt: string | null;
}

interface QuotaParseFailure {
  readonly ok: false;
  readonly reason: "parse_error";
  readonly errorCategory: "invalid_json" | "unsupported_format" | "schema_mismatch";
  readonly fieldPaths: readonly string[];
}

export type QuotaParseResult = QuotaParseSuccess | QuotaParseFailure;

export const POSITIVE_INT_SCHEMA = z.number().int().positive();
export const USED_PCT_SCHEMA = z.number().min(0).max(100);
const MAX_SHORT_LABEL_LENGTH = 80;
const MAX_FIELD_PATHS = 20;

const RAW_RUNNING_INSTANCE_SCHEMA = z.object({
  pid: POSITIVE_INT_SCHEMA,
  accountNumber: POSITIVE_INT_SCHEMA,
});

export const SAFE_RUNNING_INSTANCES_SCHEMA = z.array(RAW_RUNNING_INSTANCE_SCHEMA).optional();

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Redacts any path segment shaped like an email and never leaks raw input values.
 */
export function sanitizeZodFieldPaths(issues: readonly z.core.$ZodIssue[]): readonly string[] {
  const paths: string[] = [];
  for (const issue of issues) {
    if (paths.length >= MAX_FIELD_PATHS) break;
    const segments = issue.path.map((segment) => {
      const text = String(segment);
      return containsEmailLikeText(text) ? "<redacted-key>" : text;
    });
    paths.push(`${segments.join(".")}:${issue.code}`);
  }
  return paths;
}

export function normalizeIsoTimestamp(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || containsEmailLikeText(trimmed)) return null;
  const parsed = IsoTimestampSchema.safeParse(trimmed);
  if (!parsed.success) return null;
  const ms = Date.parse(parsed.data);
  if (!Number.isFinite(ms)) return null;
  return parsed.data;
}

/**
 * Computes `dataUpdatedAt` as the older of the tool-reported timestamp
 * (`usageFetchedAt` or `completedAtMs - usageAgeSeconds * 1000`) and the
 * completion time of this command execution.
 */
export function resolveDataUpdatedAt(params: {
  readonly usageFetchedAt?: string | null | undefined;
  readonly usageAgeSeconds?: number | null | undefined;
  readonly completedAtMs: number;
}): string {
  const normalizedFetched = normalizeIsoTimestamp(params.usageFetchedAt);
  let reportedMs: number | null = null;
  if (normalizedFetched !== null) {
    reportedMs = Date.parse(normalizedFetched);
  } else if (
    typeof params.usageAgeSeconds === "number" &&
    Number.isFinite(params.usageAgeSeconds) &&
    params.usageAgeSeconds >= 0
  ) {
    reportedMs = params.completedAtMs - params.usageAgeSeconds * 1_000;
  }
  const effectiveMs =
    reportedMs !== null && Number.isFinite(reportedMs)
      ? Math.min(reportedMs, params.completedAtMs)
      : params.completedAtMs;
  return new Date(effectiveMs).toISOString();
}

function computeGroupDataUpdatedAt(accounts: readonly QuotaAccount[]): string | null {
  let oldestMs: number | null = null;
  let oldestIso: string | null = null;
  for (const account of accounts) {
    if (account.status !== "ok" || account.dataUpdatedAt === null) continue;
    const ms = Date.parse(account.dataUpdatedAt);
    if (!Number.isFinite(ms)) continue;
    if (oldestMs === null || ms < oldestMs) {
      oldestMs = ms;
      oldestIso = account.dataUpdatedAt;
    }
  }
  return oldestIso;
}

const EXACT_PLAN_LABELS: Readonly<Record<string, QuotaPlanLabel>> = {
  pro: "Pro",
  max: "Max",
  ultra: "Ultra",
  free: "Free",
  team: "Team",
  plus: "Plus",
};

export function normalizePlanLabel(rawLabel: string | null | undefined): QuotaPlanLabel | null {
  if (typeof rawLabel !== "string") return null;
  const trimmed = rawLabel.trim();
  if (trimmed.length === 0 || containsEmailLikeText(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  const exact = EXACT_PLAN_LABELS[lower];
  if (exact !== undefined) return exact;
  if (/^max(?:\s+\d+x)?$/u.test(lower)) return "Max";
  return null;
}

export function sanitizePoolText(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || containsEmailLikeText(trimmed)) return null;
  return trimmed.slice(0, MAX_SHORT_LABEL_LENGTH);
}

function mapUsageErrorToReason(params: {
  readonly usageError?: string | null | undefined;
  readonly planLabel: QuotaPlanLabel | null;
  readonly planTier?: string | null | undefined;
  readonly planExpired?: boolean | undefined;
}): QuotaUnavailableReason {
  const errText = (params.usageError ?? "").trim().toLowerCase();
  if (errText.length > 0) {
    if (/429|rate[_ -]?limit|too[_ -]?many/u.test(errText)) return "rate_limited";
    if (/not[_ -]?logged[_ -]?in|no[_ -]?login|missing[_ -]?auth/u.test(errText)) return "not_logged_in";
    if (/auth|login|expir|401|unauthoriz|token/u.test(errText)) return "login_expired";
  }
  if (params.planExpired === true) return "login_expired";
  const tierText = (params.planTier ?? "").trim().toLowerCase();
  if (params.planLabel === "Free" || tierText.includes("free")) return "free_plan";
  if (errText.length > 0) return "command_failed";
  return "no_data";
}

export function toQuotaAccountId(accountNumber: number): QuotaAccountId {
  return QuotaAccountIdSchema.parse(String(accountNumber));
}

export function buildUnavailableQuotaAccount(params: {
  readonly accountId: QuotaAccountId;
  readonly slotNumber: number | null;
  readonly shortName: string | null;
  readonly active: boolean;
  readonly disabled: boolean;
  readonly planLabel: QuotaPlanLabel | null;
  readonly usageError: string | null | undefined;
  readonly planTier: string | null | undefined;
  readonly planExpired: boolean | undefined;
  readonly lastGoodFetchedAt: string | null | undefined;
  readonly usageRetryAt: string | null | undefined;
}): QuotaAccount {
  const reason = mapUsageErrorToReason({
    usageError: params.usageError,
    planLabel: params.planLabel,
    planTier: params.planTier,
    planExpired: params.planExpired,
  });
  return {
    accountId: params.accountId,
    slotNumber: params.slotNumber,
    shortName: params.shortName,
    active: params.active,
    disabled: params.disabled,
    planLabel: params.planLabel,
    fiveHour: { status: "unavailable", reason },
    sevenDay: { status: "unavailable", reason },
    extraPools: [],
    status: "unavailable",
    unavailableReason: reason,
    dataUpdatedAt: null,
    lastKnownAt: normalizeIsoTimestamp(params.lastGoodFetchedAt),
    retryAt: normalizeIsoTimestamp(params.usageRetryAt),
  };
}

interface RateLimitFlags {
  readonly rateLimited: true;
  readonly rateLimitedUntil: string | null;
}

export function mapLimitedPoolFlags(
  entry: { readonly until?: unknown } | null | undefined,
): RateLimitFlags | null {
  if (entry === undefined || entry === null) return null;
  const rawUntil = typeof entry.until === "string" ? entry.until : null;
  return {
    rateLimited: true,
    rateLimitedUntil: normalizeIsoTimestamp(rawUntil),
  };
}

export function buildQuotaParseSuccess(
  accounts: readonly QuotaAccount[],
  runningInstances: readonly QuotaRunningInstance[] | undefined,
): QuotaParseResult {
  return {
    ok: true,
    accounts,
    runningInstances: runningInstances ?? [],
    groupDataUpdatedAt: computeGroupDataUpdatedAt(accounts),
  };
}
