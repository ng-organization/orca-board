import { createHash, type Hash } from "node:crypto";
import { fstatSync, readSync } from "node:fs";
import type { OwnerQuoteConversationFormat } from "../leak-guard/owner-quote-conversation.ts";
import {
  emptyOwnerQuoteExcludeList,
  readHashOfHeadHash,
  type OwnerQuoteExcludeList,
} from "./exclude-list.ts";
import {
  isMissingTranscriptPathError,
  toTranscriptUnreadableError,
} from "../shared/sqlite-cache-error.ts";
import type { CachedTranscriptMeta } from "./quote-cache-schema.ts";
import {
  READ_CHUNK_BYTES,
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
  type CachedTranscriptMeta,
  type TranscriptStatSnapshot,
};

export type TranscriptDiskUpdate =
  | { readonly kind: "missing" }
  | { readonly kind: "unchanged" }
  | { readonly kind: "excluded"; readonly st: TranscriptStatSnapshot }
  | {
      readonly kind: "write";
      readonly reindex: boolean;
      readonly st: TranscriptStatSnapshot;
      readonly offset: number;
      /** SHA-256 of the file's first `offset` bytes, as they were when parsed. */
      readonly readHash: Buffer;
      readonly roleState: number;
      readonly messages: readonly DatedOwnerMessage[];
      readonly bytesRead: number;
    };

/** Hashes the first `length` bytes chunk by chunk; `null` when the file is shorter than that. */
function hashFilePrefix(fd: number, length: number): Hash | null {
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, length));
  let position = 0;
  while (position < length) {
    const n = readSync(fd, buf, 0, Math.min(buf.length, length - position), position);
    if (n === 0) return null;
    hash.update(buf.subarray(0, n));
    position += n;
  }
  return hash;
}

function scanTranscriptFileRange(params: {
  readonly fd: number;
  readonly format: OwnerQuoteConversationFormat;
  readonly startOffset: number;
  readonly fileSize: number;
  /** Already holds the bytes before `startOffset`; continued over the newly read lines. */
  readonly prefixHash: Hash;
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
  readonly readHash: Buffer;
} {
  const { fd, startOffset, fileSize, prefixHash } = params;
  const ctx = createScanContext(params);
  const state = createLineStreamState();
  readChunksIntoContext({ fd, startOffset, fileSize, consumedHash: prefixHash, ctx, state });
  return {
    excluded: ctx.excluded,
    roleState: ctx.roleState,
    messages: ctx.excluded ? [] : ctx.messages,
    newOffset: startOffset + state.consumedBytes,
    bytesRead: state.consumedBytes,
    readHash: prefixHash.digest(),
  };
}

/**
 * Whether the stored hash covers everything read so far. Rows written before #1411 hash at
 * most the first 4096 bytes, so a rewrite behind them went unnoticed: those are read again.
 */
function hashCoversAllReadBytes(cached: CachedTranscriptMeta): boolean {
  return cached.headLen === cached.offset;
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
    cached.mtimeNs === st.mtimeNs &&
    hashCoversAllReadBytes(cached)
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
  // `st` was taken before this check. A rewrite from here on leaves the row with an outdated
  // stat and the hash of what was parsed, so the next update sees the mismatch and reads it all.
  const prefixHash = hashFilePrefix(fd, cached.offset);
  const storedHash = readHashOfHeadHash(cached.headHash);
  if (prefixHash === null || !prefixHash.copy().digest().equals(storedHash)) return null;
  // Incremental appends never re-judge exclude-list membership from appended cwd/sessionId;
  // those are determined strictly from the beginning of the conversation file.
  const scan = scanTranscriptFileRange({
    fd,
    format,
    startOffset: cached.offset,
    fileSize: st.size,
    prefixHash,
    initialRoleState: cached.roleState,
    fallbackAtMs: statToFallbackAtMs(st),
    pathSessionId,
    excludeList: emptyOwnerQuoteExcludeList(),
  });
  return {
    kind: "write",
    reindex: false,
    st,
    offset: scan.newOffset,
    readHash: scan.readHash,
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
    hashCoversAllReadBytes(cached) &&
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
    prefixHash: createHash("sha256"),
    initialRoleState: ROLE_STATE_UNKNOWN,
    fallbackAtMs: statToFallbackAtMs(fdStat),
    pathSessionId,
    excludeList,
  });
  if (scan.excluded) return { kind: "excluded", st: fdStat };
  return {
    kind: "write",
    reindex: true,
    st: fdStat,
    offset: scan.newOffset,
    readHash: scan.readHash,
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
