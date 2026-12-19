import { createHash } from "node:crypto";
import { fstatSync, readSync } from "node:fs";
import type { OwnerQuoteConversationFormat } from "../leak-guard/owner-quote-conversation.ts";
import {
  emptyOwnerQuoteExcludeList,
  type OwnerQuoteExcludeList,
} from "./exclude-list.ts";
import {
  isMissingTranscriptPathError,
  toTranscriptUnreadableError,
} from "./quote-cache-lock.ts";
import type { CachedTranscriptMeta } from "./quote-cache-schema.ts";
import {
  HEAD_FINGERPRINT_MAX_BYTES,
  ROLE_STATE_MARKED,
  ROLE_STATE_UNKNOWN,
  createLineStreamState,
  createScanContext,
  isClaudeTranscriptExcludedByContent,
  mayContainOwnerMessageLine,
  readChunksIntoContext,
  toTranscriptStatSnapshot,
  withOpenedReadFd,
  type DatedOwnerMessage,
  type TranscriptStatSnapshot,
} from "./transcript-stream.ts";

export {
  ROLE_STATE_MARKED,
  isClaudeTranscriptExcludedByContent,
  mayContainOwnerMessageLine,
  toTranscriptStatSnapshot,
  type CachedTranscriptMeta,
  type TranscriptStatSnapshot,
};

export interface FileHeadFingerprint {
  readonly headLen: number;
  readonly headHash: Buffer;
}

export type TranscriptDiskUpdate =
  | { readonly kind: "missing" }
  | { readonly kind: "unchanged" }
  | { readonly kind: "excluded"; readonly st: TranscriptStatSnapshot }
  | {
      readonly kind: "write";
      readonly reindex: boolean;
      readonly st: TranscriptStatSnapshot;
      readonly offset: number;
      readonly head: FileHeadFingerprint;
      readonly roleState: number;
      readonly messages: readonly DatedOwnerMessage[];
      readonly bytesRead: number;
    };

function sha256Buffer(data: Buffer): Buffer {
  return createHash("sha256").update(data).digest();
}

function readHeadFingerprintFromFd(fd: number, maxBytes: number): FileHeadFingerprint {
  const limit = Math.max(0, Math.min(maxBytes, HEAD_FINGERPRINT_MAX_BYTES));
  if (limit === 0) {
    return { headLen: 0, headHash: sha256Buffer(Buffer.alloc(0)) };
  }
  const buf = Buffer.allocUnsafe(limit);
  let filled = 0;
  while (filled < limit) {
    const n = readSync(fd, buf, filled, limit - filled, filled);
    if (n === 0) break;
    filled += n;
  }
  return { headLen: filled, headHash: sha256Buffer(buf.subarray(0, filled)) };
}

function scanTranscriptFileRange(params: {
  readonly fd: number;
  readonly format: OwnerQuoteConversationFormat;
  readonly startOffset: number;
  readonly fileSize: number;
  readonly captureHead: boolean;
  readonly initialRoleState: number;
  readonly fallbackAtMs: number;
  readonly pathSessionId: string;
  readonly excludeList: OwnerQuoteExcludeList;
}): {
  readonly excluded: boolean;
  readonly roleState: number;
  readonly messages: readonly DatedOwnerMessage[];
  readonly newOffset: number;
  readonly bytesRead: number;
  readonly head: FileHeadFingerprint | null;
} {
  const { fd, startOffset, fileSize, captureHead } = params;
  if (startOffset >= fileSize) {
    const head = captureHead ? { headLen: 0, headHash: sha256Buffer(Buffer.alloc(0)) } : null;
    return {
      excluded: false,
      roleState: params.initialRoleState,
      messages: [],
      newOffset: startOffset,
      bytesRead: 0,
      head,
    };
  }
  const ctx = createScanContext(params);
  const state = createLineStreamState();
  readChunksIntoContext({ fd, startOffset, fileSize, captureHead, ctx, state });
  const head = captureHead
    ? { headLen: state.headCollected, headHash: sha256Buffer(Buffer.concat(state.headChunks)) }
    : null;
  return {
    excluded: ctx.excluded,
    roleState: ctx.roleState,
    messages: ctx.excluded ? [] : ctx.messages,
    newOffset: startOffset + state.consumedBytes,
    bytesRead: state.consumedBytes,
    head,
  };
}

export function isTranscriptUnchanged(
  cached: CachedTranscriptMeta,
  formatCode: number,
  st: TranscriptStatSnapshot,
): boolean {
  return (
    cached.format === formatCode &&
    cached.dev === st.dev &&
    cached.ino === st.ino &&
    cached.size === st.size &&
    cached.mtimeNs === st.mtimeNs
  );
}

function statToFallbackAtMs(st: TranscriptStatSnapshot): number {
  return Number(st.mtimeNs / 1_000_000n);
}

