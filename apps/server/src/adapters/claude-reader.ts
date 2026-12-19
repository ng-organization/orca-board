import { ConversationBlockSchema, ReasoningEffortSchema, parseJson } from "@orca-board/contract";
import {
  extractClaudeSkillLoadNameFromContent,
  getClaudeRecordContent,
  isClaudeOwnerRecord,
} from "@orca-board/host-runtime";
import { z } from "zod";
import {
  makeBlockId,
  normalizeIsoTimestamp,
  sanitizeRecordTypeToken,
  truncateConversationText,
} from "./block-sanitizer.ts";
import {
  extractTextFromClaudeContent,
  parseClaudeAssistantArray,
  parseClaudeUserArray,
  parseClaudeUserString,
} from "./claude-reader-blocks.ts";
import {
  parseClaudeAttachmentRecord,
  parseClaudeQueueOperationRecord,
} from "./claude-reader-queue.ts";
import type {
  OutputSourceRef,
  ParseLineContext,
  ParsedLineEffect,
  ProviderConversationReader,
  RawTelemetryUpdate,
} from "./conversation-types.ts";
import type { FileSliceReaderPort } from "./local-file-slice-reader.ts";
import { scrubHomePaths } from "./path-scrubber.ts";

const KNOWN_META_CLAUDE_TYPES: ReadonlySet<string> = new Set([
  "mode",
  "permission-mode",
  "session-owner",
  "atis-latch",
  "last-prompt",
  "agent-name",
  "pr-link",
  "tools-used",
  "cost-state",
  "file-history-snapshot",
  "file-history-delta",
  "derived-from",
  "continued-in",
  "bridge-session",
  "api-request",
  "api-request-blob",
  "api-request-shape",
  "data-flow-records",
  "progress",
  "summary",
]);

const LooseRecordSchema = z.object({
  type: z.string().min(1),
  subtype: z.unknown().optional(),
  operation: z.unknown().optional(),
  timestamp: z.unknown().optional(),
  isMeta: z.boolean().optional().catch(undefined),
  isSidechain: z.boolean().optional().catch(undefined),
  isCompactSummary: z.boolean().optional().catch(undefined),
  isApiErrorMessage: z.boolean().optional().catch(undefined),
  title: z.unknown().optional(),
  aiTitle: z.unknown().optional(),
  effort: z.unknown().optional(),
  perTurnEffort: z.unknown().optional(),
  compactMetadata: z.record(z.string(), z.unknown()).optional().catch(undefined),
  content: z.unknown().optional(),
  summary: z.unknown().optional(),
  attachment: z.record(z.string(), z.unknown()).optional().catch(undefined),
  message: z.record(z.string(), z.unknown()).optional().catch(undefined),
});

type ClaudeLooseRecord = z.infer<typeof LooseRecordSchema>;

function extractNonEmptyTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseClaudeAiTitleRecord(
  rec: ClaudeLooseRecord,
  ctx: ParseLineContext,
): readonly ParsedLineEffect[] {
  const rawTitle = extractNonEmptyTitle(rec.aiTitle) ?? extractNonEmptyTitle(rec.title);
  if (rawTitle === null) return [{ kind: "ignore" }];
  return [{ kind: "title", title: scrubHomePaths(rawTitle, ctx.homeDir).slice(0, 200) }];
}

function parseClaudeMetaRecord(rec: ClaudeLooseRecord): readonly ParsedLineEffect[] {
  if (rec.type === "user" && rec.isCompactSummary !== true) {
    const skillName = extractClaudeSkillLoadNameFromContent(getClaudeRecordContent(rec));
    if (skillName !== null) return [{ kind: "attach_loaded_skill", skillName }];
  }
  return [{ kind: "ignore" }];
}

function hasConversationMessageContent(rec: ClaudeLooseRecord): boolean {
  return rec.message !== undefined && Object.hasOwn(rec.message, "content") && rec.message["content"] !== undefined;
}

function nonNegFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function extractUsageInputTokens(usageValue: unknown): number | null {
  if (typeof usageValue !== "object" || usageValue === null || Array.isArray(usageValue)) {
    return null;
  }
  const input = nonNegFiniteNumber(Reflect.get(usageValue, "input_tokens"));
  const cacheCreation = nonNegFiniteNumber(Reflect.get(usageValue, "cache_creation_input_tokens"));
  const cacheRead = nonNegFiniteNumber(Reflect.get(usageValue, "cache_read_input_tokens"));
  if (input === null && cacheCreation === null && cacheRead === null) {
    return null;
  }
  return Math.round((input ?? 0) + (cacheCreation ?? 0) + (cacheRead ?? 0));
}

function extractAssistantTelemetry(rec: ClaudeLooseRecord): RawTelemetryUpdate | null {
  const rawModel = rec.message?.["model"];
  const modelId = typeof rawModel === "string" ? rawModel.trim() : "";
  if (modelId === "<synthetic>") {
    return null;
  }
  const rawEffort = rec.effort ?? rec.perTurnEffort;
  const parsedEffort = ReasoningEffortSchema.safeParse(rawEffort);
  const usedTokens = extractUsageInputTokens(rec.message?.["usage"]);
  if (modelId.length === 0 && usedTokens === null && !parsedEffort.success) {
    return null;
  }
  return {
    ...(modelId.length > 0 ? { modelId } : {}),
    hasEffortField: true,
    effort: parsedEffort.success ? parsedEffort.data : null,
    ...(usedTokens !== null ? { usedTokens } : {}),
  };
}

function parseClaudeSystemRecord(
  rec: ClaudeLooseRecord,
  timestamp: string | null,
  ctx: ParseLineContext,
): readonly ParsedLineEffect[] {
  if (rec.subtype !== "compact_boundary") return [{ kind: "ignore" }];
  const summaryRaw =
    typeof rec.content === "string"
      ? rec.content
      : typeof rec.summary === "string"
        ? rec.summary
        : null;
  const summary = summaryRaw !== null ? scrubHomePaths(summaryRaw, ctx.homeDir).slice(0, 4000) : null;
  const postTokens = nonNegFiniteNumber(rec.compactMetadata?.["postTokens"]);
  const effects: ParsedLineEffect[] = [];
  if (postTokens !== null) {
    effects.push({ kind: "telemetry", update: { usedTokens: Math.round(postTokens) } });
  }
  effects.push({
    kind: "append",
    block: ConversationBlockSchema.parse({
      kind: "divider", id: makeBlockId("cl_div", ctx.byteOffset, 0), sessionId: ctx.sessionId,
      timestamp, reason: "compacted", summary, previousSessionId: null,
    }),
  });
  return effects;
}

function parseClaudeUserRecord(
  rec: ClaudeLooseRecord,
  timestamp: string | null,
  ctx: ParseLineContext,
): readonly ParsedLineEffect[] {
  const content = getClaudeRecordContent(rec);
  if (rec.isCompactSummary === true) {
    const text = extractTextFromClaudeContent(content);
    return [{
      kind: "append",
      block: ConversationBlockSchema.parse({
        kind: "divider", id: makeBlockId("cl_cmp", ctx.byteOffset, 0), sessionId: ctx.sessionId,
        timestamp, reason: "compacted",
        summary: text.length > 0 ? scrubHomePaths(text, ctx.homeDir).slice(0, 4000) : null,
        previousSessionId: null,
      }),
    }];
  }
  if (!isClaudeOwnerRecord(rec)) return [{ kind: "ignore" }];
  if (typeof content === "string") return parseClaudeUserString(content, timestamp, ctx);
  if (Array.isArray(content)) return parseClaudeUserArray(content, timestamp, ctx);
  return [{ kind: "unreadable" }];
}

