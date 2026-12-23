import { z } from "zod";
import { AgentIdSchema, IsoTimestampSchema } from "../shared/identifiers.ts";
import { hasUnscrubbedHomePath } from "../shared/opaque-id-and-home-path.ts";
import { AGENT_QUOTA_UNAVAILABLE_REASONS, QUOTA_UNAVAILABLE_REASONS } from "../shared/unknown-reasons.ts";
import { AgentProviderSchema } from "../shared/vocabulary.ts";
import { containsEmailLikeText } from "./quota-email-scrub.ts";
import { QuotaRecommendedToolSchema } from "./quota-tool-schemas.ts";
import {
  SESSION_QUOTA_PID_INDEX_SCHEMA_VERSION,
  SESSION_SELF_REPORTED_QUOTA_SCHEMA_VERSION,
  isValidSessionQuotaId,
  validateSessionQuotaPidIndex,
  validateSessionQuotaRecord,
  type SessionQuotaPidIndexRecord,
  type SessionSelfReportedQuotaRecord,
  type SessionSelfReportedQuotaWindow,
} from "./session-quota-record.ts";

export const QUOTA_PROVIDERS = ["claude_code", "agy", "codex"] as const;
export const QuotaProviderSchema = z.enum(QUOTA_PROVIDERS);
export type QuotaProvider = z.infer<typeof QuotaProviderSchema>;

export const QuotaUnavailableReasonSchema = z.enum(QUOTA_UNAVAILABLE_REASONS);
export type QuotaUnavailableReason = z.infer<typeof QuotaUnavailableReasonSchema>;

/**
 * Explicit mapping from QuotaUnavailableReason to bilingual dictionary keys
 * (`errors.quota.<reason>`), allowing `check:i18n` to verify usage statically.
 */
export const QUOTA_UNAVAILABLE_REASON_I18N_KEYS = {
  not_configured: "errors.quota.not_configured",
  command_not_found: "errors.quota.command_not_found",
  not_logged_in: "errors.quota.not_logged_in",
  login_expired: "errors.quota.login_expired",
  rate_limited: "errors.quota.rate_limited",
  free_plan: "errors.quota.free_plan",
  timeout: "errors.quota.timeout",
  parse_error: "errors.quota.parse_error",
  command_failed: "errors.quota.command_failed",
  no_data: "errors.quota.no_data",
} as const satisfies Readonly<
  Record<QuotaUnavailableReason, `errors.quota.${string}`>
>;
export type QuotaUnavailableReasonI18nKey =
  (typeof QUOTA_UNAVAILABLE_REASON_I18N_KEYS)[QuotaUnavailableReason];

export const QUOTA_PLAN_LABELS = [
  "Pro",
  "Max",
  "Ultra",
  "Free",
  "Team",
  "Plus",
] as const;
export const QuotaPlanLabelSchema = z.enum(QUOTA_PLAN_LABELS);
export type QuotaPlanLabel = z.infer<typeof QuotaPlanLabelSchema>;

export const QUOTA_STATUSES = ["ok", "unavailable"] as const;
export const QuotaStatusSchema = z.enum(QUOTA_STATUSES);
export type QuotaStatus = z.infer<typeof QuotaStatusSchema>;

const POSITIVE_ACCOUNT_NUMBER_PATTERN = /^[1-9]\d*$/u;
const MAX_NON_EMAIL_SHORT_TEXT_LENGTH = 80;

export const QuotaAccountIdSchema = z.union([
  z.literal("default"),
  z
    .string()
    .min(1)
    .max(32)
    .regex(
      POSITIVE_ACCOUNT_NUMBER_PATTERN,
      'accountId must be "default" or a positive integer string such as "1"',
    ),
]);
export type QuotaAccountId = z.infer<typeof QuotaAccountIdSchema>;

const NonEmailShortTextSchema = z
  .string()
  .min(1)
  .max(MAX_NON_EMAIL_SHORT_TEXT_LENGTH)
  .refine(
    (text) =>
      text.length > MAX_NON_EMAIL_SHORT_TEXT_LENGTH ||
      !containsEmailLikeText(text),
    "Quota display fields must not contain email-like text",
  )
  .refine(
    (text) =>
      text.length > MAX_NON_EMAIL_SHORT_TEXT_LENGTH ||
      !hasUnscrubbedHomePath(text),
    "Quota display fields must not contain unscrubbed home directory paths",
  );

