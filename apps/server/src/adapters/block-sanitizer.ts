import {
  CONVERSATION_DIFF_SIDE_MAX_CHARS,
  CONVERSATION_INPUT_PREVIEW_MAX_CHARS,
  CONVERSATION_OUTPUT_PREVIEW_MAX_CHARS,
  CONVERSATION_TEXT_PREVIEW_MAX_CHARS,
  ConversationBlockIdSchema,
  IsoTimestampSchema,
  type ConversationBlockId,
  type FileEditDiff,
  type OutputRefId,
} from "@orca-board/contract";
import type { ParseLineContext } from "./conversation-types.ts";
import {
  sanitizeFilePath,
  scrubHomePaths,
  truncateUtf16Safe,
} from "./path-scrubber.ts";

export function makeBlockId(
  prefix: string,
  offset: number,
  index: number,
): ConversationBlockId {
  return ConversationBlockIdSchema.parse(
    `${prefix}_${String(offset)}_${String(index)}`,
  );
}

export function sanitizeRecordTypeToken(
  raw: unknown,
  homeDir?: string,
): string {
  if (typeof raw !== "string") {
    return "<non-string>";
  }
  const singleLine = scrubHomePaths(raw, homeDir)
    .replace(/[\r\n\t]+/gu, " ")
    .trim();
  return singleLine.length > 0 ? truncateUtf16Safe(singleLine, 80) : "<empty>";
}

export function normalizeIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const direct = IsoTimestampSchema.safeParse(trimmed);
  if (direct.success) {
    return direct.data;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    return null;
  }
  const iso = new Date(ms).toISOString();
  const parsed = IsoTimestampSchema.safeParse(iso);
  return parsed.success ? parsed.data : null;
}

export interface TruncatedTextField {
  readonly preview: string;
  readonly truncated: boolean;
  readonly totalBytes: number;
  readonly outputId: OutputRefId | null;
}

function truncateTextField(params: {
  readonly rawText: string;
  readonly maxChars: number;
  readonly ctx: ParseLineContext;
  readonly forceTruncatedOutputId?: OutputRefId | null;
}): TruncatedTextField {
  const scrubbed = scrubHomePaths(params.rawText, params.ctx.homeDir);
  const totalBytes = Buffer.byteLength(scrubbed, "utf8");
  const exceeds = scrubbed.length > params.maxChars;
  if (params.forceTruncatedOutputId !== undefined && params.forceTruncatedOutputId !== null) {
    return {
      preview: exceeds ? truncateUtf16Safe(scrubbed, params.maxChars) : scrubbed,
      truncated: true,
      totalBytes,
      outputId: params.forceTruncatedOutputId,
    };
  }
  if (!exceeds) {
    return {
      preview: scrubbed,
      truncated: false,
      totalBytes,
      outputId: null,
    };
  }
  const outputId = params.ctx.registerOutput({
    kind: "inline",
    sessionId: params.ctx.sessionId,
    content: scrubbed,
  });
  return {
    preview: truncateUtf16Safe(scrubbed, params.maxChars),
    truncated: true,
    totalBytes,
    outputId,
  };
}

export function truncateConversationText(
  rawText: string,
  ctx: ParseLineContext,
  forceTruncatedOutputId?: OutputRefId | null,
): TruncatedTextField {
  return truncateTextField({
    rawText,
    maxChars: CONVERSATION_TEXT_PREVIEW_MAX_CHARS,
    ctx,
    ...(forceTruncatedOutputId !== undefined ? { forceTruncatedOutputId } : {}),
  });
}

export function truncateToolInput(
  rawText: string,
  ctx: ParseLineContext,
  forceTruncatedOutputId?: OutputRefId | null,
): TruncatedTextField {
  return truncateTextField({
    rawText,
    maxChars: CONVERSATION_INPUT_PREVIEW_MAX_CHARS,
    ctx,
    ...(forceTruncatedOutputId !== undefined ? { forceTruncatedOutputId } : {}),
  });
}

