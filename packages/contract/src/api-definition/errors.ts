import type { ErrorMap } from "@orpc/contract";
import { z } from "zod";
import {
  AgentIdSchema,
  DeviceIdSchema,
  PAIRING_SHORT_CODE_ALPHABET,
} from "../shared/identifiers.ts";
import {
  ALERTS_AI_HINT_CODES, ALERTS_AI_HINT_I18N_KEYS, ALERTS_ERROR_CODES,
  ALERTS_ERROR_EXIT_CATEGORIES, ALERTS_ERROR_MESSAGE_I18N_KEYS,
} from "../alerts/alert-errors.ts";
import {
  SEGMENT3_AI_HINT_CODES, SEGMENT3_AI_HINT_I18N_KEYS, SEGMENT3_ERROR_CODES,
  SEGMENT3_ERROR_EXIT_CATEGORIES, SEGMENT3_ERROR_MESSAGE_I18N_KEYS,
} from "../conversation/conversation-errors.ts";
import {
  SEGMENT5_AI_HINT_CODES, SEGMENT5_AI_HINT_I18N_KEYS, SEGMENT5_ERROR_CODES,
  SEGMENT5_ERROR_EXIT_CATEGORIES, SEGMENT5_ERROR_MESSAGE_I18N_KEYS,
} from "../questions/question-errors.ts";
import { IdentityKindSchema } from "../shared/vocabulary.ts";

export const ERROR_CODES = [
  "UNAUTHORIZED", "FORBIDDEN", "CONTRACT_VERSION_MISMATCH", "INVALID_INPUT",
  "AGENT_NOT_FOUND", "INVALID_ONE_TIME_CODE", "BACKEND_UNAVAILABLE", "INTERNAL_ERROR",
] as const;

export const ErrorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const SEGMENT2_ERROR_CODES = [
  "DEVICE_NOT_FOUND",
  "RATE_LIMITED",
] as const;

export const SLASH_COMMANDS_ERROR_CODES = ["SLASH_COMMANDS_UNAVAILABLE"] as const;
export const AGENT_FILES_ERROR_CODES = ["AGENT_FILES_UNAVAILABLE"] as const;
export const ISSUES_ERROR_CODES = ["GITHUB_UNAVAILABLE", "ISSUE_NOT_FOUND"] as const;

export const ALL_ERROR_CODES = [
  ...ERROR_CODES,
  ...SEGMENT2_ERROR_CODES,
  ...SEGMENT3_ERROR_CODES,
  ...SEGMENT5_ERROR_CODES,
  ...ALERTS_ERROR_CODES,
  ...SLASH_COMMANDS_ERROR_CODES,
  ...AGENT_FILES_ERROR_CODES,
  ...ISSUES_ERROR_CODES,
] as const;

export const AllErrorCodeSchema = z.enum(ALL_ERROR_CODES);
export type AllErrorCode = z.infer<typeof AllErrorCodeSchema>;

export const AI_HINT_CODES = [
  "check_credentials", "request_owner_action", "restart_cli", "fix_input",
  "verify_agent_id", "refresh_one_time_code", "retry_with_backoff", "report_internal_error",
] as const;

export const AiHintCodeSchema = z.enum(AI_HINT_CODES);
export type AiHintCode = z.infer<typeof AiHintCodeSchema>;

export const SEGMENT2_AI_HINT_CODES = ["verify_device_id"] as const;

export const ALL_AI_HINT_CODES = [
  ...AI_HINT_CODES,
  ...SEGMENT2_AI_HINT_CODES,
  ...SEGMENT3_AI_HINT_CODES,
  ...SEGMENT5_AI_HINT_CODES,
  ...ALERTS_AI_HINT_CODES,
] as const;

export const AllAiHintCodeSchema = z.enum(ALL_AI_HINT_CODES);
export type AllAiHintCode = z.infer<typeof AllAiHintCodeSchema>;

/**
 * Explicit mapping from ErrorCode to #47 bilingual dictionary keys
 * (`errors.message.<lower_snake_case>`), allowing `check:i18n` to verify
 * usage and detect stale keys statically.
 */
export const ERROR_MESSAGE_I18N_KEYS = {
  UNAUTHORIZED: "errors.message.unauthorized",
  FORBIDDEN: "errors.message.forbidden",
  CONTRACT_VERSION_MISMATCH: "errors.message.contract_version_mismatch",
  INVALID_INPUT: "errors.message.invalid_input",
  AGENT_NOT_FOUND: "errors.message.agent_not_found",
  INVALID_ONE_TIME_CODE: "errors.message.invalid_one_time_code",
  BACKEND_UNAVAILABLE: "errors.message.backend_unavailable",
  INTERNAL_ERROR: "errors.message.internal_error",
} as const satisfies Readonly<Record<ErrorCode, `errors.message.${string}`>>;

