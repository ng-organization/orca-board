import { areSeedsEqual, type ShingleHashSeed } from "../shared/shingle-hash.ts";
import { collectDiscoveredTranscriptStats } from "./conversation-discovery.ts";
import { emptyOwnerQuoteExcludeList, type OwnerQuoteExcludeList } from "./exclude-list.ts";
import {
  OwnerQuoteCacheError,
  collectCanonicalRootHashes,
  toCacheIoError,
  yieldToPendingWriteWaiters,
} from "../shared/sqlite-cache-error.ts";
import {
  applyAcceptedActionsLocked,
  needsExistingPostingsCleared,
  prepareSingleFileOffLock,
  type AcceptedFileAction,
  type PreparedFileAction,
} from "./quote-cache-prepare.ts";
import { isSameCachedRow } from "./quote-cache-schema.ts";
import { collectStaleRows, type QuoteCacheStore, type StoredFileRow } from "./quote-cache-store.ts";

const MAX_BATCH_ACTIONS = 32;
const MAX_BATCH_POSTINGS = 32_000;
const MAX_DELETE_BATCH_FILES = 4;
const MAX_SYNC_PASSES = 6;
const MAX_FALLBACK_LOCKED_FILES = 8;
const MAX_FALLBACK_LOCKED_POSTINGS = 16_000;

export interface SyncStoreOptions {
  readonly excludeList?: OwnerQuoteExcludeList;
}

interface SyncPassContext {
  readonly store: QuoteCacheStore;
  readonly roots: readonly string[];
  readonly activeRootHashes: ReadonlySet<string>;
  readonly shingleK: number;
  readonly excludeList: OwnerQuoteExcludeList;
  readonly excludeHash: Buffer;
}

function commitPreparedBatch(
  store: QuoteCacheStore,
  batch: readonly PreparedFileAction[],
  batchSeed: ShingleHashSeed,
): { readonly committedBytes: number; readonly hadConflict: boolean } {
  store.beginWrite("update");
  try {
    if (!areSeedsEqual(store.seed, batchSeed)) {
      store.rollback();
      return { committedBytes: 0, hadConflict: true };
    }
    const liveCachedFiles = store.listFiles();
    const accepted: AcceptedFileAction[] = [];
    let hadConflict = false;
    for (const action of batch) {
      const liveCached = liveCachedFiles.get(action.item.pathHashHex);
      if (!isSameCachedRow(action.baseCached, liveCached)) {
        hadConflict = true;
        continue;
      }
      accepted.push({ action, liveCached });
    }
    if (accepted.length === 0) {
      store.rollback();
      return { committedBytes: 0, hadConflict };
    }
    const committedBytes = applyAcceptedActionsLocked(store, accepted);
    store.commitWrite({ deferBloomResize: true });
    return { committedBytes, hadConflict };
  } catch (err: unknown) {
    store.rollback();
    throw toCacheIoError(err, store.dbPath);
  }
}

function pruneStaleBatchLocked(store: QuoteCacheStore, chunk: readonly StoredFileRow[]): boolean {
  store.beginWrite("update");
  try {
    const liveCached = store.listFiles();
    const fileIdsToDelete: number[] = [];
    let hadConflict = false;
    for (const stale of chunk) {
      const live = liveCached.get(stale.pathHashHex);
      if (live === undefined) continue;
      if (!isSameCachedRow(stale, live)) {
        hadConflict = true;
        continue;
      }
      fileIdsToDelete.push(live.fileId);
    }
    if (fileIdsToDelete.length > 0) {
      store.deleteFileRecordsBatch(fileIdsToDelete);
      store.commitWrite({ deferBloomResize: true });
    } else {
      store.rollback();
    }
    return hadConflict;
  } catch (err: unknown) {
    store.rollback();
    throw toCacheIoError(err, store.dbPath);
  }
}

