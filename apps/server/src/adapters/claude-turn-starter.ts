import { parseJson } from "@orca-board/contract";
import {
  extractClaudeOwnerTextFromContent,
  getClaudeRecordContent,
  isClaudeIgnoredMetaOrSidechain,
  isClaudeOwnerRecord,
} from "@orca-board/host-runtime";
import { isRoleMarkerOwnerMessage } from "@orca-board/leak-scan";
import { z } from "zod";
import { isClaudeHumanQueuedCommandAttachment } from "./claude-reader-queue.ts";

export type ClaudeTurnStarter = "human" | "background" | "relayed";

export interface ClaudeTurnStarterObservation {
  readonly starter: ClaudeTurnStarter;
  readonly inode: string;
  readonly byteOffset: number;
  readonly timestampMs?: number | null;
  readonly hasAssistantAfter?: boolean;
  readonly answeredHumanByteOffset?: number | null;
  readonly answeredHumanTimestampMs?: number | null;
  readonly answeredNonHumanByteOffset?: number | null;
  readonly lastNonHumanByteOffset?: number | null;
  /** Sorted, deduplicated timestamps (ms) of genuine human messages observed so far. */
  readonly humanTimestampsMs?: readonly number[];
  /** False when scanning stopped before reaching EOF (e.g. per-round cap or remote tail gap). */
  readonly scanComplete?: boolean;
  /** Monotonic ID assigned when the read that produced this observation started. */
  readonly readSeq?: number;
}

interface StarterMark {
  readonly byteOffset: number;
  readonly timestampMs: number | null;
}

export interface ClaudeTurnStarterCursor {
  readonly inode: string;
  /** Exact byte offset immediately after the last complete newline scanned. */
  readonly scannedOffset: number;
  /** True when skipping the remainder of an oversized line or a mid-line initial cut. */
  readonly skipUntilNewline: boolean;
  readonly lastStarter: (StarterMark & { readonly starter: ClaudeTurnStarter }) | null;
  readonly lastHuman: StarterMark | null;
  readonly lastNonHumanByteOffset: number | null;
  readonly answeredHuman: StarterMark | null;
  readonly answeredNonHumanByteOffset: number | null;
  /** Sorted, deduplicated timestamps (ms) of genuine human messages observed so far. */
  readonly humanTimestampsMs: readonly number[];
}

const CLAUDE_TASK_NOTIFICATION_PREFIX_RE = /^\s*<task-notification\b/iu;
const CLAUDE_USER_INTERRUPT_RE = /^\[Request interrupted by user(?:\s+for\s+tool\s+use)?\]$/iu;
const MAX_HUMAN_TIMESTAMPS = 512;
const HC_CLOSE_TAG = "</hc>";
const HC_OPEN_PREFIX = "<hc";

const TurnStarterRecordSchema = z.object({
  type: z.string().min(1),
  isMeta: z.boolean().optional().catch(undefined),
  isSidechain: z.boolean().optional().catch(undefined),
  isCompactSummary: z.boolean().optional().catch(undefined),
  timestamp: z.unknown().optional(),
  content: z.unknown().optional(),
  attachment: z.record(z.string(), z.unknown()).optional().catch(undefined),
  message: z.record(z.string(), z.unknown()).optional().catch(undefined),
});

const ContentItemSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
});

type TurnStarterRecord = z.infer<typeof TurnStarterRecordSchema>;

interface QuoteMissCache {
  doubleMissFrom: number;
  singleMissFrom: number;
}

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c || code === 0x0b;
}

function skipWhitespace(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && isAsciiWhitespace(text.charCodeAt(i))) i += 1;
  return i;
}

function findAttrClosingQuote(text: string, quote: '"' | "'", afterOpen: number, cache: QuoteMissCache): number {
  const missFrom = quote === '"' ? cache.doubleMissFrom : cache.singleMissFrom;
  if (afterOpen >= missFrom) return -1;
  const closedAt = text.indexOf(quote, afterOpen);
  if (closedAt === -1) {
    if (quote === '"') cache.doubleMissFrom = Math.min(cache.doubleMissFrom, afterOpen);
    else cache.singleMissFrom = Math.min(cache.singleMissFrom, afterOpen);
  }
  return closedAt;
}

function isTagNameTerminator(ch: string, code: number): boolean {
  return isAsciiWhitespace(code) || ch === "=" || ch === ">" || ch === "<";
}

function scanAttrValue(text: string, start: number, cache: QuoteMissCache): number {
  let pos = skipWhitespace(text, start);
  const first = text[pos];
  if (first === '"' || first === "'") {
    const closedAt = findAttrClosingQuote(text, first, pos + 1, cache);
    return closedAt === -1 ? -1 : closedAt + 1;
  }
  while (pos < text.length) {
    const ch = text[pos] ?? "";
    if (ch === ">") return pos;
    if (ch === "<") return -1;
    if (isAsciiWhitespace(text.charCodeAt(pos))) return pos;
    pos += 1;
  }
  return -1;
}