export function truncateToolOutput(
  rawText: string,
  ctx: ParseLineContext,
  forceTruncatedOutputId?: OutputRefId | null,
): TruncatedTextField {
  return truncateTextField({
    rawText,
    maxChars: CONVERSATION_OUTPUT_PREVIEW_MAX_CHARS,
    ctx,
    ...(forceTruncatedOutputId !== undefined ? { forceTruncatedOutputId } : {}),
  });
}

function readStringField(
  obj: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val;
    }
  }
  return null;
}

const DIFF_TOOL_NAMES: ReadonlySet<string> = new Set([
  "edit",
  "multiedit",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "str_replace_editor",
]);

function readSingleDiffPair(
  input: Readonly<Record<string, unknown>>,
): { readonly before: string; readonly after: string } | null {
  const oldStr =
    typeof input["old_string"] === "string"
      ? input["old_string"]
      : typeof input["Target"] === "string"
        ? input["Target"]
        : typeof input["TargetContent"] === "string"
          ? input["TargetContent"]
          : null;
  const newStr =
    typeof input["new_string"] === "string"
      ? input["new_string"]
      : typeof input["Replacement"] === "string"
        ? input["Replacement"]
        : typeof input["ReplacementContent"] === "string"
          ? input["ReplacementContent"]
          : null;
  if (oldStr === null || newStr === null) {
    return null;
  }
  return { before: oldStr, after: newStr };
}

function readFirstEditArrayPair(
  input: Readonly<Record<string, unknown>>,
): { readonly before: string; readonly after: string } | null {
  const arr = input["edits"] ?? input["Edits"] ?? input["ReplacementChunks"];
  if (!Array.isArray(arr) || arr.length === 0) {
    return null;
  }
  const first: unknown = arr[0];
  if (typeof first !== "object" || first === null || Array.isArray(first)) {
    return null;
  }
  const record: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(first)) {
    record[k] = v;
  }
  return readSingleDiffPair(record);
}

export function extractFileEditDiff(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  ctx: ParseLineContext,
): FileEditDiff | null {
  if (!DIFF_TOOL_NAMES.has(toolName.trim().toLowerCase())) {
    return null;
  }
  const rawPath = readStringField(input, [
    "file_path",
    "Path",
    "TargetFile",
    "path",
  ]);
  if (rawPath === null) {
    return null;
  }
  const safePath = sanitizeFilePath(rawPath, ctx.homeDir);
  if (safePath === null) {
    return null;
  }
  const pair = readSingleDiffPair(input) ?? readFirstEditArrayPair(input);
  if (pair === null) {
    return null;
  }
  const before = scrubHomePaths(pair.before, ctx.homeDir);
  const after = scrubHomePaths(pair.after, ctx.homeDir);
  const truncated =
    before.length > CONVERSATION_DIFF_SIDE_MAX_CHARS ||
    after.length > CONVERSATION_DIFF_SIDE_MAX_CHARS;
  const outputId = truncated
    ? ctx.registerOutput({
        kind: "inline",
        sessionId: ctx.sessionId,
        content: `--- before\n${before}\n+++ after\n${after}`,
      })
    : null;
  return {
    path: safePath,
    before: truncateUtf16Safe(before, CONVERSATION_DIFF_SIDE_MAX_CHARS),
    after: truncateUtf16Safe(after, CONVERSATION_DIFF_SIDE_MAX_CHARS),
    truncated,
    outputId,
  };
}

export function extractToolSummary(
  input: Readonly<Record<string, unknown>>,
  homeDir?: string,
): string | null {
  const candidate = readStringField(input, [
    "command",
    "CommandLine",
    "file_path",
    "Path",
    "TargetFile",
    "path",
    "pattern",
    "query",
    "description",
    "toolSummary",
    "url",
  ]);
  if (candidate === null) {
    return null;
  }
  const singleLine = scrubHomePaths(candidate, homeDir)
    .replace(/\s+/gu, " ")
    .trim();
  if (singleLine.length === 0) {
    return null;
  }
  return truncateUtf16Safe(singleLine, 500);
}