export type ErrorMessageI18nKey =
  (typeof ERROR_MESSAGE_I18N_KEYS)[ErrorCode];

export const SEGMENT2_ERROR_MESSAGE_I18N_KEYS = {
  DEVICE_NOT_FOUND: "errors.message.device_not_found",
  RATE_LIMITED: "errors.message.rate_limited",
} as const satisfies Readonly<
  Record<(typeof SEGMENT2_ERROR_CODES)[number], `errors.message.${string}`>
>;

export const SLASH_COMMANDS_ERROR_MESSAGE_I18N_KEYS = {
  SLASH_COMMANDS_UNAVAILABLE: "errors.message.slash_commands_unavailable",
} as const satisfies Readonly<Record<(typeof SLASH_COMMANDS_ERROR_CODES)[number], `errors.message.${string}`>>;

export const AGENT_FILES_ERROR_MESSAGE_I18N_KEYS = {
  AGENT_FILES_UNAVAILABLE: "errors.message.agent_files_unavailable",
} as const satisfies Readonly<Record<(typeof AGENT_FILES_ERROR_CODES)[number], `errors.message.${string}`>>;

export const ISSUES_ERROR_MESSAGE_I18N_KEYS = {
  GITHUB_UNAVAILABLE: "errors.message.github_unavailable",
  ISSUE_NOT_FOUND: "errors.message.issue_not_found",
} as const satisfies Readonly<Record<(typeof ISSUES_ERROR_CODES)[number], `errors.message.${string}`>>;

export const ALL_ERROR_MESSAGE_I18N_KEYS = {
  ...ERROR_MESSAGE_I18N_KEYS,
  ...SEGMENT2_ERROR_MESSAGE_I18N_KEYS,
  ...SEGMENT3_ERROR_MESSAGE_I18N_KEYS,
  ...SEGMENT5_ERROR_MESSAGE_I18N_KEYS,
  ...ALERTS_ERROR_MESSAGE_I18N_KEYS,
  ...SLASH_COMMANDS_ERROR_MESSAGE_I18N_KEYS,
  ...AGENT_FILES_ERROR_MESSAGE_I18N_KEYS,
  ...ISSUES_ERROR_MESSAGE_I18N_KEYS,
} as const satisfies Readonly<Record<AllErrorCode, `errors.message.${string}`>>;

export type AllErrorMessageI18nKey =
  (typeof ALL_ERROR_MESSAGE_I18N_KEYS)[AllErrorCode];

/**
 * Explicit mapping from AiHintCode to #47 bilingual dictionary keys
 * (`errors.hint.<hint_code>`).
 */
export const AI_HINT_I18N_KEYS = {
  check_credentials: "errors.hint.check_credentials",
  request_owner_action: "errors.hint.request_owner_action",
  restart_cli: "errors.hint.restart_cli",
  fix_input: "errors.hint.fix_input",
  verify_agent_id: "errors.hint.verify_agent_id",
  refresh_one_time_code: "errors.hint.refresh_one_time_code",
  retry_with_backoff: "errors.hint.retry_with_backoff",
  report_internal_error: "errors.hint.report_internal_error",
} as const satisfies Readonly<Record<AiHintCode, `errors.hint.${string}`>>;

export type AiHintI18nKey = (typeof AI_HINT_I18N_KEYS)[AiHintCode];

export const SEGMENT2_AI_HINT_I18N_KEYS = {
  verify_device_id: "errors.hint.verify_device_id",
} as const satisfies Readonly<
  Record<(typeof SEGMENT2_AI_HINT_CODES)[number], `errors.hint.${string}`>
>;

export const ALL_AI_HINT_I18N_KEYS = {
  ...AI_HINT_I18N_KEYS,
  ...SEGMENT2_AI_HINT_I18N_KEYS,
  ...SEGMENT3_AI_HINT_I18N_KEYS,
  ...SEGMENT5_AI_HINT_I18N_KEYS,
  ...ALERTS_AI_HINT_I18N_KEYS,
} as const satisfies Readonly<Record<AllAiHintCode, `errors.hint.${string}`>>;

export type AllAiHintI18nKey = (typeof ALL_AI_HINT_I18N_KEYS)[AllAiHintCode];

export const ERROR_EXIT_CATEGORY_VALUES = [
  "error",
  "usage",
  "auth",
  "version_mismatch",
  "backend_unavailable",
  "backend_error",
] as const;