function parseClaudeAssistantRecord(
  rec: ClaudeLooseRecord,
  timestamp: string | null,
  ctx: ParseLineContext,
): readonly ParsedLineEffect[] {
  const telemetry = extractAssistantTelemetry(rec);
  const telemetryEffects: readonly ParsedLineEffect[] =
    telemetry !== null ? [{ kind: "telemetry", update: telemetry }] : [];
  const content = rec.message?.["content"];
  if (Array.isArray(content)) {
    return [...telemetryEffects, ...parseClaudeAssistantArray(content, rec.isApiErrorMessage === true, timestamp, ctx)];
  }
  if (typeof content === "string" && content.length > 0) {
    const truncated = truncateConversationText(content, ctx);
    return [
      ...telemetryEffects,
      {
        kind: "append",
        block: ConversationBlockSchema.parse({
          kind: "assistant_reply", id: makeBlockId("cl_a", ctx.byteOffset, 0), sessionId: ctx.sessionId,
          timestamp, text: truncated.preview, isError: rec.isApiErrorMessage === true,
          truncated: truncated.truncated, outputId: truncated.outputId,
        }),
      },
    ];
  }
  return telemetryEffects.length > 0 ? telemetryEffects : [{ kind: "unreadable" }];
}

function parseClaudeTypedRecord(
  rec: ClaudeLooseRecord,
  timestamp: string | null,
  ctx: ParseLineContext,
): readonly ParsedLineEffect[] | null {
  switch (rec.type) {
    case "attachment":
      return parseClaudeAttachmentRecord(rec.attachment, timestamp, ctx);
    case "queue-operation":
      return parseClaudeQueueOperationRecord(rec.operation, rec.content, timestamp, ctx);
    case "system":
      return parseClaudeSystemRecord(rec, timestamp, ctx);
    case "user":
      return parseClaudeUserRecord(rec, timestamp, ctx);
    case "assistant":
      return parseClaudeAssistantRecord(rec, timestamp, ctx);
    default:
      return null;
  }
}

function parseClaudeRecord(
  rec: ClaudeLooseRecord,
  ctx: ParseLineContext,
): readonly ParsedLineEffect[] {
  if (rec.isSidechain === true || KNOWN_META_CLAUDE_TYPES.has(rec.type)) return [{ kind: "ignore" }];
  if (rec.isMeta === true) return parseClaudeMetaRecord(rec);
  if (rec.type === "ai-title") return parseClaudeAiTitleRecord(rec, ctx);
  const timestamp = normalizeIsoTimestamp(rec.timestamp);
  const typed = parseClaudeTypedRecord(rec, timestamp, ctx);
  if (typed !== null) return typed;
  ctx.onUnrecognizedRecord?.({
    category: "top_level_type",
    recordType: sanitizeRecordTypeToken(rec.type, ctx.homeDir),
  });
  return hasConversationMessageContent(rec) ? [{ kind: "unreadable" }] : [{ kind: "ignore" }];
}

async function resolveClaudeToolResultFile(
  ref: Extract<OutputSourceRef, { readonly kind: "claude_tool_result_file" }>,
  reader: FileSliceReaderPort,
  homeDir?: string,
): Promise<string | null> {
  if (reader.readSafeContainedFile === undefined) return null;
  const bytes = await reader.readSafeContainedFile(ref.filePath, ref.allowedRootDir, 2 * 1024 * 1024);
  return bytes !== null ? scrubHomePaths(bytes.toString("utf8"), homeDir) : null;
}

export function createClaudeConversationReader(): ProviderConversationReader {
  return {
    provider: "claude_code",
    parseLine(line: string, ctx: ParseLineContext): readonly ParsedLineEffect[] {
      const trimmed = line.trim();
      if (trimmed.length === 0) return [{ kind: "ignore" }];
      let parsed: ClaudeLooseRecord;
      try {
        parsed = parseJson(trimmed, LooseRecordSchema);
      } catch (err: unknown) {
        if (err instanceof Error) return [{ kind: "unreadable" }];
        throw err;
      }
      return parseClaudeRecord(parsed, ctx);
    },
    resolveFullOutput(
      ref: OutputSourceRef,
      reader: FileSliceReaderPort,
      homeDir?: string,
    ): Promise<string | null> {
      return ref.kind === "claude_tool_result_file"
        ? resolveClaudeToolResultFile(ref, reader, homeDir)
        : Promise.resolve(null);
    },
  };
}
