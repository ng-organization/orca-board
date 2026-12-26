import { ConversationBlockSchema, parseJson, type OutputRefId, type ToolCallStatus } from "@orca-board/contract";
import { extractAgyOwnerMessageFromStep, isAgyOwnerStep } from "@orca-board/host-runtime";
import {
  AgyStepSchema, extractAgyLoadedSkill, extractAgyPlannerTelemetry,
  resolveAgyFullOutput, serializeAgyToolArgs, stripAgyUserWrappers, type AgyStep,
} from "./agy-full-output.ts";
import {
  extractFileEditDiff, extractToolSummary, makeBlockId, normalizeIsoTimestamp, sanitizeRecordTypeToken,
  truncateConversationText, truncateToolInput, truncateToolOutput,
} from "./block-sanitizer.ts";
import type {
  AgyFullField, OutputSourceRef, ParseLineContext, ParsedLineEffect, ProviderConversationReader,
} from "./conversation-types.ts";
import type { FileSliceReaderPort } from "./local-file-slice-reader.ts";
import { scrubHomePaths } from "./path-scrubber.ts";

export { stripAgyUserWrappers };

function hasTruncatedField(step: AgyStep, field: string): boolean {
  return step.truncated_fields?.includes(field) === true;
}

function registerAgyFullRef(
  step: AgyStep, field: AgyFullField, ctx: ParseLineContext, toolCallIndex?: number,
): OutputRefId | null {
  if (ctx.fullFilePath === null || step.step_index === undefined) return null;
  return ctx.registerOutput({
    kind: "agy_full_line", sessionId: ctx.sessionId, fullFilePath: ctx.fullFilePath,
    stepIndex: step.step_index, field, ...(toolCallIndex !== undefined ? { toolCallIndex } : {}),
  });
}

function mapAgyToolStatus(status: string | undefined): ToolCallStatus {
  if (status === "ERROR" || status === "CANCELED" || status === "INVALID") return "failed";
  return status === "RUNNING" ? "running" : "succeeded";
}

function buildAgyToolCallEffect(
  step: AgyStep, tc: NonNullable<AgyStep["tool_calls"]>[number], toolIndex: number,
  blockIdx: number, timestamp: string | null, ctx: ParseLineContext,
): ParsedLineEffect {
  const argsObj = tc.args ?? tc.arguments ?? {};
  const argsJson = Object.keys(argsObj).length > 0 ? serializeAgyToolArgs(tc.name, argsObj) : "";
  const fullRef = hasTruncatedField(step, "tool_calls") ? registerAgyFullRef(step, "tool_input", ctx, toolIndex) : null;
  const inputTrunc = argsJson.length > 0 || fullRef !== null ? truncateToolInput(argsJson, ctx, fullRef) : null;
  const stepTag = step.step_index ?? ctx.byteOffset;
  const toolCallId = (tc.id ?? `agy_${String(stepTag)}_${String(toolIndex)}`).slice(0, 128);
  return {
    kind: "append",
    block: ConversationBlockSchema.parse({
      kind: "tool_call", id: makeBlockId("ag_tc", ctx.byteOffset, blockIdx), sessionId: ctx.sessionId,
      timestamp, toolCallId, toolName: tc.name.slice(0, 120), status: "running",
      summary: extractToolSummary(argsObj, ctx.homeDir),
      inputPreview: inputTrunc !== null ? inputTrunc.preview : null,
      inputTruncated: inputTrunc?.truncated ?? false, inputOutputId: inputTrunc?.outputId ?? null,
      fileDiff: extractFileEditDiff(tc.name, argsObj, ctx),
      outputPreview: null, outputTruncated: false, outputTotalBytes: null, outputId: null,
    }),
  };
}

