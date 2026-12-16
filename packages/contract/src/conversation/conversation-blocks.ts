import { z } from "zod";
import { IsoTimestampSchema } from "../shared/identifiers.ts";
import {
  ConversationBlockIdSchema,
  ConversationSessionIdSchema,
  OutboundMessageIdSchema,
  OutputRefIdSchema,
  SanitizedFilePathSchema,
} from "../shared/session-identifiers.ts";

export const CONVERSATION_INPUT_PREVIEW_MAX_CHARS = 4_000;
export const CONVERSATION_OUTPUT_PREVIEW_MAX_CHARS = 16_000;
export const CONVERSATION_TEXT_PREVIEW_MAX_CHARS = 32_000;
export const CONVERSATION_DIFF_SIDE_MAX_CHARS = 16_000;

export const INITIAL_MESSAGE_DELIVERY_STATES = ["queued", "delivered"] as const;
export const InitialMessageDeliveryStateSchema = z.enum(
  INITIAL_MESSAGE_DELIVERY_STATES,
);
export type InitialMessageDeliveryState = z.infer<
  typeof InitialMessageDeliveryStateSchema
>;

export const MESSAGE_DELIVERY_STATES = [
  ...INITIAL_MESSAGE_DELIVERY_STATES,
  "read",
] as const;
export const MessageDeliveryStateSchema = z.enum(MESSAGE_DELIVERY_STATES);
export type MessageDeliveryState = z.infer<typeof MessageDeliveryStateSchema>;

export const CONVERSATION_BLOCK_KINDS = [
  "owner_message",
  "assistant_reply",
  "thinking",
  "tool_call",
  "divider",
  "unreadable",
] as const;
export const ConversationBlockKindSchema = z.enum(CONVERSATION_BLOCK_KINDS);
export type ConversationBlockKind = z.infer<typeof ConversationBlockKindSchema>;

export const TOOL_CALL_STATUSES = ["running", "succeeded", "failed"] as const;
export const ToolCallStatusSchema = z.enum(TOOL_CALL_STATUSES);
export type ToolCallStatus = z.infer<typeof ToolCallStatusSchema>;

export const DIVIDER_REASONS = ["compacted", "session_switched"] as const;
export const DividerReasonSchema = z.enum(DIVIDER_REASONS);
export type DividerReason = z.infer<typeof DividerReasonSchema>;

function checkTruncatedOutputRef(
  truncated: boolean,
  outputId: string | null,
  ctx: z.RefinementCtx,
  field: "outputId" | "inputOutputId" = "outputId",
): void {
  if (truncated && outputId === null) {
    ctx.addIssue({
      code: "custom",
      path: [field],
      message: `${field} is required when content is truncated`,
    });
  }
  if (!truncated && outputId !== null) {
    ctx.addIssue({
      code: "custom",
      path: [field],
      message: `${field} must be null when content is not truncated`,
    });
  }
}

/**
 * Before/after file edit diff extracted only for common file-editing tools
 * whose parameters carry both old and new content (ADR 0015). `path` rejects
 * control characters and unscrubbed OS home directory prefixes; when `truncated`
 * is true, `outputId` references the full diff fetched via `conversations.getOutput`.
 */
export const FileEditDiffSchema = z
  .strictObject({
    path: SanitizedFilePathSchema,
    before: z.string().max(CONVERSATION_DIFF_SIDE_MAX_CHARS),
    after: z.string().max(CONVERSATION_DIFF_SIDE_MAX_CHARS),
    truncated: z.boolean(),
    outputId: OutputRefIdSchema.nullable(),
  })
  .superRefine((diff, ctx) => {
    checkTruncatedOutputRef(diff.truncated, diff.outputId, ctx);
  });
export type FileEditDiff = z.infer<typeof FileEditDiffSchema>;

const ConversationBlockBaseFields = {
  id: ConversationBlockIdSchema,
  sessionId: ConversationSessionIdSchema,
  timestamp: IsoTimestampSchema.nullable(),
} as const;

export const OwnerMessageBlockSchema = z
  .strictObject({
    ...ConversationBlockBaseFields,
    kind: z.literal("owner_message"),
    text: z.string().max(CONVERSATION_TEXT_PREVIEW_MAX_CHARS),
    imageCount: z.number().int().nonnegative(),
    truncated: z.boolean(),
    outputId: OutputRefIdSchema.nullable(),
    loadedSkill: z.string().min(1).max(200).optional(),
    deliveryState: MessageDeliveryStateSchema.optional(),
    outboundMessageId: OutboundMessageIdSchema.optional(),
  })
  .superRefine((block, ctx) => {
    checkTruncatedOutputRef(block.truncated, block.outputId, ctx);
  });
export type OwnerMessageBlock = z.infer<typeof OwnerMessageBlockSchema>;

