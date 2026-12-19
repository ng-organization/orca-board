import { z } from "zod";
import type { QuotaAccount, QuotaWindow } from "./quota-schemas.ts";

export const QUOTA_USAGE_LEVELS = ["normal", "high", "exhausted"] as const;
export const QuotaUsageLevelSchema = z.enum(QUOTA_USAGE_LEVELS);
export type QuotaUsageLevel = z.infer<typeof QuotaUsageLevelSchema>;

export const QUOTA_HIGH_USAGE_THRESHOLD_PCT = 80;
export const QUOTA_EXHAUSTED_USAGE_THRESHOLD_PCT = 100;
export const QUOTA_THIRD_PARTY_POOL_KEY = "third_party";

const GOOGLE_FIRST_PARTY_MODEL_PATTERN =
  /^(?:google\/)?(?:gemini|gemma|learnlm)(?:[-_./]|$)/iu;

export interface SelectedQuotaWindows {
  readonly poolKey: string | null;
  readonly fiveHour: QuotaWindow;
  readonly sevenDay: QuotaWindow;
}

/**
 * Classifies a single quota window into normal (<80% or non-measured),
 * high (80..99.9%), or exhausted (>=100%).
 */
export function classifyQuotaUsageLevel(window: QuotaWindow): QuotaUsageLevel {
  if (window.status !== "measured") {
    return "normal";
  }
  if (window.usedPct >= QUOTA_EXHAUSTED_USAGE_THRESHOLD_PCT) {
    return "exhausted";
  }
  if (window.usedPct >= QUOTA_HIGH_USAGE_THRESHOLD_PCT) {
    return "high";
  }
  return "normal";
}

function isThirdPartyModelForAgy(normalizedModel: string): boolean {
  return (
    normalizedModel.length > 0 &&
    !GOOGLE_FIRST_PARTY_MODEL_PATTERN.test(normalizedModel)
  );
}

/**
 * Selects the quota window pair governing `modelName` on `account`.
 * Matches an exact poolKey first, then `poolKey === "third_party"` for
 * non-Gemini third-party models (e.g. Claude or GPT in agy), falling back to
 * the account's primary `fiveHour` and `sevenDay` windows.
 */
export function selectAccountQuotaWindowsForModel(
  account: Pick<QuotaAccount, "fiveHour" | "sevenDay" | "extraPools">,
  modelName: string | null | undefined,
): SelectedQuotaWindows {
  const normalized = (modelName ?? "").trim().toLowerCase();
  if (normalized.length > 0 && account.extraPools.length > 0) {
    const directMatch = account.extraPools.find(
      (pool) => pool.poolKey.trim().toLowerCase() === normalized,
    );
    if (directMatch !== undefined) {
      return {
        poolKey: directMatch.poolKey,
        fiveHour: directMatch.fiveHour,
        sevenDay: directMatch.sevenDay,
      };
    }
    if (isThirdPartyModelForAgy(normalized)) {
      const thirdPartyPool = account.extraPools.find(
        (pool) => pool.poolKey === QUOTA_THIRD_PARTY_POOL_KEY,
      );
      if (thirdPartyPool !== undefined) {
        return {
          poolKey: thirdPartyPool.poolKey,
          fiveHour: thirdPartyPool.fiveHour,
          sevenDay: thirdPartyPool.sevenDay,
        };
      }
    }
  }
  return {
    poolKey: null,
    fiveHour: account.fiveHour,
    sevenDay: account.sevenDay,
  };
}