function pruneStaleFilesAndSyncExcludeHash(
  store: QuoteCacheStore,
  staleRows: readonly StoredFileRow[],
  excludeDigestHex: string,
): boolean {
  let hadConflict = false;
  for (let i = 0; i < staleRows.length; i += MAX_DELETE_BATCH_FILES) {
    const chunk = staleRows.slice(i, i + MAX_DELETE_BATCH_FILES);
    if (pruneStaleBatchLocked(store, chunk)) hadConflict = true;
    yieldToPendingWriteWaiters(store.dbPath);
  }
  if (hadConflict) return true;
  store.refreshReadState();
  if (store.excludeHashHex === excludeDigestHex) return false;
  store.beginWrite("update");
  try {
    if (store.excludeHashHex !== excludeDigestHex) {
      store.setExcludeHashHex(excludeDigestHex);
      store.commitWrite({ deferBloomResize: true });
    } else {
      store.rollback();
    }
    return false;
  } catch (err: unknown) {
    store.rollback();
    throw toCacheIoError(err, store.dbPath);
  }
}

function shouldFlushBatch(actions: number, postings: number, deletes: number): boolean {
  return (
    actions >= MAX_BATCH_ACTIONS ||
    postings >= MAX_BATCH_POSTINGS ||
    deletes >= MAX_DELETE_BATCH_FILES
  );
}

function finalizeStalePruning(
  ctx: SyncPassContext,
  initialCached: ReadonlyMap<string, StoredFileRow>,
  seenHashes: ReadonlySet<string>,
): boolean {
  const { store, activeRootHashes, excludeList } = ctx;
  const staleRows = collectStaleRows(initialCached, seenHashes, activeRootHashes, excludeList.digestHex);
  if (staleRows.length === 0 && store.excludeHashHex === excludeList.digestHex) return false;
  return pruneStaleFilesAndSyncExcludeHash(store, staleRows, excludeList.digestHex);
}

function runSingleSyncPass(ctx: SyncPassContext): {
  readonly files: number;
  readonly bytesRead: number;
  readonly hadConflict: boolean;
} {
  const { store, roots, shingleK, excludeList, excludeHash } = ctx;
  store.refreshReadState();
  const initialCached = store.listFiles();
  const items = collectDiscoveredTranscriptStats(roots);
  const seenHashes = new Set<string>();
  const state = { files: 0, bytesRead: 0, hadConflict: false };
  let currentCached = initialCached;
  let currentSeed = store.seed;
  let batch: PreparedFileAction[] = [];
  let batchPostings = 0;
  let batchDeletes = 0;

  const flushBatch = (): void => {
    if (batch.length === 0) return;
    const res = commitPreparedBatch(store, batch, currentSeed);
    state.bytesRead += res.committedBytes;
    if (res.hadConflict) state.hadConflict = true;
    batch = [];
    batchPostings = 0;
    batchDeletes = 0;
    yieldToPendingWriteWaiters(store.dbPath);
    store.refreshReadState();
    currentSeed = store.seed;
    currentCached = store.listFiles();
  };

  for (const item of items) {
    seenHashes.add(item.pathHashHex);
    const cached = currentCached.get(item.pathHashHex);
    const prepared = prepareSingleFileOffLock({
      item, cached, excludeList, excludeHash, seed: currentSeed, shingleK,
    });
    if (prepared.counted) state.files += 1;
    if (prepared.action === null) continue;
    batch.push(prepared.action);
    batchPostings += prepared.postingCount;
    if (needsExistingPostingsCleared(prepared.action, cached)) batchDeletes += 1;
    if (shouldFlushBatch(batch.length, batchPostings, batchDeletes)) flushBatch();
  }
  flushBatch();

  if (!state.hadConflict && finalizeStalePruning(ctx, initialCached, seenHashes)) {
    state.hadConflict = true;
  }
  return state;
}

