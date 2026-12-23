import { z } from "zod";
import { CONTEXT_USAGE_UNKNOWN_REASONS, CONVERSATION_UNKNOWN_REASONS } from "../shared/unknown-reasons.ts";

export const REASONING_EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const CONTEXT_USAGE_LEVELS = ["normal", "warning", "critical"] as const;
export const ContextUsageLevelSchema = z.enum(CONTEXT_USAGE_LEVELS);
export type ContextUsageLevel = z.infer<typeof ContextUsageLevelSchema>;

export const CONTEXT_WARNING_THRESHOLD_PCT = 70;
export const CONTEXT_CRITICAL_THRESHOLD_PCT = 90;

const ONE_MILLION_CONTEXT_TOKENS = 1_000_000;
const TWO_HUNDRED_K_CONTEXT_TOKENS = 200_000;

export const ConversationContextUsageSchema = z.strictObject({
  usedTokens: z.number().int().nonnegative(),
  maxTokens: z.number().int().positive(),
  usedPct: z.number().min(0).max(100),
});
export type ConversationContextUsage = z.infer<
  typeof ConversationContextUsageSchema
>;

export const ConversationUnknownReasonSchema = z.enum(CONVERSATION_UNKNOWN_REASONS);
export type ConversationUnknownReason = z.infer<typeof ConversationUnknownReasonSchema>;

export const ContextUsageUnknownReasonSchema = z.enum(CONTEXT_USAGE_UNKNOWN_REASONS);
export type ContextUsageUnknownReason = z.infer<typeof ContextUsageUnknownReasonSchema>;

/** Why there is no context usage: never reported, no reply yet, or could not be found out. */
export const ContextUsageMissingSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("not_reported") }),
  z.strictObject({ status: z.literal("no_reply_yet") }),
  z.strictObject({ status: z.literal("unknown"), reason: ContextUsageUnknownReasonSchema }),
]);
export type ContextUsageMissing = z.infer<typeof ContextUsageMissingSchema>;

export const ConversationTelemetrySchema = z
  .strictObject({
    modelId: z.string().min(1).max(160).nullable(),
    modelShortName: z.string().min(1).max(80).nullable(),
    modelFullName: z.string().min(1).max(160).nullable(),
    effort: ReasoningEffortSchema.nullable(),
    contextUsage: ConversationContextUsageSchema.nullable(),
    contextUsageMissing: ContextUsageMissingSchema.optional(),
    modelUnknownReason: ConversationUnknownReasonSchema.optional(),
  })
  .superRefine((telemetry, ctx) => {
    if (telemetry.contextUsage !== null && telemetry.contextUsageMissing !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["contextUsageMissing"],
        message: "contextUsageMissing is only allowed when contextUsage is null",
      });
    }
    if (telemetry.modelId !== null && telemetry.modelUnknownReason !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["modelUnknownReason"],
        message: "modelUnknownReason is only allowed when modelId is null",
      });
    }
  });
export type ConversationTelemetry = z.infer<typeof ConversationTelemetrySchema>;

export interface ParsedModelMetadata {
  readonly modelId: string | null;
  readonly modelShortName: string | null;
  readonly modelFullName: string | null;
  readonly effort: ReasoningEffort | null;
  readonly maxContextTokens: number | null;
}

/**
 * Computes context window usage percentage strictly against the model's full
 * context window (never against any auto-compaction threshold).
 */
export function computeContextUsage(
  usedTokens: number,
  maxTokens: number,
): ConversationContextUsage | null {
  if (
    !Number.isFinite(usedTokens) ||
    !Number.isFinite(maxTokens) ||
    usedTokens < 0 ||
    maxTokens <= 0
  ) {
    return null;
  }
  const safeUsed = Math.round(usedTokens);
  const safeMax = Math.round(maxTokens);
  if (safeMax <= 0) {
    return null;
  }
  const usedPct = Math.min(100, Math.max(0, (safeUsed / safeMax) * 100));
  return { usedTokens: safeUsed, maxTokens: safeMax, usedPct };
}

/**
 * Classifies a full-window context usage percentage into normal (<70%),
 * warning (70%..89.9%), or critical (>=90%).
 */
export function classifyContextUsageLevel(usedPct: number): ContextUsageLevel {
  if (usedPct >= CONTEXT_CRITICAL_THRESHOLD_PCT) {
    return "critical";
  }
  if (usedPct >= CONTEXT_WARNING_THRESHOLD_PCT) {
    return "warning";
  }
  return "normal";
}

interface AgyModelEntry {
  readonly shortName: string;
  readonly fullName: string;
  readonly allowEffortSuffix: boolean;
}

const KNOWN_AGY_MODELS: Readonly<Record<string, AgyModelEntry>> = {
  "gemini-4-neon": {
    shortName: "Neon",
    fullName: "Gemini 4 Neon",
    allowEffortSuffix: true,
  },
  "gemini-helium": {
    shortName: "Helium",
    fullName: "Gemini Helium",
    allowEffortSuffix: true,
  },
  "gemini-4-carbon": {
    shortName: "Carbon",
    fullName: "Gemini 4 Carbon",
    allowEffortSuffix: true,
  },
  "gemini-4-hydrogen": {
    shortName: "Hydrogen",
    fullName: "Gemini 4 Hydrogen",
    allowEffortSuffix: true,
  },
  "gemini-pro-orchestrator-neon": {
    shortName: "Orchestrator (Neon)",
    fullName: "Orchestrator (Neon)",
    allowEffortSuffix: false,
  },
};

const CLAUDE_FAMILY_LABELS: Readonly<Record<string, string>> = {
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
  fable: "Fable",
  mythos: "Mythos",
};

