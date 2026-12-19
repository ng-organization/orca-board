import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import type { OwnerQuoteConversationFormat } from "../leak-guard/owner-quote-conversation.ts";
import { discoverConversationFiles, type DiscoveredConversationFile } from "./conversation-discovery.ts";
import { emptyOwnerQuoteExcludeList, type OwnerQuoteExcludeList } from "./exclude-list.ts";
import {
  isMissingTranscriptPathError, toCacheIoError, toTranscriptUnreadableError, yieldToPendingWriteWaiters,
} from "./quote-cache-lock.ts";
import { isSameCachedRow } from "./quote-cache-schema.ts";
import type { PostingInsertRow, QuoteCacheStore, StoredFileRow } from "./quote-cache-store.ts";
import {
  areSeedsEqual, comparePostingHashOrder, prepareHashedMessageDocs,
  type PreparedDoc, type ShingleHashSeed,
} from "./shingle-hash.ts";
import {
  ROLE_STATE_MARKED, isClaudeTranscriptExcludedByContent, isTranscriptUnchanged,
  readTranscriptDiskUpdate, toTranscriptStatSnapshot,
  type FileHeadFingerprint, type TranscriptStatSnapshot,
} from "./transcript-scanner.ts";

const FORMAT_CLAUDE = 1;
const FORMAT_AGY = 2;
const EMPTY_HEAD_HASH = Buffer.alloc(0);
const MAX_BATCH_ACTIONS = 32;
const MAX_BATCH_POSTINGS = 32_000;
const MAX_SYNC_PASSES = 6;

export interface SyncStoreOptions {
  readonly excludeList?: OwnerQuoteExcludeList;
}

interface DiscoveredFileWithStat {
  readonly file: DiscoveredConversationFile;
  readonly st: TranscriptStatSnapshot;
  readonly pathHash: Buffer;
  readonly pathHashHex: string;
  readonly formatCode: number;
}

type PreparedFileAction =
  | { readonly kind: "mark_excluded"; readonly item: DiscoveredFileWithStat; readonly baseCached: StoredFileRow | undefined; readonly st: TranscriptStatSnapshot }
  | {
      readonly kind: "write_transcript"; readonly item: DiscoveredFileWithStat; readonly baseCached: StoredFileRow | undefined;
      readonly st: TranscriptStatSnapshot; readonly offset: number; readonly head: FileHeadFingerprint;
      readonly roleState: number; readonly reindex: boolean; readonly docs: readonly PreparedDoc[]; readonly bytesRead: number;
    };

function encodeFormat(format: OwnerQuoteConversationFormat): number {
  return format === "claude_code" ? FORMAT_CLAUDE : FORMAT_AGY;
}

function hashCanonicalPath(filePath: string): Buffer {
  return createHash("sha256").update(filePath, "utf8").digest();
}

function statFileQuietly(filePath: string): TranscriptStatSnapshot | null {
  try {
    const snap = toTranscriptStatSnapshot(statSync(filePath, { bigint: true }));
    if (snap === null) return null;
    accessSync(filePath, constants.R_OK);
    return snap;
  } catch (err: unknown) {
    if (isMissingTranscriptPathError(err)) return null;
    throw toTranscriptUnreadableError(err);
  }
}

function collectDiscoveredStats(roots: readonly string[]): readonly DiscoveredFileWithStat[] {
  const out: DiscoveredFileWithStat[] = [];
  for (const file of discoverConversationFiles(roots)) {
    const st = statFileQuietly(file.path);
    if (st === null) continue;
    const pathHash = hashCanonicalPath(file.path);
    out.push({ file, st, pathHash, pathHashHex: pathHash.toString("hex"), formatCode: encodeFormat(file.format) });
  }
  return out;
}

function checkExcludedOnFileStart(item: DiscoveredFileWithStat, excludeList: OwnerQuoteExcludeList): boolean | null {
  if (excludeList.sessions.has(item.file.sessionId)) return true;
  if (item.file.format === "claude_code" && (excludeList.cwdPrefixes.length > 0 || excludeList.sessions.size > 0)) {
    return isClaudeTranscriptExcludedByContent({ filePath: item.file.path, pathSessionId: item.file.sessionId, excludeList });
  }
  return false;
}

type OffLockDisposition =
  | { readonly kind: "skip"; readonly counted: boolean }
  | { readonly kind: "excluded"; readonly st: TranscriptStatSnapshot }
  | { readonly kind: "read_disk"; readonly forceReindex: boolean };