function collectRemainingPlanLocked(ctx: SyncPassContext): {
  readonly files: number;
  readonly accepted: readonly AcceptedFileAction[];
  readonly staleIds: readonly number[];
} | null {
  const { store, roots, activeRootHashes, shingleK, excludeList, excludeHash } = ctx;
  const liveCached = store.listFiles();
  const seenHashes = new Set<string>();
  const accepted: AcceptedFileAction[] = [];
  let files = 0;
  let totalPostings = 0;
  let totalDeletes = 0;

  for (const item of collectDiscoveredTranscriptStats(roots)) {
    seenHashes.add(item.pathHashHex);
    const cached = liveCached.get(item.pathHashHex);
    const prepared = prepareSingleFileOffLock({
      item, cached, excludeList, excludeHash, seed: store.seed, shingleK,
    });
    if (prepared.counted) files += 1;
    if (prepared.action === null) continue;
    accepted.push({ action: prepared.action, liveCached: cached });
    totalPostings += prepared.postingCount;
    if (needsExistingPostingsCleared(prepared.action, cached)) totalDeletes += 1;
    if (
      accepted.length > MAX_FALLBACK_LOCKED_FILES ||
      totalPostings > MAX_FALLBACK_LOCKED_POSTINGS ||
      totalDeletes > MAX_DELETE_BATCH_FILES
    ) {
      return null;
    }
  }
  const staleIds = collectStaleRows(liveCached, seenHashes, activeRootHashes, excludeList.digestHex)
    .map((row) => row.fileId);
  if (totalDeletes + staleIds.length > MAX_DELETE_BATCH_FILES) return null;
  return { files, accepted, staleIds };
}

/**
 * Fallback executed when all `MAX_SYNC_PASSES` optimistic passes encountered
 * concurrent row mutations: acquires a bounded short write lock (`busyTimeoutMs`)
 * to reconcile small remaining deltas, or fails closed (`SQLITE_BUSY`) if the
 * remaining work exceeds the short-lock budget—never silently returning unsynced quotes.
 */
function reconcileRemainingSyncLocked(ctx: SyncPassContext): {
  readonly files: number;
  readonly bytesRead: number;
} {
  const { store, excludeList } = ctx;
  store.beginWrite("update");
  try {
    const plan = collectRemainingPlanLocked(ctx);
    if (plan === null) {
      store.rollback();
      throw toCacheIoError(
        new OwnerQuoteCacheError("cache_io_error", "SQLITE_BUSY"),
        store.dbPath,
      );
    }
    const bytesRead =
      plan.accepted.length > 0 ? applyAcceptedActionsLocked(store, plan.accepted) : 0;
    if (plan.staleIds.length > 0) store.deleteFileRecordsBatch(plan.staleIds);
    const excludeNeedsSync = store.excludeHashHex !== excludeList.digestHex;
    if (excludeNeedsSync) store.setExcludeHashHex(excludeList.digestHex);
    if (plan.accepted.length > 0 || plan.staleIds.length > 0 || excludeNeedsSync) {
      store.commitWrite({ deferBloomResize: true });
    } else {
      store.rollback();
    }
    return { files: plan.files, bytesRead };
  } catch (err: unknown) {
    store.rollback();
    throw toCacheIoError(err, store.dbPath);
  }
}

export function syncStoreWithRoots(
  store: QuoteCacheStore,
  roots: readonly string[],
  shingleK: number,
  options?: SyncStoreOptions,
): { readonly files: number; readonly bytesRead: number } {
  const excludeList = options?.excludeList ?? emptyOwnerQuoteExcludeList();
  const ctx: SyncPassContext = {
    store,
    roots,
    activeRootHashes: collectCanonicalRootHashes(roots),
    shingleK,
    excludeList,
    excludeHash: Buffer.from(excludeList.digestHex, "hex"),
  };
  let totalBytesRead = 0;
  let lastFiles = 0;
  let syncedCleanly = false;
  for (let pass = 0; pass < MAX_SYNC_PASSES; pass += 1) {
    const res = runSingleSyncPass(ctx);
    totalBytesRead += res.bytesRead;
    lastFiles = res.files;
    if (!res.hadConflict) {
      syncedCleanly = true;
      break;
    }
  }
  if (!syncedCleanly) {
    const fallback = reconcileRemainingSyncLocked(ctx);
    totalBytesRead += fallback.bytesRead;
    lastFiles = fallback.files;
  }
  store.ensureBloomUpToDateOffLock();
  return { files: lastFiles, bytesRead: totalBytesRead };
}
