import { CONVERSATION_TEXT_PREVIEW_MAX_CHARS } from "@orca-board/contract";
import { extractClaudeQueuedHumanText } from "@orca-board/host-runtime";
import { z } from "zod";
import {
  makeBlockId,
  normalizeIsoTimestamp,
  sanitizeRecordTypeToken,
} from "./block-sanitizer.ts";
import {
  extractTextFromClaudeContent,
  parseClaudeUserArray,
  parseClaudeUserString,
} from "./claude-reader-blocks.ts";
import type { ParseLineContext, ParsedLineEffect } from "./conversation-types.ts";
import { scrubHomePaths, truncateUtf16Safe } from "./path-scrubber.ts";

const KNOWN_IGNORED_CLAUDE_ATTACHMENT_TYPES: ReadonlySet<string> = new Set([
  "environment",
  "model",
  "deferred_tools_delta",
  "agent_listing_delta",
  "mcp_instructions_delta",
  "skill_listing",
  "command_permissions",
  "hook_additional_context",
  "instructions",
  "session_context",
  "date",
  "credential_org",
  "prompt_snapshot",
]);

const ClaudeOriginSchema = z.object({
  kind: z.string(),
});

function readTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function hasClaudeHumanOrigin(origin: unknown): boolean {
  const parsedOrigin = ClaudeOriginSchema.safeParse(origin);
  return parsedOrigin.success && parsedOrigin.data.kind === "human";
}

export function isClaudeHumanQueuedCommandAttachment(
  att: Readonly<Record<string, unknown>>,
): boolean {
  if (!hasClaudeHumanOrigin(att["origin"])) {
    return false;
  }
  return att["commandMode"] !== "task-notification";
}

function parseClaudeQueuedCommandAttachment(
  att: Readonly<Record<string, unknown>>,
  timestamp: string | null,
  ctx: ParseLineContext,
): readonly ParsedLineEffect[] {
  if (!isClaudeHumanQueuedCommandAttachment(att)) {
    return [{ kind: "ignore" }];
  }
  const effectiveTs = timestamp ?? normalizeIsoTimestamp(att["timestamp"]);
  const prompt = att["prompt"];
  if (typeof prompt === "string") {
    return parseClaudeUserString(prompt, effectiveTs, ctx);
  }
  if (Array.isArray(prompt)) {
    return parseClaudeUserArray(prompt, effectiveTs, ctx);
  }
  return [{ kind: "ignore" }];
}

export function parseClaudeAttachmentRecord(
  attachment: Readonly<Record<string, unknown>> | undefined,
  timestamp: string | null,
  ctx: ParseLineContext,
): readonly ParsedLineEffect[] {
  const attType = readTrimmedString(attachment?.["type"]);
  if (attachment === undefined || attType === null) {
    ctx.onUnrecognizedRecord?.({
      category: "attachment_type",
      recordType: "attachment",
      subType: "missing",
    });
    return [{ kind: "ignore" }];
  }
  if (attType === "queued_command") {
    return parseClaudeQueuedCommandAttachment(attachment, timestamp, ctx);
  }
  if (KNOWN_IGNORED_CLAUDE_ATTACHMENT_TYPES.has(attType)) {
    return [{ kind: "ignore" }];
  }
  ctx.onUnrecognizedRecord?.({
    category: "attachment_type",
    recordType: "attachment",
    subType: sanitizeRecordTypeToken(attType, ctx.homeDir),
  });
  return [{ kind: "ignore" }];
}

function parseQueueEnqueueContent(
  content: unknown,
  timestamp: string | null,
  ctx: ParseLineContext,
): readonly ParsedLineEffect[] {
  const id = makeBlockId("cl_q", ctx.byteOffset, 0);
  const humanText = extractClaudeQueuedHumanText(content);
  if (humanText !== null) {
    const scrubbed = truncateUtf16Safe(
      scrubHomePaths(humanText, ctx.homeDir),
      CONVERSATION_TEXT_PREVIEW_MAX_CHARS,
    );
    if (scrubbed.length > 0) {
      return [{
        kind: "queue_enqueue",
        id,
        isHuman: true,
        text: scrubbed,
        rawOwnerText: humanText,
        timestamp,
      }];
    }
  }
  return [{
    kind: "queue_enqueue",
    id,
    isHuman: false,
    rawMatchText: extractTextFromClaudeContent(content).trim(),
    timestamp,
  }];
}

function parseQueueRemovalContent(
  effectKind: "queue_remove" | "queue_dequeue",
  content: unknown,
): readonly ParsedLineEffect[] {
  if (content === undefined || content === null) {
    return [{ kind: effectKind }];
  }
  const targetText = extractClaudeQueuedHumanText(content);
  if (targetText !== null) {
    return [{ kind: effectKind, rawMatchText: targetText, isHumanMatch: true }];
  }
  return [{
    kind: effectKind,
    rawMatchText: extractTextFromClaudeContent(content).trim(),
    isHumanMatch: false,
  }];
}

export function parseClaudeQueueOperationRecord(
  rawOperation: unknown,
  content: unknown,
  timestamp: string | null,
  ctx: ParseLineContext,
): readonly ParsedLineEffect[] {
  const op = readTrimmedString(rawOperation);
  if (op === "enqueue") {
    return parseQueueEnqueueContent(content, timestamp, ctx);
  }
  if (op === "remove") {
    return parseQueueRemovalContent("queue_remove", content);
  }
  if (op === "dequeue") {
    return parseQueueRemovalContent("queue_dequeue", content);
  }
  if (op === "popAll") {
    return [{ kind: "queue_clear" }];
  }
  ctx.onUnrecognizedRecord?.({
    category: "queue_operation",
    recordType: "queue-operation",
    subType: sanitizeRecordTypeToken(op ?? "missing", ctx.homeDir),
  });
  return [{ kind: "ignore" }];
}