function classifyCachedOffLock(
  item: DiscoveredFileWithStat, cached: StoredFileRow, excludeList: OwnerQuoteExcludeList, excludeChanged: boolean,
): OffLockDisposition {
  const unchanged = isTranscriptUnchanged(cached, item.formatCode, item.st);
  if (!excludeChanged) return unchanged ? { kind: "skip", counted: true } : { kind: "read_disk", forceReindex: false };
  const nowExcluded = checkExcludedOnFileStart(item, excludeList);
  if (nowExcluded === null) return { kind: "skip", counted: false };
  if (nowExcluded) return cached.excluded === 0 || !unchanged ? { kind: "excluded", st: item.st } : { kind: "skip", counted: true };
  if (cached.excluded === 1) return { kind: "read_disk", forceReindex: true };
  return unchanged ? { kind: "skip", counted: true } : { kind: "read_disk", forceReindex: false };
}

function prepareSingleFileOffLock(params: {
  readonly item: DiscoveredFileWithStat; readonly cached: StoredFileRow | undefined;
  readonly excludeList: OwnerQuoteExcludeList; readonly excludeChanged: boolean;
  readonly seed: ShingleHashSeed; readonly shingleK: number;
}): { readonly counted: boolean; readonly action: PreparedFileAction | null; readonly postingCount: number } {
  const { item, cached, excludeList, excludeChanged, seed, shingleK } = params;
  if (excludeList.sessions.has(item.file.sessionId)) {
    const sameExcluded = cached !== undefined && cached.excluded === 1 && isTranscriptUnchanged(cached, item.formatCode, item.st);
    const action: PreparedFileAction | null = sameExcluded ? null : { kind: "mark_excluded", item, baseCached: cached, st: item.st };
    return { counted: true, action, postingCount: 0 };
  }
  let forceReindex = false;
  if (cached !== undefined) {
    const disp = classifyCachedOffLock(item, cached, excludeList, excludeChanged);
    if (disp.kind === "skip") return { counted: disp.counted, action: null, postingCount: 0 };
    if (disp.kind === "excluded") return { counted: true, action: { kind: "mark_excluded", item, baseCached: cached, st: disp.st }, postingCount: 0 };
    forceReindex = disp.forceReindex;
  }
  const update = readTranscriptDiskUpdate({
    filePath: item.file.path, format: item.file.format, formatCode: item.formatCode,
    pathSessionId: item.file.sessionId, cached, excludeList, forceReindex,
  });
  if (update.kind === "missing") return { counted: false, action: null, postingCount: 0 };
  if (update.kind === "unchanged") return { counted: true, action: null, postingCount: 0 };
  if (update.kind === "excluded") return { counted: true, action: { kind: "mark_excluded", item, baseCached: cached, st: update.st }, postingCount: 0 };
  const prepared = update.roleState === ROLE_STATE_MARKED ? { docs: [], postingCount: 0 } : prepareHashedMessageDocs(update.messages, seed, shingleK);
  return {
    counted: true, postingCount: prepared.postingCount,
    action: {
      kind: "write_transcript", item, baseCached: cached, st: update.st, offset: update.offset,
      head: update.head, roleState: update.roleState, reindex: update.reindex, docs: prepared.docs, bytesRead: update.bytesRead,
    },
  };
}

function applyPreparedActionLocked(
  store: QuoteCacheStore, action: PreparedFileAction, liveCached: StoredFileRow | undefined, pendingPostings: PostingInsertRow[],
): number {
  if (action.kind === "mark_excluded") {
    if (liveCached !== undefined && liveCached.excluded === 0) store.deleteFilePostings(liveCached.fileId);
    store.upsertFile({
      pathHash: action.item.pathHash, format: action.item.formatCode, dev: action.st.dev, ino: action.st.ino,
      size: action.st.size, mtimeNs: action.st.mtimeNs, offset: 0, headLen: 0, headHash: EMPTY_HEAD_HASH, roleState: 0, excluded: 1,
    });
    return 0;
  }
  if (action.reindex && liveCached !== undefined) store.deleteFilePostings(liveCached.fileId);
  const fileId = store.upsertFile({
    pathHash: action.item.pathHash, format: action.item.formatCode, dev: action.st.dev, ino: action.st.ino,
    size: action.st.size, mtimeNs: action.st.mtimeNs, offset: action.offset, headLen: action.head.headLen,
    headHash: action.head.headHash, roleState: action.roleState, excluded: 0,
  });
  if (action.roleState !== ROLE_STATE_MARKED) {
    if (!action.reindex) store.refreshFallbackDocTimestamps(fileId, Number(action.st.mtimeNs / 1_000_000n));
    for (const doc of action.docs) {
      const docId = store.createDoc(fileId, doc.atMs, doc.hasTimestamp);
      for (const p of doc.postings) pendingPostings.push({ hash: p.hash, pass: p.pass, docId, pos: p.pos });
    }
  }
  return action.bytesRead;
}

