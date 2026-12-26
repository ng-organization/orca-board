import { parseJson } from "@orca-board/contract";
import {
  extractClaudeConversationOwnerFromContent,
  extractClaudeOwnerTextFromContent,
} from "@orca-board/host-runtime";
import { z } from "zod";
import type { FileRangeResult, FileSliceReaderPort } from "./local-file-slice-reader.ts";

export type TurnStarter = "human" | "background" | "unknown";

export const LOCAL_TURN_STARTER_MAX_BYTES = 2 * 1024 * 1024;
const TURN_STARTER_CHUNK_BYTES = 256 * 1024;
const HC_OPEN_PREFIX = "<hc";
const HC_CLOSE_TAG = "</hc>";
const ROLE_MARKER = "[orca-board:role]";
const TASK_NOTIFICATION_PREFIX_RE = /^\s*<task-notification\b/iu;
const LOCAL_COMMAND_OUTPUT_RE = /^\s*<local-command-(?:stdout|stderr|caveat)\b[^>]*>[\s\S]*<\/local-command-(?:stdout|stderr|caveat)>\s*$/iu;
const INTERRUPTED_TEXTS: ReadonlySet<string> = new Set([
  "[Request interrupted by user]",
  "[Request interrupted by user for tool use]",
]);
const RawRecordSchema = z.record(z.string(), z.unknown());

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c || code === 0x0b;
}

function skipWhitespace(text: string, start: number): number {
  let i = start;
  while (i < text.length && isAsciiWhitespace(text.charCodeAt(i))) i += 1;
  return i;
}

function isAttrNameChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    ch === "-" ||
    ch === "_"
  );
}

interface HcOpenTagScan {
  readonly end: number;
  readonly hasFrom: boolean;
}

function skipAttrValue(text: string, start: number): number | "unclosed" {
  const i = skipWhitespace(text, start);
  if (i >= text.length) return "unclosed";
  const ch = text[i];
  if (ch === '"' || ch === "'") {
    const closeQuote = text.indexOf(ch, i + 1);
    return closeQuote === -1 ? "unclosed" : closeQuote + 1;
  }
  let end = i;
  while (end < text.length && text[end] !== ">" && !isAsciiWhitespace(text.charCodeAt(end))) end += 1;
  return end;
}

function scanTagAttr(text: string, start: number): { readonly next: number; readonly isFrom: boolean } | "unclosed" {
  let i = start;
  while (i < text.length && isAttrNameChar(text[i] ?? "")) i += 1;
  if (i === start) return { next: i + 1, isFrom: false };
  const name = text.slice(start, i).toLowerCase();
  i = skipWhitespace(text, i);
  if (i >= text.length) return "unclosed";
  if (text[i] !== "=") return { next: i, isFrom: false };
  const next = skipAttrValue(text, i + 1);
  return next === "unclosed" ? "unclosed" : { next, isFrom: name === "from" };
}

function scanHcOpenTag(text: string, start: number): HcOpenTagScan | "unclosed" | null {
  if (text.length - start < 4) return null;
  if (text.slice(start, start + HC_OPEN_PREFIX.length).toLowerCase() !== HC_OPEN_PREFIX) return null;
  const afterPrefix = text[start + HC_OPEN_PREFIX.length];
  if (afterPrefix === undefined) return null;
  if (afterPrefix === ">") return { end: start + HC_OPEN_PREFIX.length + 1, hasFrom: false };
  if (!isAsciiWhitespace(afterPrefix.charCodeAt(0))) return null;

  let i = start + HC_OPEN_PREFIX.length;
  let hasFrom = false;
  while (i < text.length) {
    i = skipWhitespace(text, i);
    if (i >= text.length) return "unclosed";
    if (text[i] === ">") return { end: i + 1, hasFrom };
    const attr = scanTagAttr(text, i);
    if (attr === "unclosed") return "unclosed";
    if (attr.isFrom) hasFrom = true;
    i = attr.next;
  }
  return "unclosed";
}

function isHcCloseAt(text: string, start: number): boolean {
  return text.slice(start, start + HC_CLOSE_TAG.length).toLowerCase() === HC_CLOSE_TAG;
}

