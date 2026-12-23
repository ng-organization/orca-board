import {
  OutputRefIdSchema,
  ReasoningEffortSchema,
  computeContextUsage,
  parseModelMetadata,
  type AgentProvider,
  type ContextUsageMissing,
  type ConversationContextUsage,
  type ConversationTelemetry,
  type ConversationUnknownReason,
  type ParsedModelMetadata,
  type ReasoningEffort,
} from "@orca-board/contract";
import type {
  LocatedSession,
  ProviderConversationReader,
  RawTelemetryUpdate,
} from "../adapters/conversation-types.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { readBackwardJsonlChunk, type JsonlLineSlice } from "../adapters/jsonl-cursor-reader.ts";
import type { FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";

export interface RawConversationTelemetry {
  modelId: string | null;
  effort: ReasoningEffort | null;
  usedTokens: number | null;
}

export function createRawConversationTelemetry(): RawConversationTelemetry {
  return { modelId: null, effort: null, usedTokens: null };
}

export function applyRawTelemetryUpdate(
  target: RawConversationTelemetry,
  update: RawTelemetryUpdate,
): void {
  if (update.modelId !== undefined && update.modelId !== null) {
    target.modelId = update.modelId;
  }
  if (update.hasEffortField === true) {
    target.effort = update.effort ?? null;
  }
  if (update.usedTokens !== undefined) {
    target.usedTokens = update.usedTokens;
  }
}

function mergeOlderRawTelemetry(
  newer: RawConversationTelemetry,
  older: RawConversationTelemetry,
): RawConversationTelemetry {
  return {
    modelId: newer.modelId ?? older.modelId,
    effort: newer.modelId !== null ? newer.effort : older.effort,
    usedTokens: newer.usedTokens ?? older.usedTokens,
  };
}

/** Whether the conversation behind this telemetry was found, and whether the agent has replied in it. */
export type ConversationLookup =
  | { readonly kind: "found"; readonly hasReply: boolean }
  | { readonly kind: "unknown"; readonly reason: ConversationUnknownReason };

/** What the server must send: no context usage always comes with why (ADR 0029). */
export type ExplainedConversationTelemetry = Omit<ConversationTelemetry, "contextUsage" | "contextUsageMissing"> & (
  | { readonly contextUsage: ConversationContextUsage }
  | { readonly contextUsage: null; readonly contextUsageMissing: ContextUsageMissing }
);

/** `reason: null` means the agent really has not spoken yet. */
export function lookupOfEmptyConversation(reason: ConversationUnknownReason | null): ConversationLookup {
  return reason !== null ? { kind: "unknown", reason } : { kind: "found", hasReply: false };
}

function nonEmptyTrimmed(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseEffortValue(value: string | null | undefined): ReasoningEffort | null {
  const trimmed = nonEmptyTrimmed(value)?.toLowerCase();
  if (trimmed === undefined) return null;
  const parsed = ReasoningEffortSchema.safeParse(trimmed);
  return parsed.success ? parsed.data : null;
}

/**
 * Extracts the last value supplied for a CLI flag (`--flag value` or `--flag=value`).
 */
export function extractArgvFlag(
  argv: readonly string[],
  flag: string,
): string | null {
  const prefix = `${flag}=`;
  let found: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === flag) {
      const next = nonEmptyTrimmed(argv[i + 1]);
      if (next !== null) {
        found = next;
        i += 1;
      }
    } else if (arg.startsWith(prefix)) {
      const value = nonEmptyTrimmed(arg.slice(prefix.length));
      if (value !== null) {
        found = value;
      }
    }
  }
  return found;
}

interface TerminalTelemetryMeta {
  readonly isManaged: boolean;
  readonly labelModel: string | null;
  readonly labelEffort: ReasoningEffort | null;
  readonly argvModel: string | null;
  readonly argvEffort: ReasoningEffort | null;
}

function extractTerminalTelemetryMeta(
  terminal: HerdrTerminal | null,
): TerminalTelemetryMeta {
  if (terminal === null) {
    return {
      isManaged: false,
      labelModel: null,
      labelEffort: null,
      argvModel: null,
      argvEffort: null,
    };
  }
  const labelModel = nonEmptyTrimmed(terminal.labels["orca.model"]);
  const labelEffort = parseEffortValue(terminal.labels["orca.effort"]);
  const isManaged = terminal.labels["orca.managed"] === "1" || labelModel !== null;
  const fgArgv = terminal.foreground?.argv ?? [];
  const argvModel =
    extractArgvFlag(fgArgv, "--model") ?? extractArgvFlag(terminal.argv, "--model");
  const argvEffort = parseEffortValue(
    extractArgvFlag(fgArgv, "--effort") ?? extractArgvFlag(terminal.argv, "--effort"),
  );
  return { isManaged, labelModel, labelEffort, argvModel, argvEffort };
}

