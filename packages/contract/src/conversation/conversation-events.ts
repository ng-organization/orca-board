import { z } from "zod";
import {
  ConversationBlockSchema,
  DividerBlockSchema,
  MessageDeliveryStateSchema,
  QueuedConversationMessageSchema,
  validateQueuedMessagesUnique,
} from "./conversation-blocks.ts";
import { ConversationTelemetrySchema } from "./conversation-telemetry.ts";
import {
  AgentIdSchema,
  EventSeqSchema,
  IsoTimestampSchema,
  PositiveEventSeqSchema,
} from "../shared/identifiers.ts";
import {
  ConversationBlockIdSchema,
  ConversationSessionIdSchema,
  OutboundMessageIdSchema,
} from "../shared/session-identifiers.ts";

export const CONVERSATION_STREAM_MIN_INTERVAL_MS = 300;

export const CONVERSATION_RESET_REASONS = [
  "file_rotated",
  "resync",
  "fallback_to_terminal",
] as const;
export const ConversationResetReasonSchema = z.enum(CONVERSATION_RESET_REASONS);
export type ConversationResetReason = z.infer<
  typeof ConversationResetReasonSchema
>;

export const CONVERSATION_EVENT_KINDS = [
  "conversation_blocks_appended",
  "conversation_block_updated",
  "conversation_delivery_updated",
  "conversation_queue_updated",
  "conversation_session_switched",
  "conversation_telemetry_updated",
  "conversation_reset",
] as const;
export const ConversationEventKindSchema = z.enum(CONVERSATION_EVENT_KINDS);
export type ConversationEventKind = z.infer<typeof ConversationEventKindSchema>;

export const SubscribeConversationInputSchema = z.strictObject({
  agentId: AgentIdSchema,
  afterSeq: EventSeqSchema.optional(),
});
export type SubscribeConversationInput = z.infer<
  typeof SubscribeConversationInputSchema
>;

export const ConversationBlocksAppendedEventSchema = z
  .strictObject({
    kind: z.literal("conversation_blocks_appended"),
    seq: PositiveEventSeqSchema,
    serverTime: IsoTimestampSchema,
    agentId: AgentIdSchema,
    sessionId: ConversationSessionIdSchema,
    blocks: z.array(ConversationBlockSchema).min(1),
  })
  .superRefine((event, ctx) => {
    for (let i = 0; i < event.blocks.length; i += 1) {
      const block = event.blocks[i];
      if (block !== undefined && block.sessionId !== event.sessionId) {
        ctx.addIssue({
          code: "custom",
          path: ["blocks", i, "sessionId"],
          message: "appended block sessionId must match event sessionId",
        });
      }
    }
  });
export type ConversationBlocksAppendedEvent = z.infer<
  typeof ConversationBlocksAppendedEventSchema
>;

export const ConversationBlockUpdatedEventSchema = z
  .strictObject({
    kind: z.literal("conversation_block_updated"),
    seq: PositiveEventSeqSchema,
    serverTime: IsoTimestampSchema,
    agentId: AgentIdSchema,
    sessionId: ConversationSessionIdSchema,
    block: ConversationBlockSchema,
  })
  .superRefine((event, ctx) => {
    if (event.block.sessionId !== event.sessionId) {
      ctx.addIssue({
        code: "custom",
        path: ["block", "sessionId"],
        message: "updated block sessionId must match event sessionId",
      });
    }
  });
export type ConversationBlockUpdatedEvent = z.infer<
  typeof ConversationBlockUpdatedEventSchema
>;

export const ConversationDeliveryUpdatedEventSchema = z
  .strictObject({
    kind: z.literal("conversation_delivery_updated"),
    seq: PositiveEventSeqSchema,
    serverTime: IsoTimestampSchema,
    agentId: AgentIdSchema,
    messageId: OutboundMessageIdSchema,
    deliveryState: MessageDeliveryStateSchema,
    matchedBlockId: ConversationBlockIdSchema.nullable(),
  })
  .superRefine((event, ctx) => {
    if (event.deliveryState !== "read" && event.matchedBlockId !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["matchedBlockId"],
        message: "matchedBlockId must be null until deliveryState is read",
      });
    }
  });
export type ConversationDeliveryUpdatedEvent = z.infer<
  typeof ConversationDeliveryUpdatedEventSchema
>;

