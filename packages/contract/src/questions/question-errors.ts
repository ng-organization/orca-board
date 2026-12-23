import type { ErrorMap } from "@orpc/contract";
import { z } from "zod";
import { QuestionIdSchema } from "./question-identifiers.ts";

export const SEGMENT5_ERROR_CODES = [
  "QUESTION_NOT_FOUND",
  "QUESTION_ALREADY_RESOLVED",
  "QUESTION_CHANGED",
  "QUESTION_NOT_ANSWERABLE_ON_BOARD",
  "BOARD_DEVICE_CREDENTIAL_REQUIRED",
  "INVALID_QUESTION_ANSWER",
  "OBSERVED_SCREEN_MISMATCH",
  "OBSERVED_FREE_TEXT_NOT_ALLOWED",
  "LAUNCH_PROVIDER_UNSUPPORTED",
  "MACHINE_NOT_FOUND",
  "AGENT_LAUNCH_FAILED",
] as const;
export type Segment5ErrorCode = (typeof SEGMENT5_ERROR_CODES)[number];

export const SEGMENT5_AI_HINT_CODES = [
  "reregister_question",
  "refresh_questions",
  "answer_in_terminal",
  "use_paired_board_device",
  "verify_machine_target",
] as const;
export type Segment5AiHintCode = (typeof SEGMENT5_AI_HINT_CODES)[number];

export const SEGMENT5_ERROR_MESSAGE_I18N_KEYS = {
  QUESTION_NOT_FOUND: "errors.message.question_not_found",
  QUESTION_ALREADY_RESOLVED: "errors.message.question_already_resolved",
  QUESTION_CHANGED: "errors.message.question_changed",
  QUESTION_NOT_ANSWERABLE_ON_BOARD:
    "errors.message.question_not_answerable_on_board",
  BOARD_DEVICE_CREDENTIAL_REQUIRED:
    "errors.message.board_device_credential_required",
  INVALID_QUESTION_ANSWER: "errors.message.invalid_question_answer",
  OBSERVED_SCREEN_MISMATCH: "errors.message.observed_screen_mismatch",
  OBSERVED_FREE_TEXT_NOT_ALLOWED:
    "errors.message.observed_free_text_not_allowed",
  LAUNCH_PROVIDER_UNSUPPORTED: "errors.message.launch_provider_unsupported",
  MACHINE_NOT_FOUND: "errors.message.machine_not_found",
  AGENT_LAUNCH_FAILED: "errors.message.agent_launch_failed",
} as const satisfies Readonly<
  Record<Segment5ErrorCode, `errors.message.${string}`>
>;

export const SEGMENT5_AI_HINT_I18N_KEYS = {
  reregister_question: "errors.hint.reregister_question",
  refresh_questions: "errors.hint.refresh_questions",
  answer_in_terminal: "errors.hint.answer_in_terminal",
  use_paired_board_device: "errors.hint.use_paired_board_device",
  verify_machine_target: "errors.hint.verify_machine_target",
} as const satisfies Readonly<
  Record<Segment5AiHintCode, `errors.hint.${string}`>
>;

export const SEGMENT5_ERROR_EXIT_CATEGORIES = {
  QUESTION_NOT_FOUND: "error",
  QUESTION_ALREADY_RESOLVED: "error",
  QUESTION_CHANGED: "error",
  QUESTION_NOT_ANSWERABLE_ON_BOARD: "error",
  BOARD_DEVICE_CREDENTIAL_REQUIRED: "auth",
  INVALID_QUESTION_ANSWER: "usage",
  OBSERVED_SCREEN_MISMATCH: "error",
  OBSERVED_FREE_TEXT_NOT_ALLOWED: "usage",
  LAUNCH_PROVIDER_UNSUPPORTED: "usage",
  MACHINE_NOT_FOUND: "error",
  AGENT_LAUNCH_FAILED: "backend_error",
} as const;

export const QuestionNotFoundErrorDataSchema = z.strictObject({
  params: z.strictObject({ questionId: QuestionIdSchema }),
  retryable: z.literal(false),
  aiHint: z.literal("reregister_question"),
});

