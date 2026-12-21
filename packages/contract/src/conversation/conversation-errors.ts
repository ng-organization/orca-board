import type { ErrorMap } from "@orpc/contract";
import { z } from "zod";
import {
  AgentIdSchema,
  MachineCodeSchema,
  TerminalIdSchema,
} from "../shared/identifiers.ts";
import {
  ConversationSessionIdSchema,
  ImageAttachmentIdSchema,
  OutputRefIdSchema,
} from "../shared/session-identifiers.ts";
import { AgentStatusSchema, WaitingKindSchema } from "../shared/vocabulary.ts";

export const SEGMENT3_ERROR_CODES = [
  "TERMINAL_NOT_FOUND",
  "CONVERSATION_SESSION_NOT_FOUND",
  "CONVERSATION_OUTPUT_NOT_FOUND",
  "CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE",
  "INVALID_CURSOR",
  "AGENT_STATUS_NOT_SENDABLE",
  "AGENT_NOT_RUNNING",
  "TERMINAL_NOT_READY",
  "IMAGE_ATTACHMENT_NOT_FOUND",
  "IMAGE_TOO_LARGE",
  "UNSUPPORTED_IMAGE_TYPE",
  "MACHINE_UNREACHABLE",
  "MACHINE_BUSY_TIMEOUT",
] as const;

export type Segment3ErrorCode = (typeof SEGMENT3_ERROR_CODES)[number];

export const SEGMENT3_AI_HINT_CODES = [
  "verify_terminal_id",
  "verify_session_id",
  "verify_output_id",
  "reset_cursor",
  "wait_for_sendable_status",
  "verify_agent_status",
  "reupload_image",
  "shrink_image",
  "convert_image_type",
] as const;

export type Segment3AiHintCode = (typeof SEGMENT3_AI_HINT_CODES)[number];

export const SEGMENT3_ERROR_MESSAGE_I18N_KEYS = {
  TERMINAL_NOT_FOUND: "errors.message.terminal_not_found",
  CONVERSATION_SESSION_NOT_FOUND: "errors.message.conversation_session_not_found",
  CONVERSATION_OUTPUT_NOT_FOUND: "errors.message.conversation_output_not_found",
  CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE: "errors.message.conversation_locate_temporarily_unavailable",
  INVALID_CURSOR: "errors.message.invalid_cursor",
  AGENT_STATUS_NOT_SENDABLE: "errors.message.agent_status_not_sendable",
  AGENT_NOT_RUNNING: "errors.message.agent_not_running",
  TERMINAL_NOT_READY: "errors.message.terminal_not_ready",
  IMAGE_ATTACHMENT_NOT_FOUND: "errors.message.image_attachment_not_found",
  IMAGE_TOO_LARGE: "errors.message.image_too_large",
  UNSUPPORTED_IMAGE_TYPE: "errors.message.unsupported_image_type",
  MACHINE_UNREACHABLE: "errors.message.machine_unreachable",
  MACHINE_BUSY_TIMEOUT: "errors.message.machine_busy_timeout",
} as const satisfies Readonly<Record<Segment3ErrorCode, `errors.message.${string}`>>;

export const SEGMENT3_AI_HINT_I18N_KEYS = {
  verify_terminal_id: "errors.hint.verify_terminal_id",
  verify_session_id: "errors.hint.verify_session_id",
  verify_output_id: "errors.hint.verify_output_id",
  reset_cursor: "errors.hint.reset_cursor",
  wait_for_sendable_status: "errors.hint.wait_for_sendable_status",
  verify_agent_status: "errors.hint.verify_agent_status",
  reupload_image: "errors.hint.reupload_image",
  shrink_image: "errors.hint.shrink_image",
  convert_image_type: "errors.hint.convert_image_type",
} as const satisfies Readonly<Record<Segment3AiHintCode, `errors.hint.${string}`>>;

