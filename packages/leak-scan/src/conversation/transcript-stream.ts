import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import {
  extractConversationLineDetails,
  isRoleMarkerOwnerMessage,
  type OwnerQuoteConversationFormat,
} from "../leak-guard/owner-quote-conversation.ts";
import {
  matchesExcludeList,
  type OwnerQuoteExcludeList,
} from "./exclude-list.ts";
import {
  isMissingTranscriptPathError,
  toTranscriptUnreadableError,
} from "./quote-cache-lock.ts";

export const ROLE_STATE_UNKNOWN = 0;
export const ROLE_STATE_MARKED = 1;
const ROLE_STATE_NORMAL = 2;

export const HEAD_FINGERPRINT_MAX_BYTES = 4096;
const READ_CHUNK_BYTES = 256 * 1024;
const META_PROBE_CHUNK_BYTES = 64 * 1024;
const NEWLINE_BYTE = 0x0a;

const CLAUDE_TYPE_USER_COMPACT = Buffer.from('"type":"user"', "utf8");
const CLAUDE_TYPE_USER_SPACED = Buffer.from('"type": "user"', "utf8");
const CLAUDE_TYPE_QUEUE_OP_COMPACT = Buffer.from('"type":"queue-operation"', "utf8");
const CLAUDE_TYPE_QUEUE_OP_SPACED = Buffer.from('"type": "queue-operation"', "utf8");
const CLAUDE_OP_ENQUEUE_COMPACT = Buffer.from('"operation":"enqueue"', "utf8");
const CLAUDE_OP_ENQUEUE_SPACED = Buffer.from('"operation": "enqueue"', "utf8");
const CLAUDE_TYPE_ATTACHMENT_COMPACT = Buffer.from('"type":"attachment"', "utf8");
const CLAUDE_TYPE_ATTACHMENT_SPACED = Buffer.from('"type": "attachment"', "utf8");
const CLAUDE_ATT_QUEUED_COMPACT = Buffer.from('"type":"queued_command"', "utf8");
const CLAUDE_ATT_QUEUED_SPACED = Buffer.from('"type": "queued_command"', "utf8");
const CLAUDE_TOOL_RESULT_MARKER = Buffer.from('"tool_result"', "utf8");
const CLAUDE_CONTENT_TOOL_ARR_1 = Buffer.from('"content":[{"type":"tool_result"', "utf8");
const CLAUDE_CONTENT_TOOL_ARR_2 = Buffer.from('"content":[{"tool_use_id"', "utf8");
const CLAUDE_TYPE_TEXT_COMPACT = Buffer.from('"type":"text"', "utf8");
const CLAUDE_TYPE_TEXT_SPACED = Buffer.from('"type": "text"', "utf8");
const CLAUDE_CWD_MARKER = Buffer.from('"cwd"', "utf8");
const CLAUDE_SESSION_MARKER = Buffer.from('"sessionId"', "utf8");
const AGY_USER_INPUT_MARKER = Buffer.from("USER_INPUT", "utf8");

export interface DatedOwnerMessage {
  readonly text: string;
  readonly atMs: number;
  readonly hasTimestamp: boolean;
}

export interface TranscriptStatSnapshot {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: number;
  readonly mtimeNs: bigint;
}

export interface ScanParseContext {
  readonly format: OwnerQuoteConversationFormat;
  readonly fallbackAtMs: number;
  readonly pathSessionId: string;
  readonly excludeList: OwnerQuoteExcludeList;
  roleState: number;
  recordSessionId: string | null;
  cwd: string | null;
  excluded: boolean;
  readonly messages: DatedOwnerMessage[];
}

export interface LineStreamState {
  pendingChunks: Buffer[];
  pendingBytes: number;
  consumedBytes: number;
  readonly headChunks: Buffer[];
  headCollected: number;
}

export function withOpenedReadFd<T>(filePath: string, fn: (fd: number) => T): T {
  const fd = openSync(filePath, "r");
  try {
    return fn(fd);
  } finally {
    closeSync(fd);
  }
}

export function toTranscriptStatSnapshot(
  st: { isFile(): boolean; dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint },
): TranscriptStatSnapshot | null {
  if (!st.isFile()) return null;
  const size = Number(st.size);
  return Number.isSafeInteger(size) && size >= 0
    ? { dev: st.dev, ino: st.ino, size, mtimeNs: st.mtimeNs }
    : null;
}

function containsEither(line: Buffer, compact: Buffer, spaced: Buffer): boolean {
  return line.indexOf(compact) !== -1 || line.indexOf(spaced) !== -1;
}

