import { z } from "zod";
import type { AgentId } from "./identifiers.ts";
import {
  DOT_START_GUARD,
  FILE_URI_HOME_PATH_SOURCE,
  POSIX_HOME_PATH_SOURCE,
  SAFE_OPAQUE_ID_PATTERN,
  WINDOWS_HOME_PATH_SOURCE,
  buildDashedOwnHomePattern,
  hasControlOrFormatChars,
  hasUnscrubbedHomePath,
  isSafeOpaqueIdentifier,
} from "./opaque-id-and-home-path.ts";

export {
  DOT_START_GUARD,
  FILE_URI_HOME_PATH_SOURCE,
  POSIX_HOME_PATH_SOURCE,
  WINDOWS_HOME_PATH_SOURCE,
  buildDashedOwnHomePattern,
  hasControlOrFormatChars,
  hasUnscrubbedHomePath,
  isSafeOpaqueIdentifier,
};

const CONVERSATION_CURSOR_PATTERN =
  /^cur1\.[A-Za-z0-9_-]{8,180}\.[0-9a-f]{16,64}$/u;
const IMAGE_ATTACHMENT_ID_PATTERN = /^img:[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/u;
const OUTBOUND_MESSAGE_ID_PATTERN = /^msg:[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/u;
const EXECUTABLE_NAME_PATTERN = /^[A-Za-z0-9._+-][A-Za-z0-9._+@:-]{0,119}$/u;

function createOpaqueRefSchema(kind: string): z.ZodString {
  return z
    .string()
    .min(1)
    .max(128)
    .regex(
      SAFE_OPAQUE_ID_PATTERN,
      `${kind} must be a safe opaque identifier without path separators or control characters`,
    )
    .refine(
      (value) => isSafeOpaqueIdentifier(value),
      `${kind} must not contain path traversal sequences`,
    );
}

export const SanitizedFilePathSchema = z
  .string()
  .min(1)
  .max(500)
  .refine(
    (value) => value === value.trim(),
    "file path must not have leading or trailing whitespace",
  )
  .refine(
    (value) => !hasControlOrFormatChars(value),
    "file path must not contain control or format characters",
  )
  .refine(
    (value) => !hasUnscrubbedHomePath(value),
    "file path must scrub OS home directory prefixes before leaving backend",
  );
export type SanitizedFilePath = z.infer<typeof SanitizedFilePathSchema>;

export const ExecutableNameSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(
    EXECUTABLE_NAME_PATTERN,
    "command must be an executable name without paths, arguments, whitespace, or control characters",
  )
  .refine(
    (value) => !value.includes(".."),
    "command must not contain path traversal sequences",
  );
export type ExecutableName = z.infer<typeof ExecutableNameSchema>;

export const SanitizedTerminalTitleSchema = z
  .string()
  .min(1)
  .max(500)
  .refine(
    (value) => value.trim().length > 0,
    "terminal title must not be blank",
  )
  .refine(
    (value) => !hasControlOrFormatChars(value),
    "terminal title must not contain control or format characters",
  )
  .refine(
    (value) => !hasUnscrubbedHomePath(value),
    "terminal title must scrub OS home directory prefixes",
  );
export type SanitizedTerminalTitle = z.infer<
  typeof SanitizedTerminalTitleSchema
>;

export const ConversationSessionIdSchema = createOpaqueRefSchema("sessionId");
export type ConversationSessionId = z.infer<typeof ConversationSessionIdSchema>;

export const ConversationBlockIdSchema = createOpaqueRefSchema("blockId");
export type ConversationBlockId = z.infer<typeof ConversationBlockIdSchema>;

export const ConversationCursorSchema = z
  .string()
  .min(30)
  .max(256)
  .regex(
    CONVERSATION_CURSOR_PATTERN,
    "cursor must be a versioned server-bound token (cur1.<opaque>.<hex_mac>)",
  );
export type ConversationCursor = z.infer<typeof ConversationCursorSchema>;

export const OutputRefIdSchema = createOpaqueRefSchema("outputId");
export type OutputRefId = z.infer<typeof OutputRefIdSchema>;

export const ImageAttachmentIdSchema = z
  .string()
  .min(12)
  .max(68)
  .regex(
    IMAGE_ATTACHMENT_ID_PATTERN,
    "imageId must be an opaque img:<id> identifier",
  );
export type ImageAttachmentId = z.infer<typeof ImageAttachmentIdSchema>;

export const OutboundMessageIdSchema = z
  .string()
  .min(12)
  .max(68)
  .regex(
    OUTBOUND_MESSAGE_ID_PATTERN,
    "messageId must be an opaque msg:<id> identifier",
  );
export type OutboundMessageId = z.infer<typeof OutboundMessageIdSchema>;

export const CURSOR_SECURITY_POLICY = {
  format: "cur1.<opaque>.<hex_mac>",
  encodesHostPath: false,
  requiresServerSignatureOrState: true,
  conversationBindings: ["agentId", "sessionId"],
  outputBindings: ["agentId", "sessionId", "outputId"],
  mismatchOrTamperError: "INVALID_CURSOR",
  httpStatus: 400,
} as const;

export const OPAQUE_REF_BINDING_POLICY = {
  sessionId: {
    boundTo: ["agentId"],
    mustExistInRegisteredSet: true,
    crossAgentError: "CONVERSATION_SESSION_NOT_FOUND",
    httpStatus: 404,
  },
  outputId: {
    boundTo: ["agentId", "sessionId"],
    mustExistInRegisteredSet: true,
    crossAgentError: "CONVERSATION_OUTPUT_NOT_FOUND",
    httpStatus: 404,
  },
  imageId: {
    boundTo: ["agentId"],
    mustExistInRegisteredSet: true,
    crossAgentError: "IMAGE_ATTACHMENT_NOT_FOUND",
    httpStatus: 404,
  },
} as const;

export interface ScopedCursorBinding {
  readonly scope: "conversation" | "output";
  readonly agentId: AgentId;
  readonly sessionId: ConversationSessionId;
  readonly outputId?: OutputRefId | undefined;
}

export function matchesScopedCursorBinding(
  expected: ScopedCursorBinding,
  actual: ScopedCursorBinding,
): boolean {
  if (
    expected.scope !== actual.scope ||
    expected.agentId !== actual.agentId ||
    expected.sessionId !== actual.sessionId
  ) {
    return false;
  }
  if (expected.scope === "output") {
    return (
      expected.outputId !== undefined && expected.outputId === actual.outputId
    );
  }
  return expected.outputId === undefined && actual.outputId === undefined;
}