export type ErrorExitCategory = (typeof ERROR_EXIT_CATEGORY_VALUES)[number];

/**
 * Coarse-grained CLI exit-code category mapping (ADR 0010) owned by the
 * contract so adding error codes in future segments does not break CLI builds.
 */
export const SLASH_COMMANDS_ERROR_EXIT_CATEGORIES = { SLASH_COMMANDS_UNAVAILABLE: "backend_unavailable" } as const;
export const AGENT_FILES_ERROR_EXIT_CATEGORIES = { AGENT_FILES_UNAVAILABLE: "backend_unavailable" } as const;
export const ISSUES_ERROR_EXIT_CATEGORIES = { GITHUB_UNAVAILABLE: "backend_unavailable", ISSUE_NOT_FOUND: "error" } as const;

export const ERROR_EXIT_CATEGORIES = {
  UNAUTHORIZED: "auth",
  FORBIDDEN: "auth",
  INVALID_ONE_TIME_CODE: "auth",
  CONTRACT_VERSION_MISMATCH: "version_mismatch",
  INVALID_INPUT: "usage",
  AGENT_NOT_FOUND: "error",
  DEVICE_NOT_FOUND: "error",
  RATE_LIMITED: "error",
  BACKEND_UNAVAILABLE: "backend_unavailable",
  INTERNAL_ERROR: "backend_error",
  ...SEGMENT3_ERROR_EXIT_CATEGORIES,
  ...SEGMENT5_ERROR_EXIT_CATEGORIES,
  ...ALERTS_ERROR_EXIT_CATEGORIES,
  ...SLASH_COMMANDS_ERROR_EXIT_CATEGORIES,
  ...AGENT_FILES_ERROR_EXIT_CATEGORIES,
  ...ISSUES_ERROR_EXIT_CATEGORIES,
} as const satisfies Readonly<Record<AllErrorCode, ErrorExitCategory>>;

export const ErrorParamValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
]);
export type ErrorParamValue = z.infer<typeof ErrorParamValueSchema>;

export const ErrorParamsSchema = z.record(z.string(), ErrorParamValueSchema);
export type ErrorParams = z.infer<typeof ErrorParamsSchema>;

/**
 * Unified 4-field error payload for CLI output and cross-layer error handling:
 * machine error code, i18n interpolation params, retryability, and AI hint code.
 */