export const QUESTION_NOT_FOUND_ERROR = {
  QUESTION_NOT_FOUND: {
    status: 404,
    message: "QUESTION_NOT_FOUND",
    data: QuestionNotFoundErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const QuestionAlreadyResolvedErrorDataSchema = z.strictObject({
  params: z.strictObject({
    questionId: QuestionIdSchema,
    status: z.enum(["answered", "cancelled"]),
  }),
  retryable: z.literal(false),
  aiHint: z.literal("refresh_questions"),
});

export const QUESTION_ALREADY_RESOLVED_ERROR = {
  QUESTION_ALREADY_RESOLVED: {
    status: 409,
    message: "QUESTION_ALREADY_RESOLVED",
    data: QuestionAlreadyResolvedErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const QuestionChangedErrorDataSchema = z.strictObject({
  params: z.strictObject({ questionId: QuestionIdSchema }),
  retryable: z.literal(false),
  aiHint: z.literal("refresh_questions"),
});

/** The AI waits on another question than the one the answer was given to; no key was pressed. */
export const QUESTION_CHANGED_ERROR = {
  QUESTION_CHANGED: {
    status: 409,
    message: "QUESTION_CHANGED",
    data: QuestionChangedErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const QuestionNotAnswerableOnBoardErrorDataSchema = z.strictObject({
  params: z.strictObject({
    questionId: QuestionIdSchema,
    reason: z.enum(["observed_terminal_only", "login_on_machine"]),
  }),
  retryable: z.literal(false),
  aiHint: z.literal("answer_in_terminal"),
});

export const QUESTION_NOT_ANSWERABLE_ON_BOARD_ERROR = {
  QUESTION_NOT_ANSWERABLE_ON_BOARD: {
    status: 409,
    message: "QUESTION_NOT_ANSWERABLE_ON_BOARD",
    data: QuestionNotAnswerableOnBoardErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const BoardDeviceCredentialRequiredErrorDataSchema = z.strictObject({
  params: z.strictObject({
    procedure: z.string().min(1),
  }),
  retryable: z.literal(false),
  aiHint: z.literal("use_paired_board_device"),
});

export const BOARD_DEVICE_CREDENTIAL_REQUIRED_ERROR = {
  BOARD_DEVICE_CREDENTIAL_REQUIRED: {
    status: 403,
    message: "BOARD_DEVICE_CREDENTIAL_REQUIRED",
    data: BoardDeviceCredentialRequiredErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const InvalidQuestionAnswerErrorDataSchema = z.strictObject({
  params: z.strictObject({
    questionId: QuestionIdSchema,
    reason: z.string().min(1).max(200),
  }),
  retryable: z.literal(false),
  aiHint: z.literal("fix_input"),
});

export const INVALID_QUESTION_ANSWER_ERROR = {
  INVALID_QUESTION_ANSWER: {
    status: 400,
    message: "INVALID_QUESTION_ANSWER",
    data: InvalidQuestionAnswerErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const OBSERVED_SCREEN_MISMATCH_REASONS = [
  "prompt_not_on_screen",
  "question_mismatch",
  "command_mismatch",
  "option_missing",
  "option_order_mismatch",
  "approval_options_mismatch",
  "cursor_not_found",
  "screen_read_failed",
  "post_key_send_failed",
  "post_key_screen_read_failed",
  "screen_unchanged_after_keys",
] as const;
export type ObservedScreenMismatchReason =
  (typeof OBSERVED_SCREEN_MISMATCH_REASONS)[number];

export const ObservedScreenMismatchErrorDataSchema = z.strictObject({
  params: z.strictObject({
    questionId: QuestionIdSchema,
    reason: z.enum(OBSERVED_SCREEN_MISMATCH_REASONS),
  }),
  retryable: z.literal(false),
  aiHint: z.literal("answer_in_terminal"),
});

export const OBSERVED_SCREEN_MISMATCH_ERROR = {
  OBSERVED_SCREEN_MISMATCH: {
    status: 409,
    message: "OBSERVED_SCREEN_MISMATCH",
    data: ObservedScreenMismatchErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const OBSERVED_FREE_TEXT_REASONS = [
  "free_text_not_allowed",
  "approval_message_not_allowed",
  "non_option_answer",
] as const;
export type ObservedFreeTextReason =
  (typeof OBSERVED_FREE_TEXT_REASONS)[number];

export const ObservedFreeTextNotAllowedErrorDataSchema = z.strictObject({
  params: z.strictObject({
    questionId: QuestionIdSchema,
    reason: z.enum(OBSERVED_FREE_TEXT_REASONS),
  }),
  retryable: z.literal(false),
  aiHint: z.literal("fix_input"),
});

export const OBSERVED_FREE_TEXT_NOT_ALLOWED_ERROR = {
  OBSERVED_FREE_TEXT_NOT_ALLOWED: {
    status: 400,
    message: "OBSERVED_FREE_TEXT_NOT_ALLOWED",
    data: ObservedFreeTextNotAllowedErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const LaunchProviderUnsupportedErrorDataSchema = z.strictObject({
  params: z.strictObject({
    provider: z.string().min(1).max(64),
  }),
  retryable: z.literal(false),
  aiHint: z.literal("fix_input"),
});

export const LAUNCH_PROVIDER_UNSUPPORTED_ERROR = {
  LAUNCH_PROVIDER_UNSUPPORTED: {
    status: 400,
    message: "LAUNCH_PROVIDER_UNSUPPORTED",
    data: LaunchProviderUnsupportedErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const MachineNotFoundErrorDataSchema = z.strictObject({
  params: z.strictObject({
    machine: z.string().min(1).max(120),
  }),
  retryable: z.literal(false),
  aiHint: z.literal("verify_machine_target"),
});

export const MACHINE_NOT_FOUND_ERROR = {
  MACHINE_NOT_FOUND: {
    status: 404,
    message: "MACHINE_NOT_FOUND",
    data: MachineNotFoundErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const AgentLaunchFailedErrorDataSchema = z.strictObject({
  params: z.strictObject({
    reason: z.string().min(1).max(200),
  }),
  retryable: z.literal(true),
  aiHint: z.literal("retry_with_backoff"),
});

export const AGENT_LAUNCH_FAILED_ERROR = {
  AGENT_LAUNCH_FAILED: {
    status: 502,
    message: "AGENT_LAUNCH_FAILED",
    data: AgentLaunchFailedErrorDataSchema,
  },
} as const satisfies ErrorMap;