function commitPreparedBatch(
  store: QuoteCacheStore, batch: readonly PreparedFileAction[], batchSeed: ShingleHashSeed,
): { readonly committedBytes: number; readonly hadConflict: boolean } {
  store.beginWrite("update");
  try {
    if (!areSeedsEqual(store.seed, batchSeed)) { store.rollback(); return { committedBytes: 0, hadConflict: true }; }
    const liveCachedFiles = store.listFiles();
    const pendingPostings: PostingInsertRow[] = [];
    let wroteAny = false;
    let committedBytes = 0;
    let hadConflict = false;
    for (const action of batch) {
      const liveCached = liveCachedFiles.get(action.item.pathHashHex);
      if (!isSameCachedRow(action.baseCached, liveCached)) { hadConflict = true; continue; }
      committedBytes += applyPreparedActionLocked(store, action, liveCached, pendingPostings);
      wroteAny = true;
    }
    if (wroteAny) {
      pendingPostings.sort(comparePostingHashOrder);
      store.insertPostingsBatch(pendingPostings);
      store.commitWrite({ deferBloomResize: true });
    } else store.rollback();
    return { committedBytes, hadConflict };
  } catch (err: unknown) {
    store.rollback();
    throw toCacheIoError(err, store.dbPath);
  }
}

function commitPruneAndExcludeHash(store: QuoteCacheStore, staleRows: readonly StoredFileRow[], excludeDigestHex: string): void {
  store.beginWrite("update");
  try {
    const liveCached = store.listFiles();
    let changed = false;
    for (const stale of staleRows) {
      const live = liveCached.get(stale.pathHashHex);
      if (live !== undefined && isSameCachedRow(stale, live)) { store.deleteFileRecord(live.fileId); changed = true; }
    }
    if (store.excludeHashHex !== excludeDigestHex) { store.setExcludeHashHex(excludeDigestHex); changed = true; }
    if (changed) store.commitWrite({ deferBloomResize: true });
    else store.rollback();
  } catch (err: unknown) {
    store.rollback();
    throw toCacheIoError(err, store.dbPath);
  }
}

function runSingleSyncPass(
  store: QuoteCacheStore, roots: readonly string[], shingleK: number, excludeList: OwnerQuoteExcludeList,
): { readonly files: number; readonly bytesRead: number; readonly hadConflict: boolean } {
  store.refreshReadState();
  const items = collectDiscoveredStats(roots);
  const initialCached = store.listFiles();
  let currentCached = initialCached;
  let currentSeed = store.seed;
  const excludeChanged = store.excludeHashHex !== excludeList.digestHex;
  const seenHashes = new Set<string>();
  const state = { files: 0, bytesRead: 0, hadConflict: false };
  let batch: PreparedFileAction[] = [];
  let batchPostings = 0;

  const flushBatch = (): void => {
    if (batch.length === 0) return;
    const res = commitPreparedBatch(store, batch, currentSeed);
    state.bytesRead += res.committedBytes;
    if (res.hadConflict) state.hadConflict = true;
    batch = [];
    batchPostings = 0;
    yieldToPendingWriteWaiters(store.dbPath);
    store.refreshReadState();
    currentSeed = store.seed;
    currentCached = store.listFiles();
  };

  for (const item of items) {
    seenHashes.add(item.pathHashHex);
    const prepared = prepareSingleFileOffLock({
      item, cached: currentCached.get(item.pathHashHex), excludeList, excludeChanged, seed: currentSeed, shingleK,
    });
    if (prepared.counted) state.files += 1;
    if (prepared.action !== null) {
      batch.push(prepared.action);
      batchPostings += prepared.postingCount;
      if (batch.length >= MAX_BATCH_ACTIONS || batchPostings >= MAX_BATCH_POSTINGS) flushBatch();
    }
  }
  flushBatch();

  const staleRows = [...initialCached.entries()].filter(([h]) => !seenHashes.has(h)).map(([, row]) => row);
  if (!state.hadConflict && (staleRows.length > 0 || store.excludeHashHex !== excludeList.digestHex)) {
    commitPruneAndExcludeHash(store, staleRows, excludeList.digestHex);
  }
  return state;
}

export function syncStoreWithRoots(
  store: QuoteCacheStore, roots: readonly string[], shingleK: number, options?: SyncStoreOptions,
): { readonly files: number; readonly bytesRead: number } {
  const excludeList = options?.excludeList ?? emptyOwnerQuoteExcludeList();
  let totalBytesRead = 0;
  let lastFiles = 0;
  for (let pass = 0; pass < MAX_SYNC_PASSES; pass += 1) {
    const res = runSingleSyncPass(store, roots, shingleK, excludeList);
    totalBytesRead += res.bytesRead;
    lastFiles = res.files;
    if (!res.hadConflict) break;
  }
  store.ensureBloomUpToDateOffLock();
  return { files: lastFiles, bytesRead: totalBytesRead };
}