function findMatchingHcClose(text: string, start: number): number {
  let cursor = start;
  let depth = 1;
  while (depth > 0) {
    const lt = text.indexOf("<", cursor);
    if (lt === -1) return -1;
    if (isHcCloseAt(text, lt)) {
      depth -= 1;
      cursor = lt + HC_CLOSE_TAG.length;
      continue;
    }
    const nested = scanHcOpenTag(text, lt);
    if (nested === "unclosed") return -1;
    if (nested !== null) {
      depth += 1;
      cursor = nested.end;
      continue;
    }
    cursor = lt + 1;
  }
  return cursor;
}

export function isHcFromEnvelopeMessage(text: string): boolean {
  let pos = skipWhitespace(text, 0);
  if (pos >= text.length) return false;
  let matchedAny = false;
  while (pos < text.length) {
    const open = scanHcOpenTag(text, pos);
    if (open === null || open === "unclosed" || !open.hasFrom) return false;
    const closeEnd = findMatchingHcClose(text, open.end);
    if (closeEnd === -1) return false;
    matchedAny = true;
    pos = skipWhitespace(text, closeEnd);
  }
  return matchedAny;
}

function getRecordContent(rec: Readonly<Record<string, unknown>>): unknown {
  const message = rec["message"];
  if (isRecord(message) && "content" in message) return message["content"];
  return rec["content"];
}

function collectTextBlocks(content: unknown): readonly string[] | null {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return null;
  const out: string[] = [];
  for (const item of content) {
    if (isRecord(item) && item["type"] === "text" && typeof item["text"] === "string") {
      out.push(item["text"]);
    }
  }
  return out;
}

function hasImageBlock(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((item) => isRecord(item) && item["type"] === "image");
}

function isToolResultOnly(content: unknown): boolean {
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every((item) => isRecord(item) && item["type"] === "tool_result");
}

function isTaskNotificationContent(content: unknown): boolean {
  const texts = collectTextBlocks(content);
  if (texts === null || texts.length === 0) return false;
  return texts.some((text) => TASK_NOTIFICATION_PREFIX_RE.test(text));
}

function isCompactCommandContent(content: unknown): boolean {
  const extracted = extractClaudeConversationOwnerFromContent(content);
  if (extracted === null || !extracted.isSlashCommand) return false;
  const firstToken = extracted.text.trimStart().split(/\s+/u, 1)[0] ?? "";
  return firstToken.toLowerCase() === "/compact";
}

function isInterruptedContent(content: unknown): boolean {
  if (hasImageBlock(content)) return false;
  const texts = collectTextBlocks(content);
  if (texts === null || texts.length === 0) return false;
  return texts.every((text) => INTERRUPTED_TEXTS.has(text.trim()));
}

function isLocalCommandOutputContent(content: unknown): boolean {
  if (hasImageBlock(content)) return false;
  const texts = collectTextBlocks(content);
  if (texts === null || texts.length === 0) return false;
  return texts.every((text) => LOCAL_COMMAND_OUTPUT_RE.test(text));
}

function isNonHumanPromptContent(content: unknown): boolean {
  const extracted = extractClaudeConversationOwnerFromContent(content);
  if (extracted === null) return false;
  const trimmed = extracted.text.trimStart();
  if (trimmed.startsWith(ROLE_MARKER)) return true;
  return isHcFromEnvelopeMessage(extracted.text);
}

function readOriginKind(rec: Readonly<Record<string, unknown>>): { readonly hasOrigin: boolean; readonly kind: string | null } {
  if (!Object.hasOwn(rec, "origin") || rec["origin"] === undefined) {
    return { hasOrigin: false, kind: null };
  }
  const origin = rec["origin"];
  if (!isRecord(origin) || typeof origin["kind"] !== "string") {
    return { hasOrigin: true, kind: null };
  }
  return { hasOrigin: true, kind: origin["kind"] };
}

function classifyHumanContent(content: unknown, allowSlashCommands: boolean): TurnStarter | null {
  if (isTaskNotificationContent(content) || isNonHumanPromptContent(content)) {
    return "background";
  }
  if (hasImageBlock(content)) return "human";
  const extracted = allowSlashCommands
    ? extractClaudeConversationOwnerFromContent(content)
    : extractClaudeOwnerTextFromContent(content);
  return extracted !== null ? "human" : null;
}