function scanTagAttrName(text: string, pos: number): { readonly name: string; readonly next: number } {
  let end = pos;
  while (end < text.length && !isTagNameTerminator(text[end] ?? "", text.charCodeAt(end))) end += 1;
  return { name: text.slice(pos, end).toLowerCase(), next: end };
}

function scanNextTagAttribute(
  text: string,
  pos: number,
  cache: QuoteMissCache,
): { readonly next: number; readonly isFrom: boolean } | null {
  const { name, next: afterName } = scanTagAttrName(text, pos);
  if (afterName === pos) return { next: pos + 1, isFrom: false };
  const eqPos = skipWhitespace(text, afterName);
  if (text[eqPos] !== "=") return { next: eqPos, isFrom: false };
  const afterValue = scanAttrValue(text, eqPos + 1, cache);
  return afterValue === -1 ? null : { next: afterValue, isFrom: name === "from" };
}

/**
 * Linear, non-backtracking parser for a `<hc>` or `<hc ...>` opening tag at `start`.
 * Rejects unclosed quotes or nested `<` outside quotes so malformed text cannot stall
 * the event loop or swallow a later `</hc>`.
 */
function scanHcOpenTag(
  text: string,
  start: number,
  cache: QuoteMissCache,
): { readonly end: number; readonly hasFrom: boolean } | null {
  if (text.slice(start, start + HC_OPEN_PREFIX.length).toLowerCase() !== HC_OPEN_PREFIX) return null;
  let pos = start + HC_OPEN_PREFIX.length;
  const afterPrefix = text[pos];
  if (afterPrefix === ">") return { end: pos + 1, hasFrom: false };
  if (afterPrefix === undefined || !isAsciiWhitespace(text.charCodeAt(pos))) return null;

  let hasFrom = false;
  while (pos < text.length) {
    pos = skipWhitespace(text, pos);
    const ch = text[pos];
    if (ch === undefined || ch === "<") return null;
    if (ch === ">") return { end: pos + 1, hasFrom };
    const attr = scanNextTagAttribute(text, pos, cache);
    if (attr === null) return null;
    if (attr.isFrom) hasFrom = true;
    pos = attr.next;
  }
  return null;
}

function consumeSingleHcFromEnvelope(text: string, start: number, cache: QuoteMissCache): number | null {
  const open = scanHcOpenTag(text, start, cache);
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
    const nestedOpen = scanHcOpenTag(text, lt, cache);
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
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  const cache: QuoteMissCache = { doubleMissFrom: trimmed.length, singleMissFrom: trimmed.length };
  let cursor = 0;
  let matchedAny = false;
  while (cursor < trimmed.length) {
    const after = consumeSingleHcFromEnvelope(trimmed, cursor, cache);
    if (after === null) return false;
    matchedAny = true;
    cursor = skipWhitespace(trimmed, after);
  }
  return matchedAny;
}

function hasTaskNotificationWrapper(content: unknown): boolean {
  if (typeof content === "string") {
    return CLAUDE_TASK_NOTIFICATION_PREFIX_RE.test(content);
  }
  if (!Array.isArray(content)) return false;
  for (const rawItem of content) {
    const parsed = ContentItemSchema.safeParse(rawItem);
    if (
      parsed.success &&
      parsed.data.type === "text" &&
      parsed.data.text !== undefined &&
      CLAUDE_TASK_NOTIFICATION_PREFIX_RE.test(parsed.data.text)
    ) {
      return true;
    }
  }
  return false;
}

function isImageOnlyHumanContent(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  let hasImage = false;
  for (const rawItem of content) {
    const parsed = ContentItemSchema.safeParse(rawItem);
    if (!parsed.success) continue;
    if (parsed.data.type === "tool_result") return false;
    if (parsed.data.type === "image") hasImage = true;
  }
  return hasImage;
}

function isClaudeUserInterruptMessage(text: string): boolean {
  return CLAUDE_USER_INTERRUPT_RE.test(text.trim());
}

