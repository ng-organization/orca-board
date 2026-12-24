import { z } from "zod";

const QUESTION_ID_PATTERN = /^q:[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/u;
const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{3,95}$/u;
const LAUNCH_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/u;

export const QuestionIdSchema = z
  .string()
  .min(10)
  .max(66)
  .regex(
    QUESTION_ID_PATTERN,
    "questionId must be an opaque q:<id> identifier (8..64 URL-safe characters after q:)",
  );
export type QuestionId = z.infer<typeof QuestionIdSchema>;

export const ClientRequestIdSchema = z
  .string()
  .min(4)
  .max(96)
  .regex(
    CLIENT_REQUEST_ID_PATTERN,
    "clientRequestId must be 4..96 URL-safe characters without whitespace",
  );
export type ClientRequestId = z.infer<typeof ClientRequestIdSchema>;

export const LaunchTerminalNameSchema = z
  .string()
  .min(1)
  .max(32)
  .regex(
    LAUNCH_NAME_PATTERN,
    "terminal name must be 1..32 lowercase alphanumeric, hyphen, or underscore characters",
  );
export type LaunchTerminalName = z.infer<typeof LaunchTerminalNameSchema>;

export const QUESTION_SOURCES = ["hook", "cli", "observed"] as const;
export const QuestionSourceSchema = z.enum(QUESTION_SOURCES);
export type QuestionSource = z.infer<typeof QuestionSourceSchema>;

export const QUESTION_KINDS = ["approval", "ask_user", "login"] as const;
export const QuestionKindSchema = z.enum(QUESTION_KINDS);
export type QuestionKind = z.infer<typeof QuestionKindSchema>;

export const REGISTERABLE_QUESTION_KINDS = ["approval", "ask_user"] as const;
export const RegisterableQuestionKindSchema = z.enum(
  REGISTERABLE_QUESTION_KINDS,
);
export type RegisterableQuestionKind = z.infer<
  typeof RegisterableQuestionKindSchema
>;

export const QUESTION_STATUSES = ["pending", "answered", "cancelled"] as const;
export const QuestionStatusSchema = z.enum(QUESTION_STATUSES);
export type QuestionStatus = z.infer<typeof QuestionStatusSchema>;

export const QUESTION_CANCEL_REASONS = [
  "terminal_answered",
  "hook_terminated",
  "agent_left_waiting",
  "agent_removed",
  "hook_disconnected",
  "caller_cancelled",
] as const;
export const QuestionCancelReasonSchema = z.enum(QUESTION_CANCEL_REASONS);
export type QuestionCancelReason = z.infer<typeof QuestionCancelReasonSchema>;

export const LAUNCHABLE_PROVIDERS = ["claude_code", "agy"] as const;
export const LaunchableProviderSchema = z.enum(LAUNCHABLE_PROVIDERS);
export type LaunchableProvider = z.infer<typeof LaunchableProviderSchema>;

export const PERMISSION_SUGGESTION_DESTINATIONS = [
  "session",
  "localSettings",
  "projectSettings",
  "userSettings",
  "cliArg",
] as const;
export const PermissionSuggestionDestinationSchema = z.enum(
  PERMISSION_SUGGESTION_DESTINATIONS,
);
export type PermissionSuggestionDestination = z.infer<
  typeof PermissionSuggestionDestinationSchema
>;

export const PERMISSION_RULE_BEHAVIORS = ["allow", "deny", "ask"] as const;
export const PermissionRuleBehaviorSchema = z.enum(PERMISSION_RULE_BEHAVIORS);
export type PermissionRuleBehavior = z.infer<
  typeof PermissionRuleBehaviorSchema
>;

export const DEFAULT_QUESTION_WAIT_SECONDS = 25;
export const MAX_QUESTION_WAIT_SECONDS = 30;
export const MAX_ASK_USER_ITEMS = 10;
export const MAX_ASK_USER_OPTIONS = 20;
export const MAX_PERMISSION_SUGGESTIONS = 20;
export const MAX_LAUNCH_ARGS = 128;
export const MAX_OBSERVED_SCREEN_CHARS = 16_000;

export const APPROVAL_BOX_REFUSAL_REASONS = [
  "status",
  "unreadable",
  "mismatch",
  "subagent",
  "pending",
  "home-path",
  "too-long",
] as const;
export type ApprovalBoxRefusalReason =
  (typeof APPROVAL_BOX_REFUSAL_REASONS)[number];

export const OBSERVED_APPROVAL_READONLY_REASONS = [
  ...APPROVAL_BOX_REFUSAL_REASONS,
  "screen-unavailable",
  "unreachable",
  "record-unavailable",
] as const;
export type ObservedApprovalReadOnlyReason =
  (typeof OBSERVED_APPROVAL_READONLY_REASONS)[number];

const OBSERVED_APPROVAL_READONLY_REASON_SET: ReadonlySet<string> = new Set(
  OBSERVED_APPROVAL_READONLY_REASONS,
);

export function isObservedApprovalReadOnlyReason(
  value: string | null | undefined,
): value is ObservedApprovalReadOnlyReason {
  return (
    value !== null &&
    value !== undefined &&
    OBSERVED_APPROVAL_READONLY_REASON_SET.has(value)
  );
}