/**
 * Resolves the server-known model identifier for a terminal (label `orca.model`
 * takes precedence over `argv --model`).
 */
export function extractTerminalModelId(
  terminal: HerdrTerminal | null,
): string | null {
  const meta = extractTerminalTelemetryMeta(terminal);
  return meta.labelModel ?? meta.argvModel;
}

function assembleConversationTelemetry(
  parsed: ParsedModelMetadata,
  usedTokens: number | null,
  maxContextTokens: number | null,
  lookup: ConversationLookup,
  missing: ContextUsageMissing,
): ExplainedConversationTelemetry {
  const contextUsage =
    usedTokens !== null && maxContextTokens !== null
      ? computeContextUsage(usedTokens, maxContextTokens)
      : null;
  return {
    modelId: parsed.modelId,
    modelShortName: parsed.modelShortName,
    modelFullName: parsed.modelFullName,
    effort: parsed.effort,
    ...(contextUsage !== null ? { contextUsage } : { contextUsage, contextUsageMissing: missing }),
    ...(parsed.modelId === null && lookup.kind === "unknown" ? { modelUnknownReason: lookup.reason } : {}),
  };
}

const NOT_REPORTED: ContextUsageMissing = { status: "not_reported" };

function explainMissingClaudeUsage(raw: RawConversationTelemetry, lookup: ConversationLookup): ContextUsageMissing {
  if (lookup.kind === "unknown") return { status: "unknown", reason: lookup.reason };
  if (raw.usedTokens !== null) return { status: "unknown", reason: "context_limit_unknown" };
  const replied = lookup.hasReply || raw.modelId !== null;
  return replied ? { status: "unknown", reason: "usage_record_not_found" } : { status: "no_reply_yet" };
}

function buildClaudeTelemetry(
  term: TerminalTelemetryMeta,
  raw: RawConversationTelemetry,
  lookup: ConversationLookup,
): ExplainedConversationTelemetry {
  const modelSource = term.isManaged
    ? (term.labelModel ?? raw.modelId ?? term.argvModel)
    : (raw.modelId ?? term.argvModel);
  const explicitEffort = term.isManaged
    ? term.labelEffort
    : raw.modelId !== null
      ? raw.effort
      : term.argvEffort;
  const parsed = parseModelMetadata(modelSource, explicitEffort);
  const windowSource = raw.modelId ?? parsed.modelId;
  const maxContextTokens =
    windowSource === parsed.modelId
      ? parsed.maxContextTokens
      : parseModelMetadata(windowSource).maxContextTokens;
  return assembleConversationTelemetry(parsed, raw.usedTokens, maxContextTokens, lookup, explainMissingClaudeUsage(raw, lookup));
}

function buildAgyTelemetry(
  term: TerminalTelemetryMeta,
  raw: RawConversationTelemetry,
  lookup: ConversationLookup,
): ExplainedConversationTelemetry {
  const modelSource = term.isManaged
    ? (term.labelModel ?? term.argvModel ?? raw.modelId)
    : (term.argvModel ?? raw.modelId);
  const explicitEffort = term.isManaged ? term.labelEffort : term.argvEffort;
  const parsed = parseModelMetadata(modelSource, explicitEffort);
  const maxContextTokens =
    parsed.maxContextTokens ??
    (raw.modelId !== null ? parseModelMetadata(raw.modelId).maxContextTokens : null);
  return assembleConversationTelemetry(parsed, raw.usedTokens, maxContextTokens, lookup, NOT_REPORTED);
}

/**
 * Combines terminal metadata (`orca.managed`/`orca.model`/`orca.effort` or argv)
 * with session-record telemetry without ever reading terminal screen text or
 * guessing unknown model context windows.
 */