export const QuotaMeasuredWindowSchema = z.strictObject({
  status: z.literal("measured"),
  usedPct: z.number().min(0).max(100),
  resetsAt: IsoTimestampSchema.nullable(),
});
export type QuotaMeasuredWindow = z.infer<typeof QuotaMeasuredWindowSchema>;

export const QuotaUnlimitedWindowSchema = z.strictObject({
  status: z.literal("unlimited"),
});
export type QuotaUnlimitedWindow = z.infer<typeof QuotaUnlimitedWindowSchema>;

export const QuotaNotReportedWindowSchema = z.strictObject({
  status: z.literal("not_reported"),
});
export type QuotaNotReportedWindow = z.infer<typeof QuotaNotReportedWindowSchema>;

export const QuotaUnavailableWindowSchema = z.strictObject({
  status: z.literal("unavailable"),
  reason: QuotaUnavailableReasonSchema,
});
export type QuotaUnavailableWindow = z.infer<typeof QuotaUnavailableWindowSchema>;

export const QuotaWindowSchema = z.discriminatedUnion("status", [
  QuotaMeasuredWindowSchema,
  QuotaUnlimitedWindowSchema,
  QuotaNotReportedWindowSchema,
  QuotaUnavailableWindowSchema,
]);
export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;

export const QuotaExtraPoolSchema = z.strictObject({
  poolKey: NonEmailShortTextSchema,
  label: NonEmailShortTextSchema.nullable().optional(),
  fiveHour: QuotaWindowSchema,
  sevenDay: QuotaWindowSchema,
  rateLimited: z.boolean().optional(),
  rateLimitedUntil: IsoTimestampSchema.nullable().optional(),
});
export type QuotaExtraPool = z.infer<typeof QuotaExtraPoolSchema>;

export const QuotaAccountSchema = z.strictObject({
  accountId: QuotaAccountIdSchema,
  slotNumber: z.number().int().positive().nullable(),
  shortName: NonEmailShortTextSchema.nullable(),
  active: z.boolean(),
  disabled: z.boolean(),
  planLabel: QuotaPlanLabelSchema.nullable(),
  fiveHour: QuotaWindowSchema,
  sevenDay: QuotaWindowSchema,
  extraPools: z.array(QuotaExtraPoolSchema),
  status: QuotaStatusSchema,
  unavailableReason: QuotaUnavailableReasonSchema.nullable(),
  dataUpdatedAt: IsoTimestampSchema.nullable(),
  lastKnownAt: IsoTimestampSchema.nullable(),
  retryAt: IsoTimestampSchema.nullable(),
  rateLimited: z.boolean().optional(),
  rateLimitedUntil: IsoTimestampSchema.nullable().optional(),
  quarantined: z.boolean().optional(),
});
export type QuotaAccount = z.infer<typeof QuotaAccountSchema>;

export const QuotaProviderGroupSchema = z.strictObject({
  provider: QuotaProviderSchema,
  status: QuotaStatusSchema,
  unavailableReason: QuotaUnavailableReasonSchema.nullable(),
  stale: z.boolean().optional(),
  refreshErrorReason: QuotaUnavailableReasonSchema.nullable().optional(),
  dataUpdatedAt: IsoTimestampSchema.nullable(),
  lastKnownAt: IsoTimestampSchema.nullable().optional(),
  retryAt: IsoTimestampSchema.nullable().optional(),
  recommendedTool: QuotaRecommendedToolSchema.nullable().optional(),
  accounts: z.array(QuotaAccountSchema),
});
export type QuotaProviderGroup = z.infer<typeof QuotaProviderGroupSchema>;

export const ListQuotaInputSchema = z.strictObject({
  refresh: z.boolean().optional(),
});
export type ListQuotaInput = z.infer<typeof ListQuotaInputSchema>;

export const ListQuotaOutputSchema = z.strictObject({
  providers: z.array(QuotaProviderGroupSchema),
  fetchedAt: IsoTimestampSchema,
  cacheTtlSeconds: z.number().int().positive(),
  nextManualRefreshAt: IsoTimestampSchema.nullable(),
});
export type ListQuotaOutput = z.infer<typeof ListQuotaOutputSchema>;