export const AssistantReplyBlockSchema = z
  .strictObject({
    ...ConversationBlockBaseFields,
    kind: z.literal("assistant_reply"),
    text: z.string().max(CONVERSATION_TEXT_PREVIEW_MAX_CHARS),
    isError: z.boolean(),
    truncated: z.boolean(),
    outputId: OutputRefIdSchema.nullable(),
  })
  .superRefine((block, ctx) => {
    checkTruncatedOutputRef(block.truncated, block.outputId, ctx);
  });
export type AssistantReplyBlock = z.infer<typeof AssistantReplyBlockSchema>;

export const ThinkingBlockSchema = z
  .strictObject({
    ...ConversationBlockBaseFields,
    kind: z.literal("thinking"),
    text: z.string().max(CONVERSATION_TEXT_PREVIEW_MAX_CHARS),
    truncated: z.boolean(),
    outputId: OutputRefIdSchema.nullable(),
  })
  .superRefine((block, ctx) => {
    checkTruncatedOutputRef(block.truncated, block.outputId, ctx);
  });
export type ThinkingBlock = z.infer<typeof ThinkingBlockSchema>;

export const ToolCallBlockSchema = z
  .strictObject({
    ...ConversationBlockBaseFields,
    kind: z.literal("tool_call"),
    toolCallId: z.string().min(1).max(128),
    toolName: z.string().min(1).max(120),
    status: ToolCallStatusSchema,
    summary: z.string().min(1).max(500).nullable(),
    inputPreview: z
      .string()
      .max(CONVERSATION_INPUT_PREVIEW_MAX_CHARS)
      .nullable(),
    inputTruncated: z.boolean(),
    inputOutputId: OutputRefIdSchema.nullable(),
    fileDiff: FileEditDiffSchema.nullable(),
    outputPreview: z
      .string()
      .max(CONVERSATION_OUTPUT_PREVIEW_MAX_CHARS)
      .nullable(),
    outputTruncated: z.boolean(),
    outputTotalBytes: z.number().int().nonnegative().nullable(),
    outputId: OutputRefIdSchema.nullable(),
  })
  .superRefine((block, ctx) => {
    checkTruncatedOutputRef(
      block.inputTruncated,
      block.inputOutputId,
      ctx,
      "inputOutputId",
    );
    checkTruncatedOutputRef(block.outputTruncated, block.outputId, ctx);
  });
export type ToolCallBlock = z.infer<typeof ToolCallBlockSchema>;

export const DividerBlockSchema = z
  .strictObject({
    ...ConversationBlockBaseFields,
    kind: z.literal("divider"),
    reason: DividerReasonSchema,
    summary: z.string().max(4000).nullable(),
    previousSessionId: ConversationSessionIdSchema.nullable(),
  })
  .superRefine((block, ctx) => {
    if (block.reason === "compacted" && block.previousSessionId !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["previousSessionId"],
        message: "previousSessionId must be null for compacted dividers",
      });
    }
  });
export type DividerBlock = z.infer<typeof DividerBlockSchema>;

export const UnreadableBlockSchema = z.strictObject({
  ...ConversationBlockBaseFields,
  kind: z.literal("unreadable"),
  count: z.number().int().min(1),
});
export type UnreadableBlock = z.infer<typeof UnreadableBlockSchema>;

/**
 * Whitelisted human-authored queued prompt awaiting consumption in the agent's
 * active turn queue (strictly omitting raw provider payloads or system notices).
 */
export const QueuedConversationMessageSchema = z.strictObject({
  id: ConversationBlockIdSchema,
  text: z.string().min(1).max(CONVERSATION_TEXT_PREVIEW_MAX_CHARS),
  timestamp: IsoTimestampSchema.nullable(),
  outboundMessageId: OutboundMessageIdSchema.optional(),
});
export type QueuedConversationMessage = z.infer<
  typeof QueuedConversationMessageSchema
>;

export function validateQueuedMessagesUnique(
  queuedMessages: readonly QueuedConversationMessage[] | undefined,
  ctx: z.RefinementCtx,
): void {
  if (queuedMessages === undefined) return;
  const seenIds = new Set<string>();
  for (let i = 0; i < queuedMessages.length; i += 1) {
    const item = queuedMessages[i];
    if (item === undefined) continue;
    if (seenIds.has(item.id)) {
      ctx.addIssue({
        code: "custom",
        path: ["queuedMessages", i, "id"],
        message: "duplicate queued message id",
      });
    }
    seenIds.add(item.id);
  }
}

/**
 * Whitelisted normalized conversation block (ADR 0015). Strict object schemas
 * guarantee that raw provider records, env vars, account metadata, and system
 * instruction payloads are never forwarded to clients.
 */
export const ConversationBlockSchema = z.discriminatedUnion("kind", [
  OwnerMessageBlockSchema,
  AssistantReplyBlockSchema,
  ThinkingBlockSchema,
  ToolCallBlockSchema,
  DividerBlockSchema,
  UnreadableBlockSchema,
]);
export type ConversationBlock = z.infer<typeof ConversationBlockSchema>;