export const ConversationSessionSwitchedEventSchema = z
  .strictObject({
    kind: z.literal("conversation_session_switched"),
    seq: PositiveEventSeqSchema,
    serverTime: IsoTimestampSchema,
    agentId: AgentIdSchema,
    previousSessionId: ConversationSessionIdSchema.nullable(),
    sessionId: ConversationSessionIdSchema,
    divider: DividerBlockSchema,
  })
  .superRefine((event, ctx) => {
    if (event.divider.reason !== "session_switched") {
      ctx.addIssue({
        code: "custom",
        path: ["divider", "reason"],
        message: "session switch divider must have reason=session_switched",
      });
    }
    if (event.divider.sessionId !== event.sessionId) {
      ctx.addIssue({
        code: "custom",
        path: ["divider", "sessionId"],
        message: "divider sessionId must match new sessionId",
      });
    }
    if (event.divider.previousSessionId !== event.previousSessionId) {
      ctx.addIssue({
        code: "custom",
        path: ["divider", "previousSessionId"],
        message: "divider previousSessionId must match event previousSessionId",
      });
    }
  });
export type ConversationSessionSwitchedEvent = z.infer<
  typeof ConversationSessionSwitchedEventSchema
>;

export const ConversationQueueUpdatedEventSchema = z
  .strictObject({
    kind: z.literal("conversation_queue_updated"),
    seq: PositiveEventSeqSchema,
    serverTime: IsoTimestampSchema,
    agentId: AgentIdSchema,
    sessionId: ConversationSessionIdSchema,
    queuedMessages: z.array(QueuedConversationMessageSchema),
  })
  .superRefine((event, ctx) => {
    validateQueuedMessagesUnique(event.queuedMessages, ctx);
  });
export type ConversationQueueUpdatedEvent = z.infer<
  typeof ConversationQueueUpdatedEventSchema
>;

export const ConversationTelemetryUpdatedEventSchema = z.strictObject({
  kind: z.literal("conversation_telemetry_updated"),
  seq: PositiveEventSeqSchema,
  serverTime: IsoTimestampSchema,
  agentId: AgentIdSchema,
  sessionId: ConversationSessionIdSchema.nullable(),
  telemetry: ConversationTelemetrySchema,
});
export type ConversationTelemetryUpdatedEvent = z.infer<
  typeof ConversationTelemetryUpdatedEventSchema
>;

export const ConversationResetEventSchema = z.strictObject({
  kind: z.literal("conversation_reset"),
  seq: EventSeqSchema,
  serverTime: IsoTimestampSchema,
  agentId: AgentIdSchema,
  reason: ConversationResetReasonSchema,
  sessionId: ConversationSessionIdSchema.nullable(),
});
export type ConversationResetEvent = z.infer<
  typeof ConversationResetEventSchema
>;

export const ConversationEventSchema = z.discriminatedUnion("kind", [
  ConversationBlocksAppendedEventSchema,
  ConversationBlockUpdatedEventSchema,
  ConversationDeliveryUpdatedEventSchema,
  ConversationQueueUpdatedEventSchema,
  ConversationSessionSwitchedEventSchema,
  ConversationTelemetryUpdatedEventSchema,
  ConversationResetEventSchema,
]);
export type ConversationEvent = z.infer<typeof ConversationEventSchema>;

export interface ConversationEventApplyDecision {
  readonly apply: boolean;
  readonly nextSeq: number | null;
  readonly reload: boolean;
}

/**
 * Shared client-side continuity rule for the per-agent conversation SSE stream:
 * - `conversation_reset` always instructs the client to reload via
 *   `conversations.get` and resets its cursor to `event.seq`.
 * - Before a baseline `conversationSeq` is loaded (`lastAppliedSeq === null`),
 *   incremental frames cannot be applied safely and request a reload.
 * - Duplicate/older frames (`event.seq <= lastAppliedSeq`) are ignored;
 *   consecutive frames (`event.seq === lastAppliedSeq + 1`) apply; gaps
 *   (`event.seq > lastAppliedSeq + 1`) trigger a reload.
 */
export function shouldApplyConversationEvent(
  event: ConversationEvent,
  lastAppliedSeq: number | null,
): ConversationEventApplyDecision {
  if (event.kind === "conversation_reset") {
    return { apply: true, nextSeq: event.seq, reload: true };
  }
  if (lastAppliedSeq === null) {
    return { apply: false, nextSeq: null, reload: true };
  }
  if (event.seq <= lastAppliedSeq) {
    return { apply: false, nextSeq: lastAppliedSeq, reload: false };
  }
  if (event.seq > lastAppliedSeq + 1) {
    return { apply: false, nextSeq: lastAppliedSeq, reload: true };
  }
  return { apply: true, nextSeq: event.seq, reload: false };
}
