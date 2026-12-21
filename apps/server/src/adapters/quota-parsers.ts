import {
  QUOTA_THIRD_PARTY_POOL_KEY,
  QuotaAccountIdSchema,
  QuotaExtraPoolSchema,
  QuotaStatusSchema,
  QuotaUnavailableReasonSchema,
  QuotaWindowSchema,
  parseJson,
  type AccountBindingEntry,
  type QuotaAccount,
  type QuotaExtraPool,
  type QuotaProvider,
  type QuotaWindow,
} from "@orca-board/contract";
import { z } from "zod";
import { resolveAccountShortNameByNumber, type AccountsConfigMap } from "./config-schema.ts";
import {
  POSITIVE_INT_SCHEMA,
  SAFE_RUNNING_INSTANCES_SCHEMA,
  USED_PCT_SCHEMA,
  buildQuotaParseSuccess,
  buildUnavailableQuotaAccount,
  isPlainObject,
  mapLimitedPoolFlags,
  normalizeIsoTimestamp,
  normalizePlanLabel,
  resolveDataUpdatedAt,
  sanitizePoolText,
  sanitizeZodFieldPaths,
  toQuotaAccountId,
  type QuotaParseResult,
} from "./quota-parser-shared.ts";

export type { QuotaParseResult, QuotaRunningInstance } from "./quota-parser-shared.ts";

export interface ParseQuotaOutputOptions {
  readonly stdout: string;
  readonly provider: QuotaProvider;
  readonly machineId: string;
  readonly accountsConfig: AccountsConfigMap;
  readonly accountBindings?: readonly AccountBindingEntry[] | undefined;
  readonly localCoreId?: string | null | undefined;
  readonly completedAtMs: number;
}

const STANDARD_ACCOUNT_SCHEMA = z.object({
  accountId: QuotaAccountIdSchema, slotNumber: POSITIVE_INT_SCHEMA.nullable().optional(),
  active: z.boolean().optional(), disabled: z.boolean().optional(), planLabel: z.string().nullable().optional(),
  fiveHour: QuotaWindowSchema.optional(), sevenDay: QuotaWindowSchema.optional(),
  extraPools: z.array(QuotaExtraPoolSchema).optional(), status: QuotaStatusSchema.optional(),
  unavailableReason: QuotaUnavailableReasonSchema.nullable().optional(), dataUpdatedAt: z.string().nullable().optional(),
  lastKnownAt: z.string().nullable().optional(), retryAt: z.string().nullable().optional(),
  usageFetchedAt: z.string().nullable().optional(), usageAgeSeconds: z.number().nonnegative().nullable().optional(),
  rateLimited: z.boolean().optional(), rateLimitedUntil: z.string().nullable().optional(), quarantined: z.boolean().optional(),
});

const STANDARD_PAYLOAD_SCHEMA = z.object({
  orcaQuotaSchemaVersion: z.literal(1), accounts: z.array(STANDARD_ACCOUNT_SCHEMA), runningInstances: SAFE_RUNNING_INSTANCES_SCHEMA,
});
const AGY_BUCKET_SCHEMA = z.object({ usedPct: USED_PCT_SCHEMA, resetsAt: z.string().nullable().optional() });
const AGY_LIMITED_POOL_ENTRY_SCHEMA = z.object({ until: z.unknown().optional() });
const AGY_LIMITED_POOLS_SCHEMA = z.object({
  gemini: AGY_LIMITED_POOL_ENTRY_SCHEMA.nullable().optional(),
  "3p": AGY_LIMITED_POOL_ENTRY_SCHEMA.nullable().optional(),
});
const AGY_ACCOUNT_SCHEMA = z.object({
  number: POSITIVE_INT_SCHEMA, active: z.boolean().optional(), disabled: z.boolean().optional(), usageStatus: z.string(),
  usage: z.record(z.string(), AGY_BUCKET_SCHEMA).nullable().optional(), usageFetchedAt: z.string().nullable().optional(),
  usageAgeSeconds: z.number().nonnegative().nullable().optional(), usageError: z.string().nullable().optional(),
  usageRetryAt: z.string().nullable().optional(), lastGoodFetchedAt: z.string().nullable().optional(),
  limitedPools: AGY_LIMITED_POOLS_SCHEMA.nullable().optional(),
  quarantined: z.boolean().optional(),
  plan: z.object({ label: z.string().nullable().optional(), tier: z.string().nullable().optional(), expired: z.boolean().optional() }).nullable().optional(),
});
const AGY_PAYLOAD_SCHEMA = z.object({
  schemaVersion: z.literal(1), activeAccountNumber: POSITIVE_INT_SCHEMA.nullable().optional(),
  backend: z.string().optional(), accounts: z.array(AGY_ACCOUNT_SCHEMA), runningInstances: SAFE_RUNNING_INSTANCES_SCHEMA,
});
const CSWAP_WINDOW_SCHEMA = z.object({ pct: USED_PCT_SCHEMA, resetsAt: z.string().nullable().optional() });
const CSWAP_SCOPED_WINDOW_SCHEMA = z.object({ name: z.string(), pct: USED_PCT_SCHEMA, resetsAt: z.string().nullable().optional() });
const CSWAP_ACCOUNT_SCHEMA = z.object({
  number: POSITIVE_INT_SCHEMA, active: z.boolean().optional(), disabled: z.boolean().optional(), usageStatus: z.string(),
  usage: z.object({
    source: z.string().nullable().optional(), fiveHour: CSWAP_WINDOW_SCHEMA.nullable().optional(),
    sevenDay: CSWAP_WINDOW_SCHEMA.nullable().optional(), scoped: z.array(CSWAP_SCOPED_WINDOW_SCHEMA).optional(),
  }).nullable().optional(),
  plan: z.object({
    label: z.string().nullable().optional(), tier: z.string().nullable().optional(),
    planDisplayName: z.string().nullable().optional(), expired: z.boolean().optional(),
  }).nullable().optional(),
  usageFetchedAt: z.string().nullable().optional(), usageAgeSeconds: z.number().nonnegative().nullable().optional(),
  usageError: z.string().nullable().optional(), usageRetryAt: z.string().nullable().optional(),
  lastGoodFetchedAt: z.string().nullable().optional(),
});
const CSWAP_PAYLOAD_SCHEMA = z.object({
  schemaVersion: z.literal(1), activeAccountNumber: POSITIVE_INT_SCHEMA.nullable().optional(),
  accounts: z.array(CSWAP_ACCOUNT_SCHEMA), runningInstances: SAFE_RUNNING_INSTANCES_SCHEMA,
});