function tryReadIncrementalFromFd(params: {
  readonly fd: number;
  readonly format: OwnerQuoteConversationFormat;
  readonly st: TranscriptStatSnapshot;
  readonly cached: CachedTranscriptMeta;
  readonly pathSessionId: string;
}): TranscriptDiskUpdate | null {
  const { fd, format, st, cached, pathSessionId } = params;
  const currentHead = readHeadFingerprintFromFd(fd, cached.headLen);
  if (currentHead.headLen !== cached.headLen || !currentHead.headHash.equals(cached.headHash)) {
    return null;
  }
  // Incremental appends never re-judge exclude-list membership from appended cwd/sessionId;
  // those are determined strictly from the beginning of the conversation file.
  const scan = scanTranscriptFileRange({
    fd,
    format,
    startOffset: cached.offset,
    fileSize: st.size,
    captureHead: false,
    initialRoleState: cached.roleState,
    fallbackAtMs: statToFallbackAtMs(st),
    pathSessionId,
    excludeList: emptyOwnerQuoteExcludeList(),
  });
  const head: FileHeadFingerprint =
    cached.headLen < HEAD_FINGERPRINT_MAX_BYTES && st.size > cached.headLen
      ? readHeadFingerprintFromFd(fd, HEAD_FINGERPRINT_MAX_BYTES)
      : { headLen: cached.headLen, headHash: cached.headHash };
  return {
    kind: "write",
    reindex: false,
    st,
    offset: scan.newOffset,
    head,
    roleState: scan.roleState,
    messages: scan.messages,
    bytesRead: scan.bytesRead,
  };
}

function canAttemptIncremental(
  cached: CachedTranscriptMeta | undefined,
  formatCode: number,
  fdStat: TranscriptStatSnapshot,
  forceReindex: boolean,
): cached is CachedTranscriptMeta {
  return (
    !forceReindex &&
    cached !== undefined &&
    cached.excluded === 0 &&
    cached.format === formatCode &&
    cached.dev === fdStat.dev &&
    cached.ino === fdStat.ino &&
    cached.offset > 0 &&
    fdStat.size >= cached.offset
  );
}

function readUpdateFromOpenFd(params: {
  readonly fd: number;
  readonly format: OwnerQuoteConversationFormat;
  readonly formatCode: number;
  readonly pathSessionId: string;
  readonly cached: CachedTranscriptMeta | undefined;
  readonly excludeList: OwnerQuoteExcludeList;
  readonly forceReindex: boolean;
}): TranscriptDiskUpdate {
  const { fd, format, formatCode, pathSessionId, cached, excludeList, forceReindex } = params;
  const fdStat = toTranscriptStatSnapshot(fstatSync(fd, { bigint: true }));
  if (fdStat === null) return { kind: "unchanged" };
  if (!forceReindex && cached !== undefined && isTranscriptUnchanged(cached, formatCode, fdStat)) {
    return { kind: "unchanged" };
  }
  if (canAttemptIncremental(cached, formatCode, fdStat, forceReindex)) {
    const inc = tryReadIncrementalFromFd({ fd, format, st: fdStat, cached, pathSessionId });
    if (inc !== null) return inc;
  }
  const scan = scanTranscriptFileRange({
    fd,
    format,
    startOffset: 0,
    fileSize: fdStat.size,
    captureHead: true,
    initialRoleState: ROLE_STATE_UNKNOWN,
    fallbackAtMs: statToFallbackAtMs(fdStat),
    pathSessionId,
    excludeList,
  });
  if (scan.excluded) return { kind: "excluded", st: fdStat };
  const head = scan.head ?? readHeadFingerprintFromFd(fd, HEAD_FINGERPRINT_MAX_BYTES);
  return {
    kind: "write",
    reindex: true,
    st: fdStat,
    offset: scan.newOffset,
    head,
    roleState: scan.roleState,
    messages: scan.messages,
    bytesRead: scan.bytesRead,
  };
}

/**
 * Reads either an incremental append or full reindex payload from disk while
 * classifying only transcript-filesystem errors as `transcript_unreadable`.
 */
export function readTranscriptDiskUpdate(params: {
  readonly filePath: string;
  readonly format: OwnerQuoteConversationFormat;
  readonly formatCode: number;
  readonly pathSessionId: string;
  readonly cached: CachedTranscriptMeta | undefined;
  readonly excludeList?: OwnerQuoteExcludeList;
  readonly forceReindex?: boolean;
}): TranscriptDiskUpdate {
  const excludeList = params.excludeList ?? emptyOwnerQuoteExcludeList();
  try {
    return withOpenedReadFd(params.filePath, (fd) =>
      readUpdateFromOpenFd({
        fd,
        format: params.format,
        formatCode: params.formatCode,
        pathSessionId: params.pathSessionId,
        cached: params.cached,
        excludeList,
        forceReindex: params.forceReindex === true,
      }),
    );
  } catch (err: unknown) {
    if (isMissingTranscriptPathError(err)) return { kind: "missing" };
    throw toTranscriptUnreadableError(err);
  }
}