export function buildConversationTelemetry(
  terminal: HerdrTerminal | null,
  provider: AgentProvider,
  raw: RawConversationTelemetry,
  lookup: ConversationLookup = { kind: "found", hasReply: false },
): ExplainedConversationTelemetry {
  const term = extractTerminalTelemetryMeta(terminal);
  if (provider === "claude_code") return buildClaudeTelemetry(term, raw, lookup);
  if (provider === "agy") return buildAgyTelemetry(term, raw, lookup);
  const parsed = parseModelMetadata(term.labelModel ?? term.argvModel, term.labelEffort ?? term.argvEffort);
  return assembleConversationTelemetry(parsed, null, null, lookup, NOT_REPORTED);
}

export function serializeTelemetryKey(telemetry: ConversationTelemetry): string {
  return JSON.stringify(telemetry);
}

const TELEMETRY_SCAN_OUTPUT_ID = OutputRefIdSchema.parse("out_telemetry_scan");
const TELEMETRY_SCAN_CHUNK_BYTES = 256 * 1024;
const TELEMETRY_SCAN_MAX_CHUNKS = 32;

function extractTelemetryFromLines(
  lines: readonly JsonlLineSlice[],
  providerReader: ProviderConversationReader,
  session: LocatedSession,
): RawConversationTelemetry {
  const chunkTelemetry = createRawConversationTelemetry();
  for (const line of lines) {
    if (line.oversized) continue;
    const effects = providerReader.parseLine(line.text, {
      sessionId: session.sessionId,
      byteOffset: line.startOffset,
      filePath: session.filePath,
      fullFilePath: session.fullFilePath,
      registerOutput: () => TELEMETRY_SCAN_OUTPUT_ID,
    });
    for (const eff of effects) {
      if (eff.kind === "telemetry") {
        applyRawTelemetryUpdate(chunkTelemetry, eff.update);
      }
    }
  }
  return chunkTelemetry;
}

/**
 * Scans backward from `startBeforeOffset` until required telemetry fields
 * (`usedTokens`, plus `modelId` when `requireModelId` is not `false`) are
 * resolved or the beginning of the file (or scan limit) is reached.
 */
export async function scanBackwardForMissingClaudeTelemetry(params: {
  readonly fileReader: FileSliceReaderPort;
  readonly providerReader: ProviderConversationReader;
  readonly session: LocatedSession;
  readonly startBeforeOffset: number;
  readonly current: RawConversationTelemetry;
  readonly requireModelId?: boolean;
}): Promise<RawConversationTelemetry> {
  const needModel = params.requireModelId !== false;
  let merged: RawConversationTelemetry = { ...params.current };
  let cursorEnd = params.startBeforeOffset;
  let chunkBytes = TELEMETRY_SCAN_CHUNK_BYTES;

  for (let i = 0; i < TELEMETRY_SCAN_MAX_CHUNKS; i += 1) {
    const ready = merged.usedTokens !== null && (!needModel || merged.modelId !== null);
    if (cursorEnd <= 0 || ready) break;
    const chunk = await readBackwardJsonlChunk(params.fileReader, params.session.filePath, cursorEnd, chunkBytes);
    if (!chunk.exists) break;
    merged = mergeOlderRawTelemetry(merged, extractTelemetryFromLines(chunk.lines, params.providerReader, params.session));
    if (chunk.chunkStartOffset >= cursorEnd) break;
    cursorEnd = chunk.chunkStartOffset;
    chunkBytes = Math.min(2 * 1024 * 1024, chunkBytes * 2);
  }
  return merged;
}

export async function resolveSessionPageTelemetry(params: {
  readonly includeQueue: boolean;
  readonly pageExists: boolean;
  readonly earliestOffset: number;
  readonly pageTelemetry: RawConversationTelemetry;
  readonly terminal: HerdrTerminal | null;
  readonly session: LocatedSession;
  readonly fileReader: FileSliceReaderPort;
  readonly providerReader: ProviderConversationReader;
}): Promise<RawConversationTelemetry> {
  const supportsRecord = params.session.provider === "claude_code" || params.session.provider === "agy";
  if (!params.includeQueue || !params.pageExists || !supportsRecord || params.earliestOffset <= 0) {
    return params.pageTelemetry;
  }
  const requireModelId = params.session.provider === "claude_code" || extractTerminalModelId(params.terminal) === null;
  if (params.pageTelemetry.usedTokens !== null && (!requireModelId || params.pageTelemetry.modelId !== null)) {
    return params.pageTelemetry;
  }
  return scanBackwardForMissingClaudeTelemetry({
    fileReader: params.fileReader, providerReader: params.providerReader, session: params.session,
    startBeforeOffset: params.earliestOffset, current: params.pageTelemetry, requireModelId,
  });
}