function classifyQueuedCommandAttachment(attachment: Readonly<Record<string, unknown>>): TurnStarter | null {
  if (attachment["type"] !== "queued_command") return null;
  if (attachment["commandMode"] === "task-notification") return "background";
  const origin = readOriginKind(attachment);
  if (!origin.hasOrigin) return null;
  if (origin.kind !== "human") return "background";
  const prompt = attachment["prompt"];
  if (isCompactCommandContent(prompt) || isInterruptedContent(prompt) || isLocalCommandOutputContent(prompt)) {
    return null;
  }
  return classifyHumanContent(prompt, true);
}

export function classifyClaudeTurnStarterRecord(raw: unknown): TurnStarter | null {
  if (!isRecord(raw)) return null;
  if (raw["isMeta"] === true || raw["isSidechain"] === true) return null;
  if (raw["isCompactSummary"] === true) return null;
  const recType = raw["type"];
  if (recType === "system" && raw["subtype"] === "compact_boundary") return null;
  if (recType === "attachment") {
    const attachment = raw["attachment"];
    return isRecord(attachment) ? classifyQueuedCommandAttachment(attachment) : null;
  }
  if (recType !== "user") return null;
  const content = getRecordContent(raw);
  if (isCompactCommandContent(content)) return null;
  if (isTaskNotificationContent(content)) return "background";
  if (isToolResultOnly(content) || isInterruptedContent(content) || isLocalCommandOutputContent(content)) {
    return null;
  }
  const origin = readOriginKind(raw);
  if (origin.hasOrigin) {
    if (origin.kind !== "human") return "background";
    return classifyHumanContent(content, true);
  }
  return classifyHumanContent(content, false);
}

function parseLineStarter(lineBytes: Buffer): TurnStarter | null {
  if (lineBytes.length === 0) return null;
  const trimmed = lineBytes.toString("utf8").trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: Readonly<Record<string, unknown>>;
  try {
    parsed = parseJson(trimmed, RawRecordSchema);
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
  return classifyClaudeTurnStarterRecord(parsed);
}

interface BackwardScanStep {
  readonly found: TurnStarter | null;
  readonly remainder: Buffer;
}

function scanChunkBackwards(buf: Buffer, atFileStart: boolean): BackwardScanStep {
  let lineEnd = buf.length;
  while (lineEnd > 0) {
    const nl = buf.lastIndexOf(0x0a, lineEnd - 1);
    if (nl === -1) {
      if (atFileStart) {
        return { found: parseLineStarter(buf.subarray(0, lineEnd)), remainder: Buffer.alloc(0) };
      }
      return { found: null, remainder: buf.subarray(0, lineEnd) };
    }
    const found = parseLineStarter(buf.subarray(nl + 1, lineEnd));
    if (found !== null) {
      return { found, remainder: Buffer.alloc(0) };
    }
    lineEnd = nl;
  }
  return { found: null, remainder: Buffer.alloc(0) };
}

export async function readLocalClaudeTurnStarterFromTail(
  reader: FileSliceReaderPort,
  filePath: string,
  initialTail: FileRangeResult,
  maxBytes = LOCAL_TURN_STARTER_MAX_BYTES,
): Promise<TurnStarter> {
  const minOffset = Math.max(0, initialTail.sizeBytes - maxBytes);
  let cursor = initialTail.offsetBytes;
  let step = scanChunkBackwards(initialTail.bytes, cursor === 0);
  if (step.found !== null) return step.found;
  let carry = step.remainder;
  while (cursor > minOffset) {
    const chunkStart = Math.max(minOffset, cursor - TURN_STARTER_CHUNK_BYTES);
    const chunkLen = cursor - chunkStart;
    if (chunkLen <= 0) break;
    const res = await reader.readRange(filePath, chunkStart, chunkLen);
    if (!res.exists || res.bytes.length < chunkLen) return "unknown";
    const combined = carry.length > 0 ? Buffer.concat([res.bytes, carry]) : res.bytes;
    cursor = res.offsetBytes;
    step = scanChunkBackwards(combined, cursor === 0);
    if (step.found !== null) return step.found;
    carry = step.remainder;
  }
  return "unknown";
}