function lookupShortName(options: ParseQuotaOutputOptions, accountId: string): string | null {
  return resolveAccountShortNameByNumber(options.accountsConfig, options.machineId, options.provider, accountId, {
    accountBindings: options.accountBindings, localCoreId: options.localCoreId,
  });
}

function hasAgyUsageBuckets(accounts: readonly unknown[]): boolean {
  return accounts.some((item) => {
    if (!isPlainObject(item) || !isPlainObject(item["usage"])) return false;
    return Object.keys(item["usage"]).some((key) => key.startsWith("gemini-") || key.startsWith("3p-"));
  });
}

function hasCswapAccountShape(accounts: readonly unknown[]): boolean {
  return accounts.some((item) => {
    if (!isPlainObject(item)) return false;
    if ("usageStatus" in item || "plan" in item) return true;
    return isPlainObject(item["usage"]) && ("fiveHour" in item["usage"] || "sevenDay" in item["usage"]);
  });
}

function schemaMismatchFailure(issues: readonly z.core.$ZodIssue[]): QuotaParseResult {
  return { ok: false, reason: "parse_error", errorCategory: "schema_mismatch", fieldPaths: sanitizeZodFieldPaths(issues) };
}

function parseSlotNumberFromId(accountId: string, explicit: number | null | undefined): number | null {
  if (explicit !== undefined) return explicit;
  if (accountId === "default") return null;
  const parsed = Number.parseInt(accountId, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function mapStandardPayload(raw: unknown, options: ParseQuotaOutputOptions): QuotaParseResult {
  const parsed = STANDARD_PAYLOAD_SCHEMA.safeParse(raw);
  if (!parsed.success) return schemaMismatchFailure(parsed.error.issues);
  const accounts: QuotaAccount[] = parsed.data.accounts.map((item) => {
    const status = item.status ?? "ok";
    const dataUpdatedAt = item.dataUpdatedAt !== undefined && item.dataUpdatedAt !== null
      ? resolveDataUpdatedAt({ usageFetchedAt: item.dataUpdatedAt, completedAtMs: options.completedAtMs })
      : item.usageFetchedAt !== undefined || item.usageAgeSeconds !== undefined
        ? resolveDataUpdatedAt({ usageFetchedAt: item.usageFetchedAt, usageAgeSeconds: item.usageAgeSeconds, completedAtMs: options.completedAtMs })
        : null;
    return {
      accountId: item.accountId, slotNumber: parseSlotNumberFromId(item.accountId, item.slotNumber),
      shortName: lookupShortName(options, item.accountId), active: item.active ?? false, disabled: item.disabled ?? false,
      planLabel: normalizePlanLabel(item.planLabel), fiveHour: item.fiveHour ?? { status: "not_reported" },
      sevenDay: item.sevenDay ?? { status: "not_reported" }, extraPools: item.extraPools ?? [], status,
      unavailableReason: status === "unavailable" ? (item.unavailableReason ?? "no_data") : null, dataUpdatedAt,
      lastKnownAt: normalizeIsoTimestamp(item.lastKnownAt), retryAt: normalizeIsoTimestamp(item.retryAt),
      ...(item.rateLimited === true ? { rateLimited: true, rateLimitedUntil: normalizeIsoTimestamp(item.rateLimitedUntil) } : {}),
      ...(item.quarantined === true ? { quarantined: true } : {}),
    };
  });
  return buildQuotaParseSuccess(accounts, parsed.data.runningInstances);
}

function mapAgyBucket(bucket: z.infer<typeof AGY_BUCKET_SCHEMA> | undefined): QuotaWindow {
  if (bucket === undefined) return { status: "not_reported" };
  return { status: "measured", usedPct: bucket.usedPct, resetsAt: normalizeIsoTimestamp(bucket.resetsAt) };
}

interface CommonToolAccountFields {
  readonly number: number; readonly active?: boolean | undefined; readonly disabled?: boolean | undefined;
  readonly usageStatus: string; readonly usageFetchedAt?: string | null | undefined;
  readonly usageAgeSeconds?: number | null | undefined; readonly usageError?: string | null | undefined;
  readonly usageRetryAt?: string | null | undefined; readonly lastGoodFetchedAt?: string | null | undefined;
  readonly plan?: {
    readonly label?: string | null | undefined; readonly tier?: string | null | undefined;
    readonly planDisplayName?: string | null | undefined; readonly expired?: boolean | undefined;
  } | null | undefined;
}

function mapParsedToolAccount(params: {
  readonly item: CommonToolAccountFields;
  readonly activeAccountNumber: number | null | undefined;
  readonly options: ParseQuotaOutputOptions;
  readonly mapWindows: () => Pick<QuotaAccount, "fiveHour" | "sevenDay" | "extraPools"> | null;
}): QuotaAccount {
  const { item, options } = params;
  const accountId = toQuotaAccountId(item.number);
  const planLabel = normalizePlanLabel(item.plan?.planDisplayName) ?? normalizePlanLabel(item.plan?.label);
  const baseIdentity = {
    accountId, slotNumber: item.number, shortName: lookupShortName(options, accountId),
    active: item.active ?? params.activeAccountNumber === item.number, disabled: item.disabled ?? false, planLabel,
  };
  const windows = item.usageStatus === "ok" ? params.mapWindows() : null;
  if (windows === null) {
    return buildUnavailableQuotaAccount({
      ...baseIdentity, usageError: item.usageError, planTier: item.plan?.tier,
      planExpired: item.plan?.expired, lastGoodFetchedAt: item.lastGoodFetchedAt, usageRetryAt: item.usageRetryAt,
    });
  }
  return {
    ...baseIdentity, ...windows, status: "ok", unavailableReason: null,
    dataUpdatedAt: resolveDataUpdatedAt({ usageFetchedAt: item.usageFetchedAt, usageAgeSeconds: item.usageAgeSeconds, completedAtMs: options.completedAtMs }),
    lastKnownAt: normalizeIsoTimestamp(item.lastGoodFetchedAt), retryAt: normalizeIsoTimestamp(item.usageRetryAt),
  };
}

function mapAgyPayload(raw: unknown, options: ParseQuotaOutputOptions): QuotaParseResult {
  const parsed = AGY_PAYLOAD_SCHEMA.safeParse(raw);
  if (!parsed.success) return schemaMismatchFailure(parsed.error.issues);
  const accounts: QuotaAccount[] = parsed.data.accounts.map((item) => {
    const geminiLimited = mapLimitedPoolFlags(item.limitedPools?.gemini);
    const thirdPartyLimited = mapLimitedPoolFlags(item.limitedPools?.["3p"]);
    const base = mapParsedToolAccount({
      item, activeAccountNumber: parsed.data.activeAccountNumber, options,
      mapWindows: () => {
        const usage = item.usage;
        if (usage === undefined || usage === null) return null;
        const thirdParty5h = usage["3p-5h"];
        const thirdPartyWeekly = usage["3p-weekly"];
        const extraPools: QuotaExtraPool[] =
          thirdParty5h !== undefined || thirdPartyWeekly !== undefined || thirdPartyLimited !== null
            ? [{ poolKey: QUOTA_THIRD_PARTY_POOL_KEY, label: "Third-Party", fiveHour: mapAgyBucket(thirdParty5h), sevenDay: mapAgyBucket(thirdPartyWeekly), ...(thirdPartyLimited !== null ? thirdPartyLimited : {}) }]
            : [];
        return { fiveHour: mapAgyBucket(usage["gemini-5h"]), sevenDay: mapAgyBucket(usage["gemini-weekly"]), extraPools };
      },
    });
    const hasThirdPartyPool = base.extraPools.some((pool) => pool.poolKey === QUOTA_THIRD_PARTY_POOL_KEY);
    const extraPools: readonly QuotaExtraPool[] =
      thirdPartyLimited !== null && !hasThirdPartyPool
        ? [...base.extraPools, { poolKey: QUOTA_THIRD_PARTY_POOL_KEY, label: "Third-Party", fiveHour: base.fiveHour, sevenDay: base.sevenDay, ...thirdPartyLimited }]
        : base.extraPools;
    return { ...base, extraPools: [...extraPools], ...(geminiLimited !== null ? geminiLimited : {}), ...(item.quarantined === true ? { quarantined: true } : {}) };
  });
  return buildQuotaParseSuccess(accounts, parsed.data.runningInstances);
}

function mapCswapScopedPools(scoped: readonly z.infer<typeof CSWAP_SCOPED_WINDOW_SCHEMA>[] | undefined): QuotaExtraPool[] {
  if (scoped === undefined) return [];
  const pools: QuotaExtraPool[] = [];
  for (const item of scoped) {
    const label = sanitizePoolText(item.name);
    if (label === null) continue;
    pools.push({
      poolKey: label.toLowerCase(),
      label,
      fiveHour: { status: "not_reported" },
      sevenDay: { status: "measured", usedPct: item.pct, resetsAt: normalizeIsoTimestamp(item.resetsAt) },
    });
  }
  return pools;
}

function mapCswapAccount(
  item: z.infer<typeof CSWAP_ACCOUNT_SCHEMA>,
  activeAccountNumber: number | null | undefined,
  options: ParseQuotaOutputOptions,
): QuotaAccount {
  return mapParsedToolAccount({
    item,
    activeAccountNumber,
    options,
    mapWindows: () => {
      const usage = item.usage;
      if (usage === undefined || usage === null) return null;
      const hasSevenDay = usage.sevenDay !== undefined && usage.sevenDay !== null;
      const sevenDay: QuotaWindow = usage.sevenDay !== undefined && usage.sevenDay !== null
        ? { status: "measured", usedPct: usage.sevenDay.pct, resetsAt: normalizeIsoTimestamp(usage.sevenDay.resetsAt) }
        : { status: "not_reported" };
      const fiveHour: QuotaWindow = usage.fiveHour !== undefined && usage.fiveHour !== null
        ? { status: "measured", usedPct: usage.fiveHour.pct, resetsAt: normalizeIsoTimestamp(usage.fiveHour.resetsAt) }
        : usage.source !== "headers" && hasSevenDay
          ? { status: "unlimited" }
          : { status: "not_reported" };
      return { fiveHour, sevenDay, extraPools: mapCswapScopedPools(usage.scoped) };
    },
  });
}

function mapCswapPayload(raw: unknown, options: ParseQuotaOutputOptions): QuotaParseResult {
  const parsed = CSWAP_PAYLOAD_SCHEMA.safeParse(raw);
  if (!parsed.success) return schemaMismatchFailure(parsed.error.issues);
  const accounts = parsed.data.accounts.map((item) => mapCswapAccount(item, parsed.data.activeAccountNumber, options));
  return buildQuotaParseSuccess(accounts, parsed.data.runningInstances);
}

/**
 * Parses quota command JSON stdout in priority order (never by command name):
 * 1. Public standard format (`orcaQuotaSchemaVersion: 1`)
 * 2. `agy-swap` format (`schemaVersion: 1` with `backend` or `gemini-*`/`3p-*` buckets)
 * 3. `cswap` format (`schemaVersion: 1` without `backend` and with cswap account fields)
 */
export function parseQuotaCommandOutput(options: ParseQuotaOutputOptions): QuotaParseResult {
  let raw: unknown;
  try {
    raw = parseJson(options.stdout, z.unknown());
  } catch (err: unknown) {
    if (err instanceof Error) {
      return { ok: false, reason: "parse_error", errorCategory: "invalid_json", fieldPaths: [] };
    }
    throw err;
  }
  if (!isPlainObject(raw)) {
    return { ok: false, reason: "parse_error", errorCategory: "unsupported_format", fieldPaths: [] };
  }
  if (raw["orcaQuotaSchemaVersion"] === 1) {
    return mapStandardPayload(raw, options);
  }
  if (raw["schemaVersion"] === 1 && Array.isArray(raw["accounts"])) {
    const hasBackend = typeof raw["backend"] === "string";
    if (hasBackend || hasAgyUsageBuckets(raw["accounts"])) {
      return mapAgyPayload(raw, options);
    }
    if (raw["accounts"].length === 0 || hasCswapAccountShape(raw["accounts"])) {
      return mapCswapPayload(raw, options);
    }
  }
  return { ok: false, reason: "parse_error", errorCategory: "unsupported_format", fieldPaths: [] };
}