/** `not_reported`: this kind of agent has no account quota at all. `unavailable`: it does, but the board could not find it out. */
export const AGENT_QUOTA_STATUSES = [
  "matched",
  "not_reported",
  "unavailable",
] as const;
export const AgentQuotaStatusSchema = z.enum(AGENT_QUOTA_STATUSES);
export type AgentQuotaStatus = z.infer<typeof AgentQuotaStatusSchema>;

export const AgentQuotaUnavailableReasonSchema = z.enum(AGENT_QUOTA_UNAVAILABLE_REASONS);
export type AgentQuotaUnavailableReason = z.infer<typeof AgentQuotaUnavailableReasonSchema>;

export const AGENT_QUOTA_SOURCES = [
  "account_pool",
  "session_self_reported",
] as const;
export const AgentQuotaSourceSchema = z.enum(AGENT_QUOTA_SOURCES);
export type AgentQuotaSource = z.infer<typeof AgentQuotaSourceSchema>;

export const GetAgentQuotaInputSchema = z.strictObject({
  agentId: AgentIdSchema,
  modelId: z.string().min(1).max(160).optional(),
  refresh: z.boolean().optional(),
});
export type GetAgentQuotaInput = z.infer<typeof GetAgentQuotaInputSchema>;

export const GetAgentQuotaOutputSchema = z.strictObject({
  agentId: AgentIdSchema,
  provider: AgentProviderSchema,
  status: AgentQuotaStatusSchema,
  unavailableReason: AgentQuotaUnavailableReasonSchema.nullable(),
  accountId: QuotaAccountIdSchema.nullable(),
  slotNumber: z.number().int().positive().nullable(),
  shortName: NonEmailShortTextSchema.nullable(),
  poolKey: NonEmailShortTextSchema.nullable(),
  fiveHour: QuotaWindowSchema.nullable(),
  sevenDay: QuotaWindowSchema.nullable(),
  hasHighUsage: z.boolean(),
  dataUpdatedAt: IsoTimestampSchema.nullable(),
  stale: z.boolean(),
  fetchedAt: IsoTimestampSchema,
  source: AgentQuotaSourceSchema.nullable().optional(),
  staleAt: IsoTimestampSchema.nullable().optional(),
}).refine(
  (output) => (output.status === "unavailable") === (output.unavailableReason !== null),
  { message: "unavailableReason is required when status is unavailable and forbidden otherwise", path: ["unavailableReason"] },
);
export type GetAgentQuotaOutput = z.infer<typeof GetAgentQuotaOutputSchema>;

export const SessionSelfReportedQuotaWindowSchema = z.discriminatedUnion(
  "status",
  [QuotaMeasuredWindowSchema, QuotaNotReportedWindowSchema],
) satisfies z.ZodType<SessionSelfReportedQuotaWindow>;

const SessionQuotaIdSchema = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (value) => isValidSessionQuotaId(value),
    "sessionId must be a safe session quota identifier without path separators or traversal",
  );

export const SessionSelfReportedQuotaRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(SESSION_SELF_REPORTED_QUOTA_SCHEMA_VERSION),
    sessionId: SessionQuotaIdSchema,
    receivedAt: IsoTimestampSchema,
    fiveHour: SessionSelfReportedQuotaWindowSchema,
    sevenDay: SessionSelfReportedQuotaWindowSchema,
  })
  .refine(
    (record) => validateSessionQuotaRecord(record) !== null,
    "Session quota record failed leaf integrity or leak validation",
  ) satisfies z.ZodType<SessionSelfReportedQuotaRecord>;

export const SessionQuotaPidIndexRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(SESSION_QUOTA_PID_INDEX_SCHEMA_VERSION),
    pid: z.number().int().positive(),
    sessionId: SessionQuotaIdSchema,
    updatedAt: IsoTimestampSchema,
    procStartTicks: z.number().int().nonnegative().nullable(),
  })
  .refine(
    (record) => validateSessionQuotaPidIndex(record) !== null,
    "Session quota PID index failed leaf validation",
  ) satisfies z.ZodType<SessionQuotaPidIndexRecord>;
