import { parseJson } from "@orca-board/contract";
import {
  extractAgyOwnerMessageFromStep,
  extractClaudeOwnerMessageFromRecord,
} from "@orca-board/host-runtime";
import { z } from "zod";

export type OwnerQuoteConversationFormat = "claude_code" | "agy";

export const OWNER_QUOTE_ROLE_MARKER = "[orca-board:role]";
const HC_OPEN_PREFIX = "<hc";
const HC_CLOSE_TAG = "</hc>";
const WHITESPACE_RE = /\s/u;

interface TextRange {
  readonly start: number;
  readonly end: number;
}

export interface ExtractedConversationLine {
  readonly ownerMessage: string | null;
  readonly rawOwnerMessage: string | null;
  readonly timestampMs: number | null;
  readonly sessionId: string | null;
  readonly cwd: string | null;
}

const ClaudeConversationRecordSchema = z.object({
  type: z.string().min(1),
  isMeta: z.boolean().optional(),
  isSidechain: z.boolean().optional(),
  isCompactSummary: z.boolean().optional(),
  timestamp: z.unknown().optional(),
  sessionId: z.string().optional(),
  cwd: z.string().optional(),
  operation: z.unknown().optional().catch(undefined),
  content: z.unknown().optional(),
  attachment: z.record(z.string(), z.unknown()).optional().catch(undefined),
  message: z.record(z.string(), z.unknown()).optional(),
});

const AgyConversationStepSchema = z.object({
  type: z.string().min(1),
  created_at: z.unknown().optional(),
  content: z.string().optional(),
});