export const ApiErrorSchema = z.strictObject({
  code: ErrorCodeSchema,
  params: ErrorParamsSchema,
  retryable: z.boolean(),
  aiHint: AiHintCodeSchema,
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const AllApiErrorSchema = z.strictObject({
  code: AllErrorCodeSchema,
  params: ErrorParamsSchema,
  retryable: z.boolean(),
  aiHint: AllAiHintCodeSchema,
});
export type AllApiError = z.infer<typeof AllApiErrorSchema>;

export const EmptyErrorParamsSchema = z.strictObject({});

export const UnauthorizedErrorDataSchema = z.strictObject({ params: EmptyErrorParamsSchema, retryable: z.literal(false), aiHint: z.literal("check_credentials") });
export const ForbiddenErrorDataSchema = z.strictObject({ params: z.strictObject({ identity: IdentityKindSchema, procedure: z.string().min(1) }), retryable: z.literal(false), aiHint: z.literal("request_owner_action") });
export const ContractVersionMismatchErrorDataSchema = z.strictObject({ params: z.strictObject({ clientVersion: z.string().min(1), serverVersion: z.string().min(1) }), retryable: z.literal(false), aiHint: z.literal("restart_cli") });
export const InvalidInputErrorDataSchema = z.strictObject({ params: z.strictObject({ field: z.string().min(1).optional() }), retryable: z.literal(false), aiHint: z.literal("fix_input") });
export const AgentNotFoundErrorDataSchema = z.strictObject({ params: z.strictObject({ agentId: AgentIdSchema }), retryable: z.literal(false), aiHint: z.literal("verify_agent_id") });
export const InvalidOneTimeCodeErrorDataSchema = z.strictObject({ params: EmptyErrorParamsSchema, retryable: z.literal(false), aiHint: z.literal("refresh_one_time_code") });
export const BackendUnavailableErrorDataSchema = z.strictObject({
  params: z.strictObject({ retryAfterMs: z.number().int().min(1).optional() }),
  retryable: z.literal(true),
  aiHint: z.literal("retry_with_backoff"),
  explained: z.boolean().optional(),
});
export const RECENT_ERROR_ID_ALPHABET = PAIRING_SHORT_CODE_ALPHABET;
export const RECENT_ERROR_ID_LENGTH = 6;
export const RECENT_ERROR_ID_PATTERN = /^E-[0-9A-HJKMNP-TV-Z]{6}$/u;
export const RECENT_ERROR_STEP_MAX_LENGTH = 120;
export const RECENT_ERROR_SUMMARY_MAX_LENGTH = 200;

export const RecentErrorIdSchema = z
  .string()
  .regex(
    RECENT_ERROR_ID_PATTERN,
    "errorId must match E- followed by 6 Crockford Base32 characters",
  );
export type RecentErrorId = z.infer<typeof RecentErrorIdSchema>;

export const InternalErrorParamsSchema = z.strictObject({
  errorId: RecentErrorIdSchema.optional(),
  step: z.string().min(1).max(RECENT_ERROR_STEP_MAX_LENGTH).optional(),
  summary: z.string().min(1).max(RECENT_ERROR_SUMMARY_MAX_LENGTH).optional(),
});
export type InternalErrorParams = z.infer<typeof InternalErrorParamsSchema>;
export const InternalErrorDataSchema = z.strictObject({ params: InternalErrorParamsSchema, retryable: z.literal(false), aiHint: z.literal("report_internal_error") });

export const COMMON_ERRORS = {
  UNAUTHORIZED: {
    status: 401,
    message: "UNAUTHORIZED",
    data: UnauthorizedErrorDataSchema,
  },
  FORBIDDEN: {
    status: 403,
    message: "FORBIDDEN",
    data: ForbiddenErrorDataSchema,
  },
  CONTRACT_VERSION_MISMATCH: {
    status: 426,
    message: "CONTRACT_VERSION_MISMATCH",
    data: ContractVersionMismatchErrorDataSchema,
  },
  INVALID_INPUT: {
    status: 400,
    message: "INVALID_INPUT",
    data: InvalidInputErrorDataSchema,
  },
  BACKEND_UNAVAILABLE: {
    status: 503,
    message: "BACKEND_UNAVAILABLE",
    data: BackendUnavailableErrorDataSchema,
  },
  INTERNAL_ERROR: {
    status: 500,
    message: "INTERNAL_ERROR",
    data: InternalErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const AGENT_NOT_FOUND_ERROR = {
  AGENT_NOT_FOUND: {
    status: 404,
    message: "AGENT_NOT_FOUND",
    data: AgentNotFoundErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const INVALID_ONE_TIME_CODE_ERROR = {
  INVALID_ONE_TIME_CODE: {
    status: 401,
    message: "INVALID_ONE_TIME_CODE",
    data: InvalidOneTimeCodeErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const DeviceNotFoundErrorDataSchema = z.strictObject({
  params: z.strictObject({
    deviceId: DeviceIdSchema,
  }),
  retryable: z.literal(false),
  aiHint: z.literal("verify_device_id"),
});

export const DEVICE_NOT_FOUND_ERROR = {
  DEVICE_NOT_FOUND: {
    status: 404,
    message: "DEVICE_NOT_FOUND",
    data: DeviceNotFoundErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const RateLimitedErrorDataSchema = z.strictObject({
  params: z.strictObject({
    retryAfterMs: z.number().int().min(1),
  }),
  retryable: z.literal(true),
  aiHint: z.literal("retry_with_backoff"),
});

export const RATE_LIMITED_ERROR = {
  RATE_LIMITED: {
    status: 429,
    message: "RATE_LIMITED",
    data: RateLimitedErrorDataSchema,
  },
} as const satisfies ErrorMap;

/**
 * Contract semantics for HTTP 401 `UNAUTHORIZED` (ADR 0014):
 * - Returned whenever a bearer credential is missing, invalid, or belongs to
 *   a revoked device (the server terminates active SSE streams for a revoked
 *   device immediately and rejects all subsequent calls with 401).
 * - Board clients MUST clear local stored credentials and all in-memory data
 *   on 401 `UNAUTHORIZED`, then return to the pairing screen.
 * - Exchange endpoints return 401 `INVALID_ONE_TIME_CODE` for a bad/expired
 *   code; clients distinguish `UNAUTHORIZED` from `INVALID_ONE_TIME_CODE`.
 */
export const UNAUTHORIZED_CONTRACT_POLICY = {
  httpStatus: 401,
  errorCode: "UNAUTHORIZED",
  reasons: ["invalid_or_missing_credential", "device_revoked"],
  boardClientAction: "clear_credential_and_memory_then_open_pairing",
  serverRevocationAction: "close_device_sse_connections_immediately",
} as const;
