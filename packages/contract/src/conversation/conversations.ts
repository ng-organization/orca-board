import { z } from "zod";
import {
  ConversationBlockSchema,
  QueuedConversationMessageSchema,
  validateQueuedMessagesUnique,
} from "./conversation-blocks.ts";
import { ConversationTelemetrySchema, ConversationUnknownReasonSchema } from "./conversation-telemetry.ts";
import {
  AgentIdSchema,
  EventSeqSchema,
  IsoTimestampSchema,
  TerminalIdSchema,
  extractMachineCode,
  type AgentId,
} from "../shared/identifiers.ts";
import type { Identity } from "../shared/identity.ts";
import { SESSION_LOCATE_MISS_REASONS } from "../shared/unknown-reasons.ts";
import {
  ConversationCursorSchema,
  ConversationSessionIdSchema,
  OutputRefIdSchema,
} from "../shared/session-identifiers.ts";

export * from "../shared/unknown-reasons.ts";

export const CONVERSATION_DEFAULT_PAGE_LIMIT = 50;
export const CONVERSATION_MAX_PAGE_LIMIT = 200;
export const CONVERSATION_OUTPUT_MIN_BYTES = 1024;
export const CONVERSATION_OUTPUT_MAX_BYTES = 524_288;

/**
 * Contract access-scope policy for reading agent conversations (ADR 0009,
 * ADR 0010, ADR 0015, decisions #47): conversation content is not masked for
 * secrets, so non-owner callers (`role` and `standalone_agent`) are strictly
 * limited to `self_only` and may never read other work groups, liaison,
 * verifier/reviewer, or owner-launched agents by `projectId`.
 */
export const CONVERSATION_READ_ACCESS_POLICY = {
  ownerScope: "all",
  roleScope: "self_only",
  standaloneAgentScope: "self_only",
  forbidsCrossAgentByProjectId: true,
  forbidsReadingOtherWorkGroups: true,
  forbidsVerifierReadingWorker: true,
  containsUnmaskedSecrets: true,
} as const;

export function canIdentityReadAgentConversation(
  identity: Identity,
  targetAgentId: AgentId,
  callerAgentId?: AgentId | null,
): boolean {
  if (identity.kind === "owner") {
    return true;
  }
  if (identity.kind === "standalone_agent") {
    return identity.agentId === targetAgentId;
  }
  return callerAgentId !== undefined && callerAgentId === targetAgentId;
}

export const CONVERSATION_FALLBACK_REASONS = ["unreadable_format", "unsupported_provider", "file_unavailable"] as const;
export const ConversationFallbackReasonSchema = z.enum(CONVERSATION_FALLBACK_REASONS);
export type ConversationFallbackReason = z.infer<typeof ConversationFallbackReasonSchema>;

export const GetConversationInputSchema = z.strictObject({
  agentId: AgentIdSchema,
  sessionId: ConversationSessionIdSchema.optional(),
  beforeCursor: ConversationCursorSchema.optional(),
  limit: z.number().int().min(1).max(CONVERSATION_MAX_PAGE_LIMIT).optional(),
  /** Asks for `unreportedSubagents` and `recordCwd` on the latest page. Costs a walk through the whole record file. */
  countUnreportedSubagents: z.boolean().optional(),
});
export type GetConversationInput = z.infer<typeof GetConversationInputSchema>;

const ConversationOutputBaseFields = {
  agentId: AgentIdSchema,
  serverTime: IsoTimestampSchema,
  conversationSeq: EventSeqSchema,
  hasPreviousSessions: z.boolean(),
  telemetry: ConversationTelemetrySchema.optional(),
} as const;

export const CONVERSATION_EMPTY_REASONS = ["no_messages", "session_not_found"] as const;
export const ConversationEmptyReasonSchema = z.enum(CONVERSATION_EMPTY_REASONS);
export type ConversationEmptyReason = z.infer<typeof ConversationEmptyReasonSchema>;

export const SessionLocateMissReasonSchema = z.enum(SESSION_LOCATE_MISS_REASONS);
export type SessionLocateMissReason = z.infer<typeof SessionLocateMissReasonSchema>;

