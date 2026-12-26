import { parseJson } from "@orca-board/contract";
import {
  extractClaudeConversationOwnerFromContent,
  getClaudeRecordContent,
  isClaudeIgnoredMetaOrSidechain,
  isClaudeOwnerRecord,
} from "@orca-board/host-runtime";
import { z } from "zod";
import { isClaudeHumanQueuedCommandAttachment } from "./claude-reader-queue.ts";

export type ClaudeTurnStarter = "human" | "background" | "relayed";

export interface ClaudeTurnStarterObservation {
  readonly starter: ClaudeTurnStarter;
  readonly inode: string;
  readonly byteOffset: number;
}

const CLAUDE_TASK_NOTIFICATION_PREFIX_RE = /^\s*<task-notification\b/iu;
const HC_OPEN_PREFIX = "<hc";
const HC_CLOSE_TAG = "</hc>";
const HC_FROM_ATTR_RE = /\sfrom\s*=/iu;
const WHITESPACE_RE = /\s/u;

const TurnStarterRecordSchema = z.object({
  type: z.string().min(1),
  isMeta: z.boolean().optional().catch(undefined),
  isSidechain: z.boolean().optional().catch(undefined),
  isCompactSummary: z.boolean().optional().catch(undefined),
  content: z.unknown().optional(),
  attachment: z.record(z.string(), z.unknown()).optional().catch(undefined),
  message: z.record(z.string(), z.unknown()).optional().catch(undefined),
});

type TurnStarterRecord = z.infer<typeof TurnStarterRecordSchema>;

function isAttrQuoteStart(text: string, quotePos: number, minPos: number): boolean {
  for (let pos = quotePos - 1; pos >= minPos; pos -= 1) {
    const ch = text[pos] ?? "";
    if (!WHITESPACE_RE.test(ch)) return ch === "=";
  }
  return false;
}

function findHcOpenTagEnd(text: string, start: number): { readonly end: number; readonly hasFrom: boolean } | null {
  const afterStart = start + HC_OPEN_PREFIX.length;
  if (text.slice(start, afterStart).toLowerCase() !== HC_OPEN_PREFIX) return null;
  const afterPrefix = text[afterStart];
  if (afterPrefix === ">") return { end: afterStart + 1, hasFrom: false };
  if (afterPrefix === undefined || !WHITESPACE_RE.test(afterPrefix)) return null;

  let quote: '"' | "'" | null = null;
  for (let i = afterStart + 1; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if ((ch === '"' || ch === "'") && isAttrQuoteStart(text, i, afterStart)) {
      quote = ch;
    } else if (ch === ">") {
      const attrs = text.slice(afterStart, i);
      return { end: i + 1, hasFrom: HC_FROM_ATTR_RE.test(attrs) };
    }
  }
  return null;
}

function consumeSingleHcFromEnvelope(text: string, start: number): number | null {
  const open = findHcOpenTagEnd(text, start);
  if (open === null || !open.hasFrom) return null;
  let depth = 1;
  let cursor = open.end;
  while (cursor < text.length && depth > 0) {
    const lt = text.indexOf("<", cursor);
    if (lt === -1) return text.length;
    if (text.slice(lt, lt + HC_CLOSE_TAG.length).toLowerCase() === HC_CLOSE_TAG) {
      depth -= 1;
      cursor = lt + HC_CLOSE_TAG.length;
      continue;
    }
    const nestedOpen = findHcOpenTagEnd(text, lt);
    if (nestedOpen !== null) {
      depth += 1;
      cursor = nestedOpen.end;
      continue;
    }
    cursor = lt + 1;
  }
  return depth > 0 ? text.length : cursor;
}

/**
 * True when the entire trimmed text consists of one or more `<hc from=...>`
 * transport envelopes (closed or unclosed), matching terminal-relayed AI messages.
 */
export function isHcFromEnvelopeMessage(text: string): boolean {
  let rest = text.trim();
  if (rest.length === 0) return false;
  let matchedAny = false;
  while (rest.length > 0) {
    const after = consumeSingleHcFromEnvelope(rest, 0);
    if (after === null) return false;
    matchedAny = true;
    rest = rest.slice(after).trimStart();
  }
  return matchedAny;
}

function hasTaskNotificationWrapper(content: unknown): boolean {
  if (typeof content === "string") {
    return CLAUDE_TASK_NOTIFICATION_PREFIX_RE.test(content);
  }
  if (!Array.isArray(content)) return false;
  for (const item of content) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    if (
      "type" in item &&
      item.type === "text" &&
      "text" in item &&
      typeof item.text === "string" &&
      CLAUDE_TASK_NOTIFICATION_PREFIX_RE.test(item.text)
    ) {
      return true;
    }
  }
  return false;
}

function isImageOnlyHumanContent(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  let hasImage = false;
  for (const item of content) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    if (!("type" in item)) continue;
    if (item.type === "tool_result") return false;
    if (item.type === "image") hasImage = true;
  }
  return hasImage;
}

function classifyClaudeMessageContent(content: unknown): ClaudeTurnStarter | null {
  const extracted = extractClaudeConversationOwnerFromContent(content);
  if (extracted !== null) {
    return isHcFromEnvelopeMessage(extracted.text) ? "relayed" : "human";
  }
  if (hasTaskNotificationWrapper(content)) {
    return "background";
  }
  if (isImageOnlyHumanContent(content)) {
    return "human";
  }
  return null;
}

export function classifyClaudeTurnStarterRecord(rec: TurnStarterRecord): ClaudeTurnStarter | null {
  if (isClaudeIgnoredMetaOrSidechain(rec)) return null;
  if (rec.type === "user") {
    if (rec.isCompactSummary === true || !isClaudeOwnerRecord(rec)) return null;
    return classifyClaudeMessageContent(getClaudeRecordContent(rec));
  }
  if (rec.type === "attachment") {
    const att = rec.attachment;
    if (att === undefined || att["type"] !== "queued_command") return null;
    if (!isClaudeHumanQueuedCommandAttachment(att)) return "background";
    return classifyClaudeMessageContent(att["prompt"]);
  }
  return null;
}

function tryParseTurnStarterRecord(trimmed: string): TurnStarterRecord | null {
  try {
    return parseJson(trimmed, TurnStarterRecordSchema);
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

/**
 * Scans a raw tail buffer of a Claude Code JSONL transcript from the end backwards
 * and returns the most recent turn-starting record with its exact file byte offset.
 */
export function extractLastTurnStarterFromTail(
  tail: Buffer,
  meta: { readonly inode: string; readonly sizeBytes: number },
): ClaudeTurnStarterObservation | null {
  const tailStartOffset = Math.max(0, meta.sizeBytes - tail.length);
  const isTruncatedHead = tailStartOffset > 0;
  let lineEnd = tail.length;
  while (lineEnd > 0) {
    const nl = tail.lastIndexOf(0x0a, lineEnd - 1);
    const lineStart = nl === -1 ? 0 : nl + 1;
    if (isTruncatedHead && lineStart === 0) break;
    if (lineEnd > lineStart) {
      const trimmed = tail.subarray(lineStart, lineEnd).toString("utf8").trim();
      if (trimmed.startsWith("{")) {
        const parsed = tryParseTurnStarterRecord(trimmed);
        if (parsed !== null) {
          const starter = classifyClaudeTurnStarterRecord(parsed);
          if (starter !== null) {
            return { starter, inode: meta.inode, byteOffset: tailStartOffset + lineStart };
          }
        }
      }
    }
    lineEnd = nl;
  }
  return null;
}