function collectAgyPlannerBlocks(
  step: AgyStep,
  timestamp: string | null,
  ctx: ParseLineContext,
): ParsedLineEffect[] {
  const effects: ParsedLineEffect[] = [];

  if (step.thinking !== undefined && step.thinking.length > 0) {
    const fullRef = hasTruncatedField(step, "thinking") ? registerAgyFullRef(step, "thinking", ctx) : null;
    const truncated = truncateConversationText(step.thinking, ctx, fullRef);
    effects.push({
      kind: "append",
      block: ConversationBlockSchema.parse({
        kind: "thinking",
        id: makeBlockId("ag_th", ctx.byteOffset, effects.length),
        sessionId: ctx.sessionId,
        timestamp,
        text: truncated.preview,
        truncated: truncated.truncated,
        outputId: truncated.outputId,
      }),
    });
  }

  if (step.content !== undefined && step.content.length > 0) {
    const fullRef = hasTruncatedField(step, "content") ? registerAgyFullRef(step, "content", ctx) : null;
    const truncated = truncateConversationText(step.content, ctx, fullRef);
    effects.push({
      kind: "append",
      block: ConversationBlockSchema.parse({
        kind: "assistant_reply",
        id: makeBlockId("ag_a", ctx.byteOffset, effects.length),
        sessionId: ctx.sessionId,
        timestamp,
        text: truncated.preview,
        isError: false,
        truncated: truncated.truncated,
        outputId: truncated.outputId,
      }),
    });
  }

  for (let i = 0; i < (step.tool_calls?.length ?? 0); i += 1) {
    const tc = step.tool_calls?.[i];
    if (tc !== undefined) {
      effects.push(buildAgyToolCallEffect(step, tc, i, effects.length, timestamp, ctx));
    }
  }
  return effects;
}

function parseAgyPlannerResponse(
  step: AgyStep,
  timestamp: string | null,
  ctx: ParseLineContext,
): readonly ParsedLineEffect[] {
  const telemetry = extractAgyPlannerTelemetry(step);
  const blocks = collectAgyPlannerBlocks(step, timestamp, ctx);
  const effects =
    telemetry !== null ? [{ kind: "telemetry" as const, update: telemetry }, ...blocks] : blocks;
  return effects.length > 0 ? effects : [{ kind: "ignore" }];
}

const AGY_UPLOADED_IMAGES_META_RE = /\bThe user has uploaded (\d+) image\(s\):/iu;
const USER_REQ_OPEN = "<user_request>";
const USER_REQ_CLOSE = "</user_request>";
const META_OPEN = "<additional_metadata>";
const META_CLOSE = "</additional_metadata>";

function isAgyImageMediaItem(item: unknown): boolean {
  if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
  const rawMime =
    "mime_type" in item && typeof item.mime_type === "string"
      ? item.mime_type
      : "mimeType" in item && typeof item.mimeType === "string"
        ? item.mimeType
        : null;
  return rawMime !== null && rawMime.trim().toLowerCase().startsWith("image/");
}

function stripAgyUserRequestSegment(content: string): string {
  const lower = content.toLowerCase();
  const reqStart = lower.indexOf(USER_REQ_OPEN);
  if (reqStart === -1) return content;
  const reqEnd = lower.indexOf(USER_REQ_CLOSE, reqStart + USER_REQ_OPEN.length);
  if (reqEnd === -1) return content.slice(0, reqStart);
  return `${content.slice(0, reqStart)}\n${content.slice(reqEnd + USER_REQ_CLOSE.length)}`;
}

function parseUploadedImagesCount(segment: string): number {
  const match = AGY_UPLOADED_IMAGES_META_RE.exec(segment);
  const parsed = match?.[1] !== undefined ? Number.parseInt(match[1], 10) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 100) : 0;
}

function countAgyMetadataImages(content: string | undefined): number {
  if (content === undefined || !content.includes("<")) return 0;
  const outer = stripAgyUserRequestSegment(content);
  const lower = outer.toLowerCase();
  let cursor = 0;
  let best = 0;
  for (;;) {
    const openIdx = lower.indexOf(META_OPEN, cursor);
    if (openIdx === -1) break;
    const bodyStart = openIdx + META_OPEN.length;
    const closeIdx = lower.indexOf(META_CLOSE, bodyStart);
    if (closeIdx === -1) break;
    best = Math.max(best, parseUploadedImagesCount(outer.slice(bodyStart, closeIdx)));
    cursor = closeIdx + META_CLOSE.length;
  }
  return best;
}

function countAgyUserImages(step: AgyStep): number {
  const mediaCount = step.media?.filter(isAgyImageMediaItem).length ?? 0;
  return Math.max(mediaCount, countAgyMetadataImages(step.content));
}