function classifyClaudeMessageContent(content: unknown): ClaudeTurnStarter | null {
  const extracted = extractClaudeOwnerTextFromContent(content);
  if (extracted !== null) {
    if (isHcFromEnvelopeMessage(extracted) || isRoleMarkerOwnerMessage(extracted)) {
      return "relayed";
    }
    if (isClaudeUserInterruptMessage(extracted)) {
      return null;
    }
    return "human";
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

function parseRecordTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : null;
  if (typeof raw === "string" && raw.length > 0) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  return null;
}

function classifyTurnStarterLine(
  line: Buffer,
): { readonly kind: "starter"; readonly starter: ClaudeTurnStarter; readonly timestampMs: number | null } | { readonly kind: "assistant" } | null {
  const trimmed = line.toString("utf8").trim();
  if (!trimmed.startsWith("{")) return null;
  const parsed = tryParseTurnStarterRecord(trimmed);
  if (parsed === null) return null;
  if (parsed.type === "assistant" && !isClaudeIgnoredMetaOrSidechain(parsed)) {
    return { kind: "assistant" };
  }
  const starter = classifyClaudeTurnStarterRecord(parsed);
  if (starter === null) return null;
  const outerTs = parseRecordTimestampMs(parsed.timestamp);
  const timestampMs =
    outerTs ?? (parsed.type === "attachment" ? parseRecordTimestampMs(parsed.attachment?.["timestamp"]) : null);
  return { kind: "starter", starter, timestampMs };
}

function insertTimestampSorted(existing: readonly number[], ts: number): readonly number[] {
  const last = existing[existing.length - 1];
  if (last === undefined || ts > last) {
    const next = [...existing, ts];
    return next.length > MAX_HUMAN_TIMESTAMPS ? next.slice(next.length - MAX_HUMAN_TIMESTAMPS) : next;
  }
  if (existing.includes(ts)) return existing;
  const next = [...existing, ts].sort((a, b) => a - b);
  return next.length > MAX_HUMAN_TIMESTAMPS ? next.slice(next.length - MAX_HUMAN_TIMESTAMPS) : next;
}

export function createEmptyTurnStarterCursor(
  inode: string,
  scannedOffset = 0,
  skipUntilNewline = false,
): ClaudeTurnStarterCursor {
  return {
    inode,
    scannedOffset,
    skipUntilNewline,
    lastStarter: null,
    lastHuman: null,
    lastNonHumanByteOffset: null,
    answeredHuman: null,
    answeredNonHumanByteOffset: null,
    humanTimestampsMs: [],
  };
}

function applyLineToCursorState(
  cursor: ClaudeTurnStarterCursor,
  line: Buffer,
  lineByteOffset: number,
): ClaudeTurnStarterCursor {
  const classified = classifyTurnStarterLine(line);
  if (classified === null) return cursor;
  if (classified.kind === "assistant") {
    return {
      ...cursor,
      answeredHuman: cursor.lastHuman ?? cursor.answeredHuman,
      answeredNonHumanByteOffset: cursor.lastNonHumanByteOffset ?? cursor.answeredNonHumanByteOffset,
    };
  }
  const lastStarter = {
    starter: classified.starter,
    byteOffset: lineByteOffset,
    timestampMs: classified.timestampMs,
  };
  if (classified.starter === "human") {
    const humanTimestampsMs =
      classified.timestampMs !== null
        ? insertTimestampSorted(cursor.humanTimestampsMs, classified.timestampMs)
        : cursor.humanTimestampsMs;
    return {
      ...cursor,
      lastStarter,
      lastHuman: { byteOffset: lineByteOffset, timestampMs: classified.timestampMs },
      humanTimestampsMs,
    };
  }
  return { ...cursor, lastStarter, lastNonHumanByteOffset: lineByteOffset };
}

/**
 * Advances a Claude Code turn-starter scan cursor forward over a byte slice
 * whose exact file starting offset is `chunkOffset`. Only newline-terminated
 * lines are consumed; any trailing partial line at EOF is left for the next read.
 */
export function advanceTurnStarterCursor(
  cursor: ClaudeTurnStarterCursor,
  chunk: Buffer,
  chunkOffset: number,
): ClaudeTurnStarterCursor {
  let pos = 0;
  let state = cursor;
  if (state.skipUntilNewline) {
    const nl = chunk.indexOf(0x0a, 0);
    if (nl === -1) {
      return { ...state, scannedOffset: chunkOffset + chunk.length, skipUntilNewline: true };
    }
    pos = nl + 1;
    state = { ...state, skipUntilNewline: false };
  }

  while (pos < chunk.length) {
    const nl = chunk.indexOf(0x0a, pos);
    if (nl === -1) break;
    if (nl > pos) {
      state = applyLineToCursorState(state, chunk.subarray(pos, nl), chunkOffset + pos);
    }
    pos = nl + 1;
  }

  return { ...state, scannedOffset: chunkOffset + pos, skipUntilNewline: false };
}

export function observationFromTurnStarterCursor(
  cursor: ClaudeTurnStarterCursor | null,
  options?: { readonly scanComplete?: boolean },
): ClaudeTurnStarterObservation | null {
  if (cursor === null || cursor.lastStarter === null) return null;
  const hasAssistantAfter =
    cursor.lastStarter.starter === "human"
      ? cursor.answeredHuman?.byteOffset === cursor.lastStarter.byteOffset
      : cursor.answeredNonHumanByteOffset === cursor.lastStarter.byteOffset;
  return {
    starter: cursor.lastStarter.starter,
    inode: cursor.inode,
    byteOffset: cursor.lastStarter.byteOffset,
    ...(cursor.lastStarter.timestampMs !== null ? { timestampMs: cursor.lastStarter.timestampMs } : {}),
    hasAssistantAfter,
    answeredHumanByteOffset: cursor.answeredHuman?.byteOffset ?? null,
    answeredHumanTimestampMs: cursor.answeredHuman?.timestampMs ?? null,
    answeredNonHumanByteOffset: cursor.answeredNonHumanByteOffset,
    lastNonHumanByteOffset: cursor.lastNonHumanByteOffset,
    humanTimestampsMs: cursor.humanTimestampsMs,
    ...(options?.scanComplete !== undefined ? { scanComplete: options.scanComplete } : {}),
  };
}
