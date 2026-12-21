import { z } from "zod";
import type { QuotaAccount, QuotaWindow } from "./quota-schemas.ts";

export const QUOTA_USAGE_LEVELS = ["normal", "high", "exhausted"] as const;
export const QuotaUsageLevelSchema = z.enum(QUOTA_USAGE_LEVELS);
export type QuotaUsageLevel = z.infer<typeof QuotaUsageLevelSchema>;

export const QUOTA_HIGH_USAGE_THRESHOLD_PCT = 80;
export const QUOTA_EXHAUSTED_USAGE_THRESHOLD_PCT = 100;
export const QUOTA_THIRD_PARTY_POOL_KEY = "third_party";

const FIRST_PARTY_MODEL_TOKENS: ReadonlySet<string> = new Set([
  "gemini",
  "gemma",
  "learnlm",
  "palm",
  "imagen",
  "veo",
]);

const THIRD_PARTY_MODEL_TOKENS: ReadonlySet<string> = new Set([
  "claude",
  "anthropic",
  "opus",
  "sonnet",
  "haiku",
  "gpt",
  "chatgpt",
  "openai",
  "o1",
  "o3",
  "o4",
]);

const COMPACT_THIRD_PARTY_PREFIX_PATTERN = /^(?:claude|gpt|chatgpt)\d/u;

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

export function isExplicitThirdPartyModel(normalizedModel: string): boolean {
  const tokens = normalizedModel
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return false;
  }
  if (tokens.some((token) => FIRST_PARTY_MODEL_TOKENS.has(token))) {
    return false;
  }
  return tokens.some(
    (token) =>
      THIRD_PARTY_MODEL_TOKENS.has(token) ||
      COMPACT_THIRD_PARTY_PREFIX_PATTERN.test(token),
  );
}

/**
 * Selects the quota window pair governing `modelName` on `account`.
 * Matches an exact `poolKey` first; otherwise selects `poolKey === "third_party"`
 * only when `modelName` explicitly identifies a known third-party model family
 * (Claude/Anthropic/Opus/Sonnet/Haiku or GPT/ChatGPT/OpenAI/O1/O3/O4), falling
 * back to the account's primary `fiveHour` and `sevenDay` windows for all other
 * names (including Gemini variants, `"auto"`, or unknown models).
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
    if (isExplicitThirdPartyModel(normalized)) {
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