function parseLineQuietly<T>(line: string, schema: z.ZodType<T>): T | null {
  try {
    return parseJson(line, schema);
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? Math.trunc(raw) : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function nonEmptyStringOrNull(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  return raw.length > 0 ? raw : null;
}

function isAttrQuoteStart(text: string, quotePos: number, minPos: number): boolean {
  for (let pos = quotePos - 1; pos >= minPos; pos -= 1) {
    const ch = text[pos] ?? "";
    if (!WHITESPACE_RE.test(ch)) return ch === "=";
  }
  return false;
}

/**
 * Returns the exclusive end index of a `<hc>` or `<hc ...>` opening tag
 * at `start`, or `-1` when `start` does not begin a valid `<hc>` tag.
 */
function findHcOpenTagEnd(text: string, start: number): number {
  const afterStart = start + HC_OPEN_PREFIX.length;
  if (text.slice(start, afterStart).toLowerCase() !== HC_OPEN_PREFIX) return -1;
  const afterPrefix = text[afterStart];
  if (afterPrefix === ">") return afterStart + 1;
  if (afterPrefix === undefined || !WHITESPACE_RE.test(afterPrefix)) return -1;

  let quote: '"' | "'" | null = null;
  for (let i = afterStart + 1; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if ((ch === '"' || ch === "'") && isAttrQuoteStart(text, i, afterStart)) {
      quote = ch;
    } else if (ch === ">") {
      return i + 1;
    }
  }
  return -1;
}

function pushPairedHcRange(ranges: TextRange[], start: number, end: number): void {
  while (ranges.length > 0 && (ranges[ranges.length - 1]?.start ?? -1) >= start) {
    ranges.pop();
  }
  ranges.push({ start, end });
}

function collectPairedHcRanges(text: string): readonly TextRange[] {
  const openStarts: number[] = [];
  const ranges: TextRange[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const lt = text.indexOf("<", cursor);
    if (lt === -1) break;
    if (text.slice(lt, lt + HC_CLOSE_TAG.length).toLowerCase() === HC_CLOSE_TAG) {
      const openStart = openStarts.pop();
      if (openStart !== undefined) {
        pushPairedHcRange(ranges, openStart, lt + HC_CLOSE_TAG.length);
      }
      cursor = lt + HC_CLOSE_TAG.length;
      continue;
    }
    const openEnd = findHcOpenTagEnd(text, lt);
    if (openEnd !== -1) {
      openStarts.push(lt);
      cursor = openEnd;
      continue;
    }
    cursor = lt + 1;
  }
  return ranges;
}

function needsBoundarySpace(text: string, range: TextRange, prevPart: string | undefined): boolean {
  if (prevPart !== undefined && WHITESPACE_RE.test(prevPart.slice(-1))) return false;
  const prev = range.start > 0 ? (text[range.start - 1] ?? "") : "";
  const next = range.end < text.length ? (text[range.end] ?? "") : "";
  return prev.length > 0 && next.length > 0 && !WHITESPACE_RE.test(prev) && !WHITESPACE_RE.test(next);
}

function stripPairedHcWrappers(text: string): string {
  const ranges = collectPairedHcRanges(text);
  if (ranges.length === 0) return text;
  const parts: string[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) {
      parts.push(text.slice(cursor, range.start));
    }
    if (needsBoundarySpace(text, range, parts[parts.length - 1])) {
      parts.push(" ");
    }
    cursor = range.end;
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts.join("");
}

function normalizeOwnerQuoteText(rawText: string | null): string | null {
  if (rawText === null) return null;
  const stripped = stripPairedHcWrappers(rawText).trim();
  return stripped.length > 0 ? stripped : null;
}

/**
 * Reports whether the first owner-authored message of a conversation begins
 * with the `[orca-board:role]` marker after stripping leading whitespace and
 * any leading `<hc ...>` transport wrapper tag.
 */
export function isRoleMarkerOwnerMessage(message: string): boolean {
  let rest = message.trimStart();
  for (let openEnd = findHcOpenTagEnd(rest, 0); openEnd !== -1; openEnd = findHcOpenTagEnd(rest, 0)) {
    rest = rest.slice(openEnd).trimStart();
  }
  return rest.startsWith(OWNER_QUOTE_ROLE_MARKER);
}

/**
 * Extracts owner-authored message text plus per-record timestamp, session ID,
 * and working directory metadata from a single Claude Code or agy JSONL line.
 * Paired `<hc ...>...</hc>` transport wrappers are stripped from `ownerMessage`,
 * while `rawOwnerMessage` preserves the pre-strip text for role-marker checks.
 */
export function extractConversationLineDetails(
  format: OwnerQuoteConversationFormat,
  line: string,
): ExtractedConversationLine | null {
  switch (format) {
    case "claude_code": {
      const rec = parseLineQuietly(line, ClaudeConversationRecordSchema);
      if (rec === null) return null;
      const rawOwnerMessage = extractClaudeOwnerMessageFromRecord(rec);
      const outerTimestampMs = parseTimestampMs(rec.timestamp);
      const timestampMs =
        outerTimestampMs ??
        (rec.type === "attachment" ? parseTimestampMs(rec.attachment?.["timestamp"]) : null);
      return {
        ownerMessage: normalizeOwnerQuoteText(rawOwnerMessage),
        rawOwnerMessage,
        timestampMs,
        sessionId: nonEmptyStringOrNull(rec.sessionId),
        cwd: nonEmptyStringOrNull(rec.cwd),
      };
    }
    case "agy": {
      const step = parseLineQuietly(line, AgyConversationStepSchema);
      if (step === null) return null;
      const rawOwnerMessage = extractAgyOwnerMessageFromStep(step);
      return {
        ownerMessage: normalizeOwnerQuoteText(rawOwnerMessage),
        rawOwnerMessage,
        timestampMs: parseTimestampMs(step.created_at),
        sessionId: null,
        cwd: null,
      };
    }
  }
}

export function extractOwnerMessageFromLine(
  format: OwnerQuoteConversationFormat,
  line: string,
): string | null {
  return extractConversationLineDetails(format, line)?.ownerMessage ?? null;
}

/**
 * Extracts owner-authored messages from a single Claude Code or agy JSONL
 * conversation transcript without requiring backend storage or remote readers.
 */
export function extractOwnerMessagesFromConversation(
  format: OwnerQuoteConversationFormat,
  content: string,
): readonly string[] {
  const messages: string[] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const extracted = extractOwnerMessageFromLine(format, trimmed);
    if (extracted !== null) {
      messages.push(extracted);
    }
  }
  return messages;
}