function mayContainClaudeQueuedMessageLine(line: Buffer): boolean {
  if (
    containsEither(line, CLAUDE_TYPE_QUEUE_OP_COMPACT, CLAUDE_TYPE_QUEUE_OP_SPACED) &&
    containsEither(line, CLAUDE_OP_ENQUEUE_COMPACT, CLAUDE_OP_ENQUEUE_SPACED)
  ) {
    return true;
  }
  return (
    containsEither(line, CLAUDE_TYPE_ATTACHMENT_COMPACT, CLAUDE_TYPE_ATTACHMENT_SPACED) &&
    containsEither(line, CLAUDE_ATT_QUEUED_COMPACT, CLAUDE_ATT_QUEUED_SPACED)
  );
}

/**
 * Lossless byte-level pre-filter that skips JSONL lines guaranteed not to
 * contain an owner-authored message before paying UTF-8 decode and JSON parsing cost.
 */
export function mayContainOwnerMessageLine(
  format: OwnerQuoteConversationFormat,
  line: Buffer,
): boolean {
  if (line.length === 0) return false;
  if (format === "agy") {
    return line.indexOf(AGY_USER_INPUT_MARKER) !== -1;
  }
  if (containsEither(line, CLAUDE_TYPE_USER_COMPACT, CLAUDE_TYPE_USER_SPACED)) {
    const isToolResultArray =
      line.indexOf(CLAUDE_TOOL_RESULT_MARKER) !== -1 &&
      (line.indexOf(CLAUDE_CONTENT_TOOL_ARR_1) !== -1 ||
        line.indexOf(CLAUDE_CONTENT_TOOL_ARR_2) !== -1);
    if (
      !isToolResultArray ||
      containsEither(line, CLAUDE_TYPE_TEXT_COMPACT, CLAUDE_TYPE_TEXT_SPACED)
    ) {
      return true;
    }
  }
  return mayContainClaudeQueuedMessageLine(line);
}

function shouldProbeLineForExcludeMeta(ctx: ScanParseContext, line: Buffer): boolean {
  if (ctx.format !== "claude_code" || line.length === 0) return false;
  const needCwd = ctx.excludeList.cwdPrefixes.length > 0 && ctx.cwd === null;
  const needSession = ctx.excludeList.sessions.size > 0 && ctx.recordSessionId === null;
  if (needCwd && line.indexOf(CLAUDE_CWD_MARKER) !== -1) return true;
  return needSession && line.indexOf(CLAUDE_SESSION_MARKER) !== -1;
}

function updateExcludeMetadata(
  ctx: ScanParseContext,
  sessionId: string | null,
  cwd: string | null,
): boolean {
  if (ctx.recordSessionId === null && sessionId !== null) ctx.recordSessionId = sessionId;
  if (ctx.cwd === null && cwd !== null) ctx.cwd = cwd;
  if (
    matchesExcludeList(ctx.excludeList, {
      pathSessionId: ctx.pathSessionId,
      recordSessionId: ctx.recordSessionId,
      cwd: ctx.cwd,
    })
  ) {
    ctx.excluded = true;
  }
  return ctx.excluded;
}

function recordOwnerMessage(
  ctx: ScanParseContext,
  rawOwnerMessage: string,
  ownerMessage: string | null,
  timestampMs: number | null,
): void {
  if (ctx.roleState === ROLE_STATE_UNKNOWN) {
    if (isRoleMarkerOwnerMessage(rawOwnerMessage)) {
      ctx.roleState = ROLE_STATE_MARKED;
      return;
    }
    ctx.roleState = ROLE_STATE_NORMAL;
  } else if (ctx.roleState === ROLE_STATE_MARKED) {
    return;
  }
  if (ownerMessage === null) return;
  ctx.messages.push({
    text: ownerMessage,
    atMs: timestampMs ?? ctx.fallbackAtMs,
    hasTimestamp: timestampMs !== null,
  });
}

function processCandidateLine(ctx: ScanParseContext, line: Buffer): void {
  if (ctx.excluded) return;
  const checkOwner = ctx.roleState !== ROLE_STATE_MARKED && mayContainOwnerMessageLine(ctx.format, line);
  const checkMeta = shouldProbeLineForExcludeMeta(ctx, line);
  if (!checkOwner && !checkMeta) return;

  const trimmed = line.toString("utf8").trim();
  if (trimmed.length === 0) return;
  const details = extractConversationLineDetails(ctx.format, trimmed);
  if (details === null) return;

  const excluded = updateExcludeMetadata(ctx, details.sessionId, details.cwd);
  if (!excluded && checkOwner && details.rawOwnerMessage !== null) {
    recordOwnerMessage(ctx, details.rawOwnerMessage, details.ownerMessage, details.timestampMs);
  }
}

