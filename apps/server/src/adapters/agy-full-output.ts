import { parseJson } from "@orca-board/contract";
import {
  extractAgyOwnerMessageFromStep,
  isAgyOwnerStep,
  stripAgyUserWrappers,
} from "@orca-board/host-runtime";
import { z } from "zod";
import type { AgyFullField, OutputSourceRef, RawTelemetryUpdate } from "./conversation-types.ts";
import {
  DEFAULT_INCREMENTAL_READ_BYTES,
  scanWideLineForward,
  splitCompleteLinesFromBuffer,
} from "./jsonl-line-scanner.ts";
import type { FileSliceReaderPort } from "./local-file-slice-reader.ts";
import { scrubHomePaths, truncateUtf16Safe } from "./path-scrubber.ts";

const AgyToolCallSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  args: z.record(z.string(), z.unknown()).optional(),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

export const AgyStepSchema = z.object({
  step_index: z.number().int().nonnegative().optional(),
  type: z.string().min(1),
  source: z.string().optional(),
  status: z.string().optional(),
  created_at: z.unknown().optional(),
  model: z.unknown().optional(),
  input_tokens: z.unknown().optional(),
  cache_read_tokens: z.unknown().optional(),
  content: z.string().optional(),
  thinking: z.string().optional(),
  media: z.array(z.unknown()).optional(),
  tool_calls: z.array(AgyToolCallSchema).optional(),
  truncated_fields: z.array(z.string()).optional(),
});

export type AgyStep = z.infer<typeof AgyStepSchema>;

export { stripAgyUserWrappers };

const AGY_USER_REQUEST_SPAN_RE =
  /<USER_REQUEST\b[^>]*>(?:[\s\S]*<\/USER_REQUEST>|[\s\S]*$)/giu;
const AGY_ADDITIONAL_METADATA_RE =
  /<ADDITIONAL_METADATA\b[^>]*>([\s\S]*?)(?:<\/ADDITIONAL_METADATA>|$)/giu;
const AGY_METADATA_ATTACHMENT_BLOCK_RE =
  /<(FILE|DIRECTORY|CODE_CONTEXT|TERMINAL|URL_CONTENT)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/giu;
const AGY_SLASH_COMMAND_HEADER_RE =
  /(?:^|\r?\n)\/([^\s[\]<>()]+)[ \t]+is a \[Slash Command\]:/gu;
const AGY_EXPLICIT_SKILL_RE =
  /<SKILL>\s*The user has explicitly invoked the \(([^()\r\n]+)\) skill\b/gu;

function sanitizeAgyLoadedSkillName(raw: string | undefined): string | null {
  const trimmed = raw?.trim().replace(/^\/+/u, "") ?? "";
  if (trimmed.length === 0 || trimmed === "." || trimmed === "..") return null;
  if (trimmed.includes("/") || trimmed.includes("\\")) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return truncateUtf16Safe(trimmed, 200);
}

function firstValidSkillMatch(text: string, pattern: RegExp): string | null {
  for (const match of text.matchAll(pattern)) {
    const valid = sanitizeAgyLoadedSkillName(match[1]);
    if (valid !== null) return valid;
  }
  return null;
}

export function extractAgyLoadedSkill(rawContent: string | undefined): string | null {
  if (rawContent === undefined || rawContent.length === 0) return null;
  const outsideUserRequest = rawContent.replace(AGY_USER_REQUEST_SPAN_RE, "");
  for (const match of outsideUserRequest.matchAll(AGY_ADDITIONAL_METADATA_RE)) {
    const cleanedMeta = (match[1] ?? "").replace(AGY_METADATA_ATTACHMENT_BLOCK_RE, "\n");
    const matched =
      firstValidSkillMatch(cleanedMeta, AGY_SLASH_COMMAND_HEADER_RE) ??
      firstValidSkillMatch(cleanedMeta, AGY_EXPLICIT_SKILL_RE);
    if (matched !== null) return matched;
  }
  return null;
}

function readNonNegativeTokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function extractAgyPlannerTelemetry(step: AgyStep): RawTelemetryUpdate | null {
  const modelId = typeof step.model === "string" ? step.model.trim() : "";
  const inputTokens = readNonNegativeTokenCount(step.input_tokens);
  const cacheReadTokens = readNonNegativeTokenCount(step.cache_read_tokens);
  const usedTokens =
    inputTokens !== null ? Math.round(inputTokens + (cacheReadTokens ?? 0)) : null;
  if (modelId.length === 0 && usedTokens === null) return null;
  return {
    ...(modelId.length > 0 ? { modelId } : {}),
    ...(usedTokens !== null ? { usedTokens } : {}),
  };
}

const AskQuestionsArraySchema = z.array(z.unknown());

export function serializeAgyToolArgs(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): string {
  if (toolName !== "ask_question" || !Object.hasOwn(args, "questions")) {
    return JSON.stringify(args);
  }
  const rawQuestions = args["questions"];
  if (typeof rawQuestions !== "string") return JSON.stringify(args);
  try {
    const parsedQuestions = parseJson(rawQuestions, AskQuestionsArraySchema);
    return JSON.stringify({ ...args, questions: parsedQuestions });
  } catch (err: unknown) {
    if (err instanceof Error) return JSON.stringify(args);
    throw err;
  }
}

function extractAgyFullField(
  step: AgyStep,
  field: AgyFullField,
  toolCallIndex?: number,
): string | null {
  switch (field) {
    case "content":
      return isAgyOwnerStep(step)
        ? (extractAgyOwnerMessageFromStep(step) ?? "")
        : (step.content ?? null);
    case "thinking":
      return step.thinking ?? null;
    case "tool_input": {
      const tc = step.tool_calls?.[toolCallIndex ?? 0];
      return tc !== undefined ? serializeAgyToolArgs(tc.name, tc.args ?? tc.arguments ?? {}) : null;
    }
    case "diff_before":
    case "diff_after": {
      const tc = step.tool_calls?.[toolCallIndex ?? 0];
      if (tc === undefined) return null;
      const args = tc.args ?? tc.arguments ?? {};
      const val = args[field === "diff_before" ? "Target" : "Replacement"];
      return typeof val === "string" ? val : null;
    }
  }
}

function parseAgyStepQuietly(text: string): AgyStep | null {
  try {
    return parseJson(text, AgyStepSchema);
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

function findStepInLines(
  lines: readonly { readonly text: string; readonly oversized: boolean }[],
  targetStepIndex: number,
  field: AgyFullField,
  toolCallIndex: number | undefined,
): string | null {
  for (const line of lines) {
    if (line.oversized || line.text.trim().length === 0) continue;
    const parsed = parseAgyStepQuietly(line.text);
    if (parsed?.step_index === targetStepIndex) {
      return extractAgyFullField(parsed, field, toolCallIndex);
    }
  }
  return null;
}

export async function resolveAgyFullOutput(
  ref: Extract<OutputSourceRef, { readonly kind: "agy_full_line" }>,
  reader: FileSliceReaderPort,
  homeDir?: string,
): Promise<string | null> {
  const info = await reader.statFile(ref.fullFilePath);
  if (!info.exists || info.sizeBytes === 0) {
    return null;
  }
  const chunkSize = DEFAULT_INCREMENTAL_READ_BYTES;
  let offset = 0;
  while (offset < info.sizeBytes) {
    const slice = await reader.readRange(ref.fullFilePath, offset, chunkSize);
    if (!slice.exists || slice.bytes.length === 0) break;
    const split = splitCompleteLinesFromBuffer(slice.bytes, slice.offsetBytes);
    if (split.consumedBytes > 0) {
      const matched = findStepInLines(split.lines, ref.stepIndex, ref.field, ref.toolCallIndex);
      if (matched !== null) return scrubHomePaths(matched, homeDir);
      offset = slice.offsetBytes + split.consumedBytes;
      continue;
    }
    if (slice.offsetBytes + slice.bytes.length >= info.sizeBytes) break;
    const wide = await scanWideLineForward({
      reader, filePath: ref.fullFilePath, startOffset: slice.offsetBytes,
      initialBytes: slice.bytes, fileSizeBytes: info.sizeBytes, sliceBytes: chunkSize,
    });
    if (wide === null) break;
    const matched = findStepInLines([wide], ref.stepIndex, ref.field, ref.toolCallIndex);
    if (matched !== null) return scrubHomePaths(matched, homeDir);
    offset = wide.endOffset;
  }
  return null;
}
