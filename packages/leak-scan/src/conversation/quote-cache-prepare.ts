import {
  comparePostingHashOrder,
  prepareHashedMessageDocs,
  type PostingInsertRow,
  type PreparedDoc,
  type ShingleHashSeed,
} from "../shared/shingle-hash.ts";
import type { DiscoveredFileWithStat } from "./conversation-discovery.ts";
import type { OwnerQuoteExcludeList } from "./exclude-list.ts";
import type { StoredFileRow } from "./quote-cache-schema.ts";
import type { QuoteCacheStore } from "./quote-cache-store.ts";
import {
  ROLE_STATE_MARKED,
  isClaudeTranscriptExcludedByContent,
  isTranscriptUnchanged,
  readTranscriptDiskUpdate,
  type FileHeadFingerprint,
  type TranscriptStatSnapshot,
} from "./transcript-scanner.ts";

const EMPTY_HEAD_HASH = Buffer.alloc(0);

export type PreparedFileAction =
  | {
      readonly kind: "mark_excluded";
      readonly item: DiscoveredFileWithStat;
      readonly baseCached: StoredFileRow | undefined;
      readonly st: TranscriptStatSnapshot;
    }
  | {
      readonly kind: "write_transcript";
      readonly item: DiscoveredFileWithStat;
      readonly baseCached: StoredFileRow | undefined;
      readonly st: TranscriptStatSnapshot;
      readonly offset: number;
      readonly head: FileHeadFingerprint;
      readonly roleState: number;
      readonly reindex: boolean;
      readonly docs: readonly PreparedDoc[];
      readonly bytesRead: number;
    };

export interface PreparedFileOutcome {
  readonly counted: boolean;
  readonly action: PreparedFileAction | null;
  readonly postingCount: number;
}

export interface AcceptedFileAction {
  readonly action: PreparedFileAction;
  readonly liveCached: StoredFileRow | undefined;
}

type OffLockDisposition =
  | { readonly kind: "skip"; readonly counted: boolean }
  | { readonly kind: "excluded"; readonly st: TranscriptStatSnapshot }
  | { readonly kind: "read_disk"; readonly forceReindex: boolean };

export function needsExistingPostingsCleared(
  action: PreparedFileAction,
  cached: StoredFileRow | undefined,
): cached is StoredFileRow {
  if (cached === undefined || cached.excluded !== 0) return false;
  return action.kind === "mark_excluded" || action.reindex;
}

export function collectStaleRows(
  cached: ReadonlyMap<string, StoredFileRow>,
  seenHashes: ReadonlySet<string>,
): readonly StoredFileRow[] {
  const out: StoredFileRow[] = [];
  for (const [hashHex, row] of cached.entries()) {
    if (!seenHashes.has(hashHex)) out.push(row);
  }
  return out;
}

function checkExcludedOnFileStart(
  item: DiscoveredFileWithStat,
  excludeList: OwnerQuoteExcludeList,
): boolean | null {
  if (excludeList.sessions.has(item.file.sessionId)) return true;
  const hasRules = excludeList.cwdPrefixes.length > 0 || excludeList.sessions.size > 0;
  if (item.file.format === "claude_code" && hasRules) {
    return isClaudeTranscriptExcludedByContent({
      filePath: item.file.path,
      pathSessionId: item.file.sessionId,
      excludeList,
    });
  }
  return false;
}

function classifyCachedOffLock(
  item: DiscoveredFileWithStat,
  cached: StoredFileRow,
  excludeList: OwnerQuoteExcludeList,
  excludeChanged: boolean,
): OffLockDisposition {
  const unchanged = isTranscriptUnchanged(cached, item.formatCode, item.st);
  if (!excludeChanged) {
    return unchanged
      ? { kind: "skip", counted: true }
      : { kind: "read_disk", forceReindex: false };
  }
  const nowExcluded = checkExcludedOnFileStart(item, excludeList);
  if (nowExcluded === null) return { kind: "skip", counted: false };
  if (nowExcluded) {
    return cached.excluded === 0 || !unchanged
      ? { kind: "excluded", st: item.st }
      : { kind: "skip", counted: true };
  }
  if (cached.excluded === 1) return { kind: "read_disk", forceReindex: true };
  return unchanged
    ? { kind: "skip", counted: true }
    : { kind: "read_disk", forceReindex: false };
}

function buildExcludedOutcome(
  item: DiscoveredFileWithStat,
  baseCached: StoredFileRow | undefined,
  st: TranscriptStatSnapshot,
): PreparedFileOutcome {
  return {
    counted: true,
    action: { kind: "mark_excluded", item, baseCached, st },
    postingCount: 0,
  };
}

