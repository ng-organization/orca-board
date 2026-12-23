import {
  comparePostingHashOrder,
  prepareHashedMessageDocs,
  type PostingInsertRow,
  type PreparedDoc,
  type ShingleHashSeed,
} from "../shared/shingle-hash.ts";
import type { DiscoveredFileWithStat } from "./conversation-discovery.ts";
import { isJudgedByList, markJudgedHeadHash, type OwnerQuoteExcludeList } from "./exclude-list.ts";
import type { StoredFileRow } from "./quote-cache-schema.ts";
import type { QuoteCacheStore } from "./quote-cache-store.ts";
import {
  ROLE_STATE_MARKED,
  isClaudeTranscriptExcludedByContent,
  isTranscriptUnchanged,
  readTranscriptDiskUpdate,
  type TranscriptStatSnapshot,
} from "./transcript-scanner.ts";

const EMPTY_HEAD_HASH = Buffer.alloc(0);

export type PreparedFileAction =
  | {
      readonly kind: "touch_meta";
      readonly item: DiscoveredFileWithStat;
      readonly baseCached: StoredFileRow;
      readonly headHash: Buffer;
      readonly excludeHash: Buffer;
    }
  | {
      readonly kind: "mark_excluded";
      readonly item: DiscoveredFileWithStat;
      readonly baseCached: StoredFileRow | undefined;
      readonly st: TranscriptStatSnapshot;
      readonly headHash: Buffer;
      readonly excludeHash: Buffer;
    }
  | {
      readonly kind: "write_transcript";
      readonly item: DiscoveredFileWithStat;
      readonly baseCached: StoredFileRow | undefined;
      readonly st: TranscriptStatSnapshot;
      readonly offset: number;
      readonly headHash: Buffer;
      readonly roleState: number;
      readonly reindex: boolean;
      readonly docs: readonly PreparedDoc[];
      readonly bytesRead: number;
      readonly excludeHash: Buffer;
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
  | { readonly kind: "touch_meta" }
  | { readonly kind: "excluded"; readonly st: TranscriptStatSnapshot }
  | { readonly kind: "read_disk"; readonly forceReindex: boolean };

export function needsExistingPostingsCleared(
  action: PreparedFileAction,
  cached: StoredFileRow | undefined,
): cached is StoredFileRow {
  if (cached === undefined || cached.excluded !== 0) return false;
  if (action.kind === "touch_meta") return false;
  return action.kind === "mark_excluded" || action.reindex;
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
): OffLockDisposition {
  const unchanged = isTranscriptUnchanged(cached, item.formatCode, item.st);
  if (isJudgedByList(excludeList, cached)) {
    if (!unchanged) return { kind: "read_disk", forceReindex: false };
    return cached.rootHashHex !== item.rootHashHex
      ? { kind: "touch_meta" }
      : { kind: "skip", counted: true };
  }
  const nowExcluded = checkExcludedOnFileStart(item, excludeList);
  if (nowExcluded === null) return { kind: "skip", counted: false };
  if (nowExcluded) {
    return cached.excluded === 0 || !unchanged
      ? { kind: "excluded", st: item.st }
      : { kind: "touch_meta" };
  }
  if (cached.excluded === 1) return { kind: "read_disk", forceReindex: true };
  return unchanged ? { kind: "touch_meta" } : { kind: "read_disk", forceReindex: false };
}

function buildExcludedOutcome(
  item: DiscoveredFileWithStat,
  baseCached: StoredFileRow | undefined,
  st: TranscriptStatSnapshot,
  excludeList: OwnerQuoteExcludeList,
  excludeHash: Buffer,
): PreparedFileOutcome {
  const headHash = markJudgedHeadHash(excludeList, { excluded: 1, headHash: EMPTY_HEAD_HASH });
  return {
    counted: true,
    action: { kind: "mark_excluded", item, baseCached, st, headHash, excludeHash },
    postingCount: 0,
  };
}

function buildTouchOutcome(
  item: DiscoveredFileWithStat,
  baseCached: StoredFileRow,
  excludeList: OwnerQuoteExcludeList,
  excludeHash: Buffer,
): PreparedFileOutcome {
  const headHash = markJudgedHeadHash(excludeList, baseCached);
  return {
    counted: true,
    action: { kind: "touch_meta", item, baseCached, headHash, excludeHash },
    postingCount: 0,
  };
}

function buildTouchOrSkipOutcome(
  item: DiscoveredFileWithStat,
  cached: StoredFileRow,
  excludeList: OwnerQuoteExcludeList,
  excludeHash: Buffer,
): PreparedFileOutcome {
  const needsTouch =
    cached.rootHashHex !== item.rootHashHex || !isJudgedByList(excludeList, cached);
  return needsTouch
    ? buildTouchOutcome(item, cached, excludeList, excludeHash)
    : { counted: true, action: null, postingCount: 0 };
}

function resolveCachedFastPath(params: {
  readonly item: DiscoveredFileWithStat;
  readonly cached: StoredFileRow | undefined;
  readonly excludeList: OwnerQuoteExcludeList;
  readonly excludeHash: Buffer;
}): { readonly outcome: PreparedFileOutcome | null; readonly forceReindex: boolean } {
  const { item, cached, excludeList, excludeHash } = params;
  if (excludeList.sessions.has(item.file.sessionId)) {
    const sameExcluded =
      cached !== undefined &&
      cached.excluded === 1 &&
      isTranscriptUnchanged(cached, item.formatCode, item.st);
    const outcome = sameExcluded
      ? buildTouchOrSkipOutcome(item, cached, excludeList, excludeHash)
      : buildExcludedOutcome(item, cached, item.st, excludeList, excludeHash);
    return { outcome, forceReindex: false };
  }
  if (cached === undefined) return { outcome: null, forceReindex: false };
  const disp = classifyCachedOffLock(item, cached, excludeList);
  if (disp.kind === "skip") {
    return { outcome: { counted: disp.counted, action: null, postingCount: 0 }, forceReindex: false };
  }
  if (disp.kind === "touch_meta") {
    return { outcome: buildTouchOutcome(item, cached, excludeList, excludeHash), forceReindex: false };
  }
  if (disp.kind === "excluded") {
    const outcome = buildExcludedOutcome(item, cached, disp.st, excludeList, excludeHash);
    return { outcome, forceReindex: false };
  }
  return { outcome: null, forceReindex: disp.forceReindex };
}

export function prepareSingleFileOffLock(params: {
  readonly item: DiscoveredFileWithStat;
  readonly cached: StoredFileRow | undefined;
  readonly excludeList: OwnerQuoteExcludeList;
  readonly excludeHash: Buffer;
  readonly seed: ShingleHashSeed;
  readonly shingleK: number;
}): PreparedFileOutcome {
  const { item, cached, excludeList, excludeHash, seed, shingleK } = params;
  const fast = resolveCachedFastPath({ item, cached, excludeList, excludeHash });
  if (fast.outcome !== null) return fast.outcome;

  const update = readTranscriptDiskUpdate({
    filePath: item.file.path,
    format: item.file.format,
    formatCode: item.formatCode,
    pathSessionId: item.file.sessionId,
    cached,
    excludeList,
    forceReindex: fast.forceReindex,
  });
  if (update.kind === "missing") return { counted: false, action: null, postingCount: 0 };
  if (update.kind === "unchanged") {
    return cached !== undefined
      ? buildTouchOrSkipOutcome(item, cached, excludeList, excludeHash)
      : { counted: true, action: null, postingCount: 0 };
  }
  if (update.kind === "excluded") {
    return buildExcludedOutcome(item, cached, update.st, excludeList, excludeHash);
  }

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
      headHash: markJudgedHeadHash(excludeList, { excluded: 0, headHash: update.readHash }),
      roleState: update.roleState,
      reindex: update.reindex,
      docs: prepared.docs,
      bytesRead: update.bytesRead,
      excludeHash,
    },
  };
}

function upsertActionAndCollectPostingsLocked(
  store: QuoteCacheStore,
  action: PreparedFileAction,
  pendingPostings: PostingInsertRow[],
): number {
  if (action.kind === "touch_meta") {
    const { item, baseCached, headHash, excludeHash } = action;
    if (headHash.equals(baseCached.headHash)) {
      store.touchFileMeta(baseCached.fileId, item.rootHash, excludeHash);
    } else {
      const { pathHash, rootHash } = item;
      store.upsertFile({ ...baseCached, pathHash, rootHash, excludeHash, headHash });
    }
    return 0;
  }
  const { item, st, headHash, excludeHash } = action;
  const { pathHash, rootHash, formatCode: format } = item;
  const row = { ...st, pathHash, rootHash, excludeHash, format, headHash };
  if (action.kind === "mark_excluded") {
    store.upsertFile({ ...row, offset: 0, headLen: 0, roleState: 0, excluded: 1 });
    return 0;
  }
  const { offset, roleState } = action;
  const fileId = store.upsertFile({ ...row, offset, headLen: offset, roleState, excluded: 0 });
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