export const SEGMENT3_ERROR_EXIT_CATEGORIES = {
  TERMINAL_NOT_FOUND: "error",
  CONVERSATION_SESSION_NOT_FOUND: "error",
  CONVERSATION_OUTPUT_NOT_FOUND: "error",
  CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE: "backend_unavailable",
  INVALID_CURSOR: "usage",
  AGENT_STATUS_NOT_SENDABLE: "error",
  AGENT_NOT_RUNNING: "error",
  TERMINAL_NOT_READY: "backend_unavailable",
  IMAGE_ATTACHMENT_NOT_FOUND: "error",
  IMAGE_TOO_LARGE: "usage",
  UNSUPPORTED_IMAGE_TYPE: "usage",
  MACHINE_UNREACHABLE: "backend_unavailable",
  MACHINE_BUSY_TIMEOUT: "backend_unavailable",
} as const;

export const TerminalNotFoundErrorDataSchema = z.strictObject({
  params: z.strictObject({ terminalId: TerminalIdSchema }),
  retryable: z.literal(false),
  aiHint: z.literal("verify_terminal_id"),
});

export const TERMINAL_NOT_FOUND_ERROR = {
  TERMINAL_NOT_FOUND: {
    status: 404,
    message: "TERMINAL_NOT_FOUND",
    data: TerminalNotFoundErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const ConversationSessionNotFoundErrorDataSchema = z.strictObject({
  params: z.strictObject({
    agentId: AgentIdSchema,
    sessionId: ConversationSessionIdSchema,
  }),
  retryable: z.literal(false),
  aiHint: z.literal("verify_session_id"),
});

export const CONVERSATION_SESSION_NOT_FOUND_ERROR = {
  CONVERSATION_SESSION_NOT_FOUND: {
    status: 404,
    message: "CONVERSATION_SESSION_NOT_FOUND",
    data: ConversationSessionNotFoundErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const ConversationOutputNotFoundErrorDataSchema = z.strictObject({
  params: z.strictObject({
    agentId: AgentIdSchema,
    outputId: OutputRefIdSchema,
  }),
  retryable: z.literal(false),
  aiHint: z.literal("verify_output_id"),
});

export const CONVERSATION_OUTPUT_NOT_FOUND_ERROR = {
  CONVERSATION_OUTPUT_NOT_FOUND: {
    status: 404,
    message: "CONVERSATION_OUTPUT_NOT_FOUND",
    data: ConversationOutputNotFoundErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const InvalidCursorErrorDataSchema = z.strictObject({
  params: z.strictObject({
    field: z.string().min(1).optional(),
  }),
  retryable: z.literal(false),
  aiHint: z.literal("reset_cursor"),
});

export const INVALID_CURSOR_ERROR = {
  INVALID_CURSOR: {
    status: 400,
    message: "INVALID_CURSOR",
    data: InvalidCursorErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const AgentStatusNotSendableErrorDataSchema = z
  .strictObject({
    params: z.strictObject({
      agentId: AgentIdSchema,
      currentStatus: AgentStatusSchema,
      expectedStatus: AgentStatusSchema.optional(),
      waitingKind: WaitingKindSchema.optional(),
    }),
    retryable: z.literal(false),
    aiHint: z.literal("wait_for_sendable_status"),
  })
  .superRefine((err, ctx) => {
    if (err.params.currentStatus === "waiting" && err.params.waitingKind === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["params", "waitingKind"],
        message: "waitingKind is required when currentStatus is waiting",
      });
    }
    if (err.params.currentStatus !== "waiting" && err.params.waitingKind !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["params", "waitingKind"],
        message: "waitingKind must be omitted unless currentStatus is waiting",
      });
    }
  });

export const AGENT_STATUS_NOT_SENDABLE_ERROR = {
  AGENT_STATUS_NOT_SENDABLE: {
    status: 409,
    message: "AGENT_STATUS_NOT_SENDABLE",
    data: AgentStatusNotSendableErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const AgentNotRunningErrorDataSchema = z.strictObject({
  params: z.strictObject({
    agentId: AgentIdSchema,
    currentStatus: AgentStatusSchema,
  }),
  retryable: z.literal(false),
  aiHint: z.literal("verify_agent_status"),
});

export const AGENT_NOT_RUNNING_ERROR = {
  AGENT_NOT_RUNNING: {
    status: 409,
    message: "AGENT_NOT_RUNNING",
    data: AgentNotRunningErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const TerminalNotReadyErrorDataSchema = z.strictObject({
  params: z.strictObject({
    agentId: AgentIdSchema,
    retryAfterMs: z.number().int().min(1).optional(),
  }),
  retryable: z.literal(true),
  aiHint: z.literal("retry_with_backoff"),
});

export const TERMINAL_NOT_READY_ERROR = {
  TERMINAL_NOT_READY: {
    status: 503,
    message: "TERMINAL_NOT_READY",
    data: TerminalNotReadyErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const ImageAttachmentNotFoundErrorDataSchema = z.strictObject({
  params: z.strictObject({ imageId: ImageAttachmentIdSchema }),
  retryable: z.literal(false),
  aiHint: z.literal("reupload_image"),
});

export const IMAGE_ATTACHMENT_NOT_FOUND_ERROR = {
  IMAGE_ATTACHMENT_NOT_FOUND: {
    status: 404,
    message: "IMAGE_ATTACHMENT_NOT_FOUND",
    data: ImageAttachmentNotFoundErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const ImageTooLargeErrorDataSchema = z.strictObject({
  params: z.strictObject({ maxBytes: z.number().int().min(1) }),
  retryable: z.literal(false),
  aiHint: z.literal("shrink_image"),
});

export const IMAGE_TOO_LARGE_ERROR = {
  IMAGE_TOO_LARGE: {
    status: 413,
    message: "IMAGE_TOO_LARGE",
    data: ImageTooLargeErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const UnsupportedImageTypeErrorDataSchema = z.strictObject({
  params: z.strictObject({ mimeType: z.string().min(1).max(120).optional() }),
  retryable: z.literal(false),
  aiHint: z.literal("convert_image_type"),
});

export const UNSUPPORTED_IMAGE_TYPE_ERROR = {
  UNSUPPORTED_IMAGE_TYPE: {
    status: 415,
    message: "UNSUPPORTED_IMAGE_TYPE",
    data: UnsupportedImageTypeErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const MachineUnreachableErrorDataSchema = z.strictObject({
  params: z.strictObject({ machineCode: MachineCodeSchema }),
  retryable: z.literal(true),
  aiHint: z.literal("retry_with_backoff"),
});

export const MACHINE_UNREACHABLE_ERROR = {
  MACHINE_UNREACHABLE: {
    status: 503,
    message: "MACHINE_UNREACHABLE",
    data: MachineUnreachableErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const ConversationLocateTemporarilyUnavailableErrorDataSchema = z.strictObject({
  params: z.strictObject({ agentId: AgentIdSchema }),
  retryable: z.literal(true),
  aiHint: z.literal("retry_with_backoff"),
});

export const CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE_ERROR = {
  CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE: {
    status: 503,
    message: "CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE",
    data: ConversationLocateTemporarilyUnavailableErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const MachineBusyTimeoutErrorDataSchema = z.strictObject({
  params: z.strictObject({ machineCode: MachineCodeSchema }),
  retryable: z.literal(true),
  aiHint: z.literal("retry_with_backoff"),
});

export const MACHINE_BUSY_TIMEOUT_ERROR = {
  MACHINE_BUSY_TIMEOUT: {
    status: 503,
    message: "MACHINE_BUSY_TIMEOUT",
    data: MachineBusyTimeoutErrorDataSchema,
  },
} as const satisfies ErrorMap;