/**
 * `emptyReason` left out means `no_messages` (the agent really has not spoken).
 * `session_not_found` means the conversation could not be found and must say why.
 */
const EmptyConversationOutputSchema = z
  .strictObject({
    ...ConversationOutputBaseFields,
    mode: z.literal("empty"),
    sessionId: z.null(),
    isCurrentSession: z.literal(true),
    blocks: z.array(ConversationBlockSchema).max(0),
    olderCursor: z.null(),
    hasMoreOlder: z.literal(false),
    emptyReason: ConversationEmptyReasonSchema.optional(),
    unknownReason: ConversationUnknownReasonSchema.optional(),
  })
  .superRefine((output, ctx) => {
    const isNotFound = output.emptyReason === "session_not_found";
    if (isNotFound === (output.unknownReason !== undefined)) return;
    ctx.addIssue({
      code: "custom",
      path: ["unknownReason"],
      message: isNotFound
        ? "unknownReason is required when emptyReason is session_not_found"
        : "unknownReason is only allowed when emptyReason is session_not_found",
    });
  });

/** The page shows the last known conversation because the latest one could not be looked up. */
export const ConversationPossiblyOutdatedSchema = z.strictObject({
  reason: ConversationUnknownReasonSchema,
});
export type ConversationPossiblyOutdated = z.infer<typeof ConversationPossiblyOutdatedSchema>;

function checkCursorConsistency(
  hasMore: boolean,
  cursor: string | null,
  fieldName: "olderCursor" | "nextCursor",
  ctx: z.RefinementCtx,
): void {
  if (hasMore && cursor === null) {
    ctx.addIssue({
      code: "custom",
      path: [fieldName],
      message: `${fieldName} is required when more items exist`,
    });
  }
  if (!hasMore && cursor !== null) {
    ctx.addIssue({
      code: "custom",
      path: [fieldName],
      message: `${fieldName} must be null when no more items exist`,
    });
  }
}

function validateConversationPageBlocks(
  blocks: readonly z.infer<typeof ConversationBlockSchema>[],
  sessionId: string,
  ctx: z.RefinementCtx,
): void {
  const seenIds = new Set<string>();
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (block === undefined) continue;
    if (block.sessionId !== sessionId) {
      ctx.addIssue({
        code: "custom",
        path: ["blocks", i, "sessionId"],
        message: "block sessionId must match conversation sessionId",
      });
    }
    if (seenIds.has(block.id)) {
      ctx.addIssue({
        code: "custom",
        path: ["blocks", i, "id"],
        message: "duplicate block id in conversation page",
      });
    }
    seenIds.add(block.id);
  }
}


const ActiveConversationOutputSchema = z
  .strictObject({
    ...ConversationOutputBaseFields,
    mode: z.literal("conversation"),
    sessionId: ConversationSessionIdSchema,
    isCurrentSession: z.boolean(),
    blocks: z.array(ConversationBlockSchema),
    queuedMessages: z.array(QueuedConversationMessageSchema).optional(),
    olderCursor: ConversationCursorSchema.nullable(),
    hasMoreOlder: z.boolean(),
    possiblyOutdated: ConversationPossiblyOutdatedSchema.optional(),
    /** Background helpers that have not reported back; left out when not asked for or not known for sure. */
    unreportedSubagents: z.number().int().min(0).optional(),
    /** The directory of the latest record that names one, home shortened to `~`. */
    recordCwd: z.string().min(1).optional(),
  })
  .superRefine((output, ctx) => {
    checkCursorConsistency(output.hasMoreOlder, output.olderCursor, "olderCursor", ctx);
    validateConversationPageBlocks(output.blocks, output.sessionId, ctx);
    validateQueuedMessagesUnique(output.queuedMessages, ctx);
  });

const TerminalFallbackConversationOutputSchema = z
  .strictObject({
    ...ConversationOutputBaseFields,
    mode: z.literal("terminal_fallback"),
    sessionId: ConversationSessionIdSchema.nullable(),
    isCurrentSession: z.boolean(),
    fallbackReason: ConversationFallbackReasonSchema,
    terminalId: TerminalIdSchema,
  })
  .superRefine((output, ctx) => {
    if (
      extractMachineCode(output.terminalId) !==
      extractMachineCode(output.agentId)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["terminalId"],
        message: "fallback terminalId must match agent machineCode prefix",
      });
    }
  });