export function prepareSingleFileOffLock(params: {
  readonly item: DiscoveredFileWithStat;
  readonly cached: StoredFileRow | undefined;
  readonly excludeList: OwnerQuoteExcludeList;
  readonly excludeChanged: boolean;
  readonly seed: ShingleHashSeed;
  readonly shingleK: number;
}): PreparedFileOutcome {
  const { item, cached, excludeList, excludeChanged, seed, shingleK } = params;
  if (excludeList.sessions.has(item.file.sessionId)) {
    const sameExcluded =
      cached !== undefined &&
      cached.excluded === 1 &&
      isTranscriptUnchanged(cached, item.formatCode, item.st);
    return sameExcluded
      ? { counted: true, action: null, postingCount: 0 }
      : buildExcludedOutcome(item, cached, item.st);
  }
  let forceReindex = false;
  if (cached !== undefined) {
    const disp = classifyCachedOffLock(item, cached, excludeList, excludeChanged);
    if (disp.kind === "skip") return { counted: disp.counted, action: null, postingCount: 0 };
    if (disp.kind === "excluded") return buildExcludedOutcome(item, cached, disp.st);
    forceReindex = disp.forceReindex;
  }
  const update = readTranscriptDiskUpdate({
    filePath: item.file.path,
    format: item.file.format,
    formatCode: item.formatCode,
    pathSessionId: item.file.sessionId,
    cached,
    excludeList,
    forceReindex,
  });
  if (update.kind === "missing") return { counted: false, action: null, postingCount: 0 };
  if (update.kind === "unchanged") return { counted: true, action: null, postingCount: 0 };
  if (update.kind === "excluded") return buildExcludedOutcome(item, cached, update.st);
  const prepared =
    update.roleState === ROLE_STATE_MARKED
      ? { docs: [], postingCount: 0 }
      : prepareHashedMessageDocs(update.messages, seed, shingleK);
  return {
    counted: true,
    postingCount: prepared.postingCount,
    action: {
      kind: "write_transcript",
      item,
      baseCached: cached,
      st: update.st,
      offset: update.offset,
      head: update.head,
      roleState: update.roleState,
      reindex: update.reindex,
      docs: prepared.docs,
      bytesRead: update.bytesRead,
    },
  };
}

function upsertActionAndCollectPostingsLocked(
  store: QuoteCacheStore,
  action: PreparedFileAction,
  pendingPostings: PostingInsertRow[],
): number {
  if (action.kind === "mark_excluded") {
    store.upsertFile({
      pathHash: action.item.pathHash,
      format: action.item.formatCode,
      dev: action.st.dev,
      ino: action.st.ino,
      size: action.st.size,
      mtimeNs: action.st.mtimeNs,
      offset: 0,
      headLen: 0,
      headHash: EMPTY_HEAD_HASH,
      roleState: 0,
      excluded: 1,
    });
    return 0;
  }
  const fileId = store.upsertFile({
    pathHash: action.item.pathHash,
    format: action.item.formatCode,
    dev: action.st.dev,
    ino: action.st.ino,
    size: action.st.size,
    mtimeNs: action.st.mtimeNs,
    offset: action.offset,
    headLen: action.head.headLen,
    headHash: action.head.headHash,
    roleState: action.roleState,
    excluded: 0,
  });
  if (action.roleState !== ROLE_STATE_MARKED) {
    if (!action.reindex) {
      store.refreshFallbackDocTimestamps(fileId, Number(action.st.mtimeNs / 1_000_000n));
    }
    for (const doc of action.docs) {
      const docId = store.createDoc(fileId, doc.atMs, doc.hasTimestamp);
      for (const p of doc.postings) {
        pendingPostings.push({ hash: p.hash, pass: p.pass, docId, pos: p.pos });
      }
    }
  }
  return action.bytesRead;
}

export function applyAcceptedActionsLocked(
  store: QuoteCacheStore,
  accepted: readonly AcceptedFileAction[],
): number {
  const fileIdsToClear: number[] = [];
  for (const entry of accepted) {
    if (needsExistingPostingsCleared(entry.action, entry.liveCached)) {
      fileIdsToClear.push(entry.liveCached.fileId);
    }
  }
  if (fileIdsToClear.length > 0) store.deleteFilesPostingsBatch(fileIdsToClear);
  const pendingPostings: PostingInsertRow[] = [];
  let committedBytes = 0;
  for (const entry of accepted) {
    committedBytes += upsertActionAndCollectPostingsLocked(store, entry.action, pendingPostings);
  }
  pendingPostings.sort(comparePostingHashOrder);
  store.insertPostingsBatch(pendingPostings);
  return committedBytes;
}