function collectHeadSlice(state: LineStreamState, slice: Buffer, captureHead: boolean): void {
  if (!captureHead || state.headCollected >= HEAD_FINGERPRINT_MAX_BYTES) return;
  const need = HEAD_FINGERPRINT_MAX_BYTES - state.headCollected;
  const take = slice.subarray(0, Math.min(slice.length, need));
  if (take.length > 0) {
    state.headChunks.push(Buffer.from(take));
    state.headCollected += take.length;
  }
}

function consumeChunkLines(
  ctx: ScanParseContext,
  chunk: Buffer,
  state: LineStreamState,
): void {
  let cursor = 0;
  while (cursor < chunk.length && !ctx.excluded) {
    const nl = chunk.indexOf(NEWLINE_BYTE, cursor);
    if (nl === -1) {
      const tail = Buffer.from(chunk.subarray(cursor));
      state.pendingChunks.push(tail);
      state.pendingBytes += tail.length;
      return;
    }
    const seg = chunk.subarray(cursor, nl);
    const fullLine =
      state.pendingChunks.length > 0 ? Buffer.concat([...state.pendingChunks, seg]) : seg;
    state.consumedBytes += state.pendingBytes + seg.length + 1;
    state.pendingChunks = [];
    state.pendingBytes = 0;
    processCandidateLine(ctx, fullLine);
    cursor = nl + 1;
  }
}

export function createScanContext(params: {
  readonly format: OwnerQuoteConversationFormat;
  readonly fallbackAtMs: number;
  readonly pathSessionId: string;
  readonly excludeList: OwnerQuoteExcludeList;
  readonly initialRoleState: number;
}): ScanParseContext {
  return {
    format: params.format,
    fallbackAtMs: params.fallbackAtMs,
    pathSessionId: params.pathSessionId,
    excludeList: params.excludeList,
    roleState: params.initialRoleState,
    recordSessionId: null,
    cwd: null,
    excluded: false,
    messages: [],
  };
}

export function createLineStreamState(): LineStreamState {
  return { pendingChunks: [], pendingBytes: 0, consumedBytes: 0, headChunks: [], headCollected: 0 };
}

export function readChunksIntoContext(params: {
  readonly fd: number;
  readonly startOffset: number;
  readonly fileSize: number;
  readonly captureHead: boolean;
  readonly ctx: ScanParseContext;
  readonly state: LineStreamState;
}): void {
  const readBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let position = params.startOffset;
  while (position < params.fileSize && !params.ctx.excluded) {
    const toRead = Math.min(READ_CHUNK_BYTES, params.fileSize - position);
    const n = readSync(params.fd, readBuf, 0, toRead, position);
    if (n === 0) break;
    position += n;
    const slice = readBuf.subarray(0, n);
    collectHeadSlice(params.state, slice, params.captureHead);
    consumeChunkLines(params.ctx, slice, params.state);
  }
}

/**
 * Probes only `sessionId` and `cwd` metadata from a Claude Code JSONL file,
 * stopping early as soon as an exclude-list rule matches or both fields are seen.
 */
export function isClaudeTranscriptExcludedByContent(params: {
  readonly filePath: string;
  readonly pathSessionId: string;
  readonly excludeList: OwnerQuoteExcludeList;
}): boolean | null {
  const { filePath, pathSessionId, excludeList } = params;
  if (excludeList.sessions.has(pathSessionId)) return true;
  if (excludeList.cwdPrefixes.length === 0 && excludeList.sessions.size === 0) return false;
  try {
    return withOpenedReadFd(filePath, (fd) => {
      const fdStat = toTranscriptStatSnapshot(fstatSync(fd, { bigint: true }));
      if (fdStat === null) return false;
      const ctx = createScanContext({
        format: "claude_code",
        fallbackAtMs: 0,
        pathSessionId,
        excludeList,
        initialRoleState: ROLE_STATE_MARKED,
      });
      const streamState = createLineStreamState();
      const buf = Buffer.allocUnsafe(META_PROBE_CHUNK_BYTES);
      let pos = 0;
      while (pos < fdStat.size && !ctx.excluded) {
        const needCwd = excludeList.cwdPrefixes.length > 0 && ctx.cwd === null;
        const needSession = excludeList.sessions.size > 0 && ctx.recordSessionId === null;
        if (!needCwd && !needSession) break;
        const n = readSync(fd, buf, 0, Math.min(META_PROBE_CHUNK_BYTES, fdStat.size - pos), pos);
        if (n === 0) break;
        pos += n;
        consumeChunkLines(ctx, buf.subarray(0, n), streamState);
      }
      return ctx.excluded;
    });
  } catch (err: unknown) {
    if (isMissingTranscriptPathError(err)) return null;
    throw toTranscriptUnreadableError(err);
  }
}