const BRACKET_1M_SUFFIX_RE = /\[1m\]$/iu;
const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/u;
const CLAUDE_MODEL_RE =
  /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[-.](\d+))?(?:-\d{8})?$/u;

function parseEffortSuffix(normalized: string): {
  readonly base: string;
  readonly effort: ReasoningEffort | null;
} {
  const match = EFFORT_SUFFIX_RE.exec(normalized);
  if (match === null) {
    return { base: normalized, effort: null };
  }
  const parsed = ReasoningEffortSchema.safeParse(match[1]);
  if (!parsed.success) {
    return { base: normalized, effort: null };
  }
  return { base: normalized.slice(0, match.index), effort: parsed.data };
}

function resolveOpusOrSonnetWindow(major: number, minor: number): number | null {
  if ((major === 4 && minor >= 6) || major === 5) return ONE_MILLION_CONTEXT_TOKENS;
  return major === 4 && minor <= 5 ? TWO_HUNDRED_K_CONTEXT_TOKENS : null;
}

function resolveHaikuWindow(major: number, minor: number): number | null {
  if (major === 5 && minor === 5) return ONE_MILLION_CONTEXT_TOKENS;
  return major === 4 && minor === 5 ? TWO_HUNDRED_K_CONTEXT_TOKENS : null;
}

function resolveClaudeContextWindow(
  family: string,
  major: number,
  minor: number,
  has1mSuffix: boolean,
): number | null {
  if (has1mSuffix) return ONE_MILLION_CONTEXT_TOKENS;
  if (family === "opus" || family === "sonnet") return resolveOpusOrSonnetWindow(major, minor);
  if (family === "haiku") return resolveHaikuWindow(major, minor);
  if (family === "fable" || family === "mythos") {
    return major === 5 && minor <= 2 ? ONE_MILLION_CONTEXT_TOKENS : null;
  }
  return null;
}

function tryParseClaudeModel(
  cleanedId: string,
  withoutBracket: string,
  has1mSuffix: boolean,
  explicitEffort: ReasoningEffort | null,
): ParsedModelMetadata | null {
  const { base, effort: suffixEffort } = parseEffortSuffix(withoutBracket);
  const match = CLAUDE_MODEL_RE.exec(base);
  if (match === null) {
    return null;
  }
  const familyKey = match[1] ?? "";
  const familyLabel = CLAUDE_FAMILY_LABELS[familyKey];
  const majorStr = match[2];
  if (familyLabel === undefined || majorStr === undefined) {
    return null;
  }
  const minorStr = match[3];
  const major = Number.parseInt(majorStr, 10);
  const minor = minorStr !== undefined ? Number.parseInt(minorStr, 10) : 0;
  const version = minorStr !== undefined ? `${majorStr}.${minorStr}` : majorStr;
  return {
    modelId: cleanedId.slice(0, 160),
    modelShortName: `${familyLabel} ${version}`.slice(0, 80),
    modelFullName: `Claude ${familyLabel} ${version}`.slice(0, 160),
    effort: explicitEffort ?? suffixEffort,
    maxContextTokens: resolveClaudeContextWindow(
      familyKey,
      major,
      minor,
      has1mSuffix,
    ),
  };
}

function tryParseAgyModel(
  cleanedId: string,
  withoutBracket: string,
  explicitEffort: ReasoningEffort | null,
): ParsedModelMetadata | null {
  const direct = KNOWN_AGY_MODELS[withoutBracket];
  if (direct !== undefined) {
    return {
      modelId: cleanedId.slice(0, 160),
      modelShortName: direct.shortName,
      modelFullName: direct.fullName,
      effort: explicitEffort,
      maxContextTokens: null,
    };
  }
  const { base, effort: suffixEffort } = parseEffortSuffix(withoutBracket);
  const matched = KNOWN_AGY_MODELS[base];
  if (matched === undefined || !matched.allowEffortSuffix) {
    return null;
  }
  return {
    modelId: cleanedId.slice(0, 160),
    modelShortName: matched.shortName,
    modelFullName: matched.fullName,
    effort: explicitEffort ?? suffixEffort,
    maxContextTokens: null,
  };
}

/**
 * Normalizes a raw model identifier and optional explicit reasoning effort into
 * display names, effort level, and full context window size without guessing
 * unknown models or agy context limits.
 */
export function parseModelMetadata(
  rawModelId: string | null | undefined,
  explicitEffort?: ReasoningEffort | null,
): ParsedModelMetadata {
  const safeExplicit = explicitEffort ?? null;
  const cleaned = (rawModelId ?? "").trim();
  if (cleaned.length === 0) {
    return {
      modelId: null,
      modelShortName: null,
      modelFullName: null,
      effort: safeExplicit,
      maxContextTokens: null,
    };
  }
  const lower = cleaned.toLowerCase();
  const has1mSuffix = BRACKET_1M_SUFFIX_RE.test(lower);
  const withoutBracket = has1mSuffix
    ? lower.replace(BRACKET_1M_SUFFIX_RE, "")
    : lower;
  const claude = tryParseClaudeModel(
    cleaned,
    withoutBracket,
    has1mSuffix,
    safeExplicit,
  );
  if (claude !== null) {
    return claude;
  }
  const agy = tryParseAgyModel(cleaned, withoutBracket, safeExplicit);
  if (agy !== null) {
    return agy;
  }
  return {
    modelId: cleaned.slice(0, 160),
    modelShortName: cleaned.slice(0, 80),
    modelFullName: cleaned.slice(0, 160),
    effort: safeExplicit,
    maxContextTokens: null,
  };
}