export const GetConversationOutputSchema = z.discriminatedUnion("mode", [
  EmptyConversationOutputSchema,
  ActiveConversationOutputSchema,
  TerminalFallbackConversationOutputSchema,
]);
export type GetConversationOutput = z.infer<typeof GetConversationOutputSchema>;

export const ListConversationSessionsInputSchema = z.strictObject({ agentId: AgentIdSchema });
export type ListConversationSessionsInput = z.infer<typeof ListConversationSessionsInputSchema>;

export const ConversationSessionSummarySchema = z
  .strictObject({
    sessionId: ConversationSessionIdSchema,
    order: z.number().int().min(1),
    startedAt: IsoTimestampSchema,
    lastActivityAt: IsoTimestampSchema,
    title: z.string().min(1).max(200).nullable(),
    isCurrent: z.boolean(),
  })
  .superRefine((session, ctx) => {
    if (Date.parse(session.lastActivityAt) < Date.parse(session.startedAt)) {
      ctx.addIssue({ code: "custom", path: ["lastActivityAt"], message: "lastActivityAt must not be earlier than startedAt" });
    }
  });
export type ConversationSessionSummary = z.infer<typeof ConversationSessionSummarySchema>;

export const ListConversationSessionsOutputSchema = z
  .strictObject({
    agentId: AgentIdSchema,
    serverTime: IsoTimestampSchema,
    currentSessionId: ConversationSessionIdSchema.nullable(),
    sessions: z.array(ConversationSessionSummarySchema),
  })
  .superRefine((output, ctx) => {
    const seenIds = new Set<string>();
    let prevOrder = 0;
    let currentMatches = 0;
    for (let i = 0; i < output.sessions.length; i += 1) {
      const item = output.sessions[i];
      if (item === undefined) continue;
      if (seenIds.has(item.sessionId)) {
        ctx.addIssue({
          code: "custom",
          path: ["sessions", i, "sessionId"],
          message: "duplicate sessionId in session list",
        });
      }
      seenIds.add(item.sessionId);
      if (item.order <= prevOrder) {
        ctx.addIssue({
          code: "custom",
          path: ["sessions", i, "order"],
          message: "session order must be strictly increasing",
        });
      }
      prevOrder = item.order;
      const expectedCurrent =
        output.currentSessionId !== null &&
        item.sessionId === output.currentSessionId;
      if (item.isCurrent !== expectedCurrent) {
        ctx.addIssue({
          code: "custom",
          path: ["sessions", i, "isCurrent"],
          message: "isCurrent must match currentSessionId",
        });
      }
      if (expectedCurrent) currentMatches += 1;
    }
    if (output.currentSessionId !== null && currentMatches !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["currentSessionId"],
        message: "currentSessionId must refer to a session in sessions",
      });
    }
  });
export type ListConversationSessionsOutput = z.infer<
  typeof ListConversationSessionsOutputSchema
>;

export const GetConversationOutputInputSchema = z.strictObject({
  agentId: AgentIdSchema,
  outputId: OutputRefIdSchema,
  sessionId: ConversationSessionIdSchema.optional(),
  cursor: ConversationCursorSchema.optional(),
  maxBytes: z
    .number()
    .int()
    .min(CONVERSATION_OUTPUT_MIN_BYTES)
    .max(CONVERSATION_OUTPUT_MAX_BYTES)
    .optional(),
});
export type GetConversationOutputInput = z.infer<
  typeof GetConversationOutputInputSchema
>;

export const GetConversationOutputOutputSchema = z
  .strictObject({
    agentId: AgentIdSchema,
    sessionId: ConversationSessionIdSchema,
    outputId: OutputRefIdSchema,
    content: z.string(),
    byteOffset: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative().nullable(),
    hasMore: z.boolean(),
    nextCursor: ConversationCursorSchema.nullable(),
  })
  .superRefine((output, ctx) => {
    checkCursorConsistency(output.hasMore, output.nextCursor, "nextCursor", ctx);
  });
export type GetConversationOutputOutput = z.infer<
  typeof GetConversationOutputOutputSchema
>;