function parseAgyUserInput(
  step: AgyStep,
  timestamp: string | null,
  ctx: ParseLineContext,
): readonly ParsedLineEffect[] {
  const stripped = extractAgyOwnerMessageFromStep(step) ?? "";
  const loadedSkill = extractAgyLoadedSkill(step.content);
  const fullRef = hasTruncatedField(step, "content") ? registerAgyFullRef(step, "content", ctx) : null;
  const truncated = truncateConversationText(stripped, ctx, fullRef);
  return [{
    kind: "append",
    block: ConversationBlockSchema.parse({
      kind: "owner_message",
      id: makeBlockId("ag_u", ctx.byteOffset, 0),
      sessionId: ctx.sessionId,
      timestamp,
      text: truncated.preview,
      ...(loadedSkill !== null ? { loadedSkill } : {}),
      imageCount: countAgyUserImages(step),
      truncated: truncated.truncated,
      outputId: truncated.outputId,
    }),
    rawOwnerText: stripped,
  }];
}

function parseAgyGenericStep(step: AgyStep, ctx: ParseLineContext): readonly ParsedLineEffect[] {
  const fullRef = hasTruncatedField(step, "content") ? registerAgyFullRef(step, "content", ctx) : null;
  const truncated = truncateToolOutput(step.content ?? "", ctx, fullRef);
  return [{
    kind: "update_last_pending_tool",
    status: mapAgyToolStatus(step.status),
    outputPreview: truncated.preview.length > 0 ? truncated.preview : null,
    outputTruncated: truncated.truncated,
    outputTotalBytes: fullRef !== null ? null : truncated.totalBytes,
    outputId: truncated.outputId,
  }];
}

function parseAgyStep(step: AgyStep, ctx: ParseLineContext): readonly ParsedLineEffect[] {
  const timestamp = normalizeIsoTimestamp(step.created_at);
  if (isAgyOwnerStep(step)) return parseAgyUserInput(step, timestamp, ctx);
  switch (step.type) {
    case "PLANNER_RESPONSE":
      return parseAgyPlannerResponse(step, timestamp, ctx);
    case "GENERIC":
      return parseAgyGenericStep(step, ctx);
    case "CHECKPOINT": {
      const raw = step.content ?? "";
      return [{
        kind: "append",
        block: ConversationBlockSchema.parse({
          kind: "divider",
          id: makeBlockId("ag_div", ctx.byteOffset, 0),
          sessionId: ctx.sessionId,
          timestamp,
          reason: "compacted",
          summary: raw.length > 0 ? scrubHomePaths(raw, ctx.homeDir).slice(0, 4000) : null,
          previousSessionId: null,
        }),
      }];
    }
    case "ERROR_MESSAGE": {
      const truncated = truncateConversationText(step.content ?? "", ctx);
      return [{
        kind: "append",
        block: ConversationBlockSchema.parse({
          kind: "assistant_reply",
          id: makeBlockId("ag_err", ctx.byteOffset, 0),
          sessionId: ctx.sessionId,
          timestamp,
          text: truncated.preview,
          isError: true,
          truncated: truncated.truncated,
          outputId: truncated.outputId,
        }),
      }];
    }
    case "SYSTEM_MESSAGE":
      return [{ kind: "ignore" }];
    default:
      ctx.onUnrecognizedRecord?.({
        category: "agy_step_type",
        recordType: sanitizeRecordTypeToken(step.type, ctx.homeDir),
      });
      return [{ kind: "unreadable" }];
  }
}

export function createAgyConversationReader(): ProviderConversationReader {
  return {
    provider: "agy",
    parseLine(line: string, ctx: ParseLineContext): readonly ParsedLineEffect[] {
      const trimmed = line.trim();
      if (trimmed.length === 0) return [{ kind: "ignore" }];
      let parsed: AgyStep;
      try {
        parsed = parseJson(trimmed, AgyStepSchema);
      } catch (err: unknown) {
        if (err instanceof Error) return [{ kind: "unreadable" }];
        throw err;
      }
      return parseAgyStep(parsed, ctx);
    },
    resolveFullOutput(
      ref: OutputSourceRef,
      reader: FileSliceReaderPort,
      homeDir?: string,
    ): Promise<string | null> {
      return ref.kind === "agy_full_line"
        ? resolveAgyFullOutput(ref, reader, homeDir)
        : Promise.resolve(null);
    },
  };
}
