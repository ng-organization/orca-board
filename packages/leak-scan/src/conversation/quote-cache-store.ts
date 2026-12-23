import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { OwnerQuotePass, ShinglePosting } from "../leak-guard/owner-quote-matcher.ts";
import { PASS_BOTH, type PostingInsertRow, type ShingleHashSeed } from "../shared/shingle-hash.ts";
import { bloomAddHash, computeTargetBloomBytes, flushBloomMetaInTx } from "../shared/sqlite-bloom.ts";
import { runIncrementalVacuumIfNeeded } from "../shared/sqlite-wal-open.ts";
import {
  CACHE_DB_FILENAME, deleteFilesPostingsInDb, insertPostingsBatchInDb, listStoredFilesInDb,
  openOrResetQuoteCacheDb, prepareQuoteStoreStatements, queryPostingsInDb, syncQuoteBloomOffLock,
  upsertStoredFileInDb, type OpenQuoteCacheOptions, type OpenedQuoteCacheDb, type PreparedQuoteStoreStatements,
} from "./quote-cache-db.ts";
import {
  OwnerQuoteCacheError, acquireWriteLockWithHolder, ensureCacheDirWritable, tightenDbFilePermissions,
  toCacheIoError, type OwnerQuoteCacheErrorCode, type OwnerQuoteLockHolder, type OwnerQuoteLockOperation,
  type OwnerQuoteLockProcess,
} from "../shared/sqlite-cache-error.ts";
import { readCacheMetaState, type StoredFileRow, type UpsertFileInput } from "./quote-cache-schema.ts";

export {
  OwnerQuoteCacheError,
  PASS_BOTH,
  type OpenQuoteCacheOptions,
  type OwnerQuoteCacheErrorCode,
  type OwnerQuoteLockHolder,
  type OwnerQuoteLockOperation,
  type OwnerQuoteLockProcess,
  type PostingInsertRow,
  type StoredFileRow,
};

export class QuoteCacheStore {
  seed: ShingleHashSeed;
  excludeHashHex: string;
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly stmts: PreparedQuoteStoreStatements;
  private postingCount: number;
  private writeGen: number;
  private bloom: Uint8Array | null;
  private bloomDirty = false;
  private bloomNeedsRebuild = false;
  private excludeHashDirty = false;
  private deletedPostingsInTx = false;
  private inTx = false;
  private releaseWriteHolder: (() => void) | null = null;

  private constructor(opened: OpenedQuoteCacheDb) {
    this.db = opened.db;
    this.dbPath = opened.dbPath;
    this.seed = opened.seed;
    this.postingCount = opened.postingCount;
    this.writeGen = opened.writeGen;
    this.excludeHashHex = opened.excludeHashHex;
    this.bloom = opened.bloom;
    this.stmts = prepareQuoteStoreStatements(this.db);
  }

  static open(cacheDir: string, options?: OpenQuoteCacheOptions): QuoteCacheStore {
    ensureCacheDirWritable(cacheDir);
    return new QuoteCacheStore(openOrResetQuoteCacheDb(join(cacheDir, CACHE_DB_FILENAME), options));
  }

  close(): void {
    if (this.inTx) this.rollback();
    this.clearWriteHolder();
    this.db.close();
  }

  beginWrite(operation: OwnerQuoteLockOperation = "update"): void {
    if (this.inTx) return;
    this.releaseWriteHolder = acquireWriteLockWithHolder(this.dbPath, operation, () => {
      this.db.exec("BEGIN IMMEDIATE;");
    });
    this.inTx = true;
    try {
      this.reloadMetaLocked();
    } catch (err: unknown) {
      this.rollback();
      throw toCacheIoError(err, this.dbPath);
    }
  }

  commitWrite(options?: { readonly deferBloomResize?: boolean }): void {
    if (!this.inTx) return;
    const shouldVacuum = this.deletedPostingsInTx;
    try {
      this.writeGen += 1;
      this.stmts.stmtPutMeta.run("write_gen", Buffer.from(String(this.writeGen), "utf8"));
      this.syncBloomAndMeta(options?.deferBloomResize === true);
      this.db.exec("COMMIT;");
      this.inTx = false;
      this.deletedPostingsInTx = false;
    } catch (err: unknown) {
      this.rollback();
      throw toCacheIoError(err, this.dbPath);
    }
    try {
      if (shouldVacuum) runIncrementalVacuumIfNeeded(this.db);
    } catch (err: unknown) {
      throw toCacheIoError(err, this.dbPath);
    } finally {
      this.clearWriteHolder();
    }
    tightenDbFilePermissions(this.dbPath);
  }

  rollback(): void {
    if (!this.inTx) {
      this.clearWriteHolder();
      return;
    }
    try {
      this.db.exec("ROLLBACK;");
    } catch (err: unknown) {
      if (!(err instanceof Error)) throw err;
    } finally {
      this.inTx = false;
      this.bloomDirty = false;
      this.bloomNeedsRebuild = false;
      this.excludeHashDirty = false;
      this.deletedPostingsInTx = false;
      this.clearWriteHolder();
    }
  }

  ensureBloomUpToDateOffLock(): void {
    if (this.inTx) return;
    const target = computeTargetBloomBytes(this.postingCount);
    const sizedOk =
      target === 0
        ? this.bloom === null
        : this.bloom !== null && this.bloom.byteLength >= target;
    if (!this.bloomNeedsRebuild && sizedOk) return;
    try {
      const synced = syncQuoteBloomOffLock(this.db, this.dbPath, "update");
      if (synced === null) return;
      this.seed = synced.seed;
      this.postingCount = synced.postingCount;
      this.excludeHashHex = synced.excludeHashHex;
      this.bloom = synced.bloom;
      this.writeGen = synced.writeGen;
      this.bloomDirty = false;
      this.bloomNeedsRebuild = false;
    } catch (err: unknown) {
      throw toCacheIoError(err, this.dbPath);
    }
  }

  refreshReadState(): void {
    if (this.inTx) return;
    try {
      this.reloadMetaLocked();
    } catch (err: unknown) {
      throw toCacheIoError(err, this.dbPath);
    }
  }

  setExcludeHashHex(hex: string): void {
    if (!this.inTx) this.beginWrite();
    if (this.excludeHashHex === hex) return;
    this.excludeHashHex = hex;
    this.excludeHashDirty = true;
  }

  listFiles(): Map<string, StoredFileRow> {
    return listStoredFilesInDb(this.db, this.dbPath);
  }

  upsertFile(input: UpsertFileInput): number {
    if (!this.inTx) this.beginWrite();
    return upsertStoredFileInDb(this.db, input);
  }

  touchFileMeta(fileId: number, rootHash: Buffer, excludeHash: Buffer): void {
    if (!this.inTx) this.beginWrite();
    this.db
      .prepare("UPDATE files SET root_hash = ?, exclude_hash = ? WHERE file_id = ?")
      .run(rootHash, excludeHash, fileId);
  }

  deleteFilesPostingsBatch(fileIds: readonly number[]): void {
    if (fileIds.length === 0) return;
    if (!this.inTx) this.beginWrite();
    const removed = deleteFilesPostingsInDb(this.db, fileIds);
    this.postingCount = Math.max(0, this.postingCount - removed);
    this.deletedPostingsInTx = true;
  }

  deleteFileRecordsBatch(fileIds: readonly number[]): void {
    if (fileIds.length === 0) return;
    this.deleteFilesPostingsBatch(fileIds);
    const placeholders = fileIds.map(() => "?").join(", ");
    this.db.prepare(`DELETE FROM files WHERE file_id IN (${placeholders})`).run(...fileIds);
  }

  createDoc(fileId: number, atMs = Date.now(), hasTs = true): number {
    if (!this.inTx) this.beginWrite();
    const res = this.stmts.stmtInsertDoc.run(fileId, Math.trunc(atMs), hasTs ? 1 : 0);
    return Number(res.lastInsertRowid);
  }

  refreshFallbackDocTimestamps(fileId: number, fallbackAtMs: number): void {
    if (!this.inTx) this.beginWrite();
    this.db
      .prepare("UPDATE docs SET at_ms = ? WHERE file_id = ? AND has_ts = 0")
      .run(Math.trunc(fallbackAtMs), fileId);
  }

  insertPosting(hash: bigint, pass: number, docId: number, pos: number): void {
    if (Number(this.stmts.stmtInsertPosting.run(hash, pass, docId, pos).changes) > 0) {
      this.postingCount += 1;
      if (this.bloom !== null && !this.bloomNeedsRebuild) {
        bloomAddHash(this.bloom, hash);
        this.bloomDirty = true;
      }
    }
  }

  insertPostingsBatch(rows: readonly PostingInsertRow[]): void {
    const res = insertPostingsBatchInDb({
      stmtChunk: this.stmts.stmtInsertPostingChunk,
      stmtSingle: this.stmts.stmtInsertPosting,
      rows,
      bloom: this.bloom,
      bloomNeedsRebuild: this.bloomNeedsRebuild,
    });
    this.postingCount += res.addedCount;
    if (res.touchedBloom) this.bloomDirty = true;
  }

  queryPostings(hash: bigint, passMode: OwnerQuotePass, minAtMs = 0): readonly ShinglePosting[] {
    return queryPostingsInDb({
      stmtSelect: this.stmts.stmtSelectPostings,
      bloom: this.bloom,
      hash,
      passMode,
      minAtMs,
      dbPath: this.dbPath,
    });
  }

  private clearWriteHolder(): void {
    const release = this.releaseWriteHolder;
    this.releaseWriteHolder = null;
    if (release !== null) release();
  }

  private reloadMetaLocked(): void {
    const meta = readCacheMetaState(this.db);
    if (meta === null) throw new OwnerQuoteCacheError("cache_io_error");
    this.seed = meta.seed;
    this.postingCount = meta.postingCount;
    this.writeGen = meta.writeGen;
    this.excludeHashHex = meta.excludeHashHex;
    this.bloom = meta.bloomCorrupt ? null : meta.bloom;
    this.bloomDirty = false;
    this.bloomNeedsRebuild = meta.bloomCorrupt;
    this.excludeHashDirty = false;
  }

  private syncBloomAndMeta(deferBloomResize: boolean): void {
    this.stmts.stmtPutMeta.run("posting_count", Buffer.from(String(this.postingCount), "utf8"));
    if (this.excludeHashDirty) {
      this.stmts.stmtPutMeta.run("exclude_hash", Buffer.from(this.excludeHashHex, "utf8"));
      this.excludeHashDirty = false;
    }
    const next = flushBloomMetaInTx({
      db: this.db,
      stmtPutMeta: this.stmts.stmtPutMeta,
      postingCount: this.postingCount,
      bloom: this.bloom,
      bloomDirty: this.bloomDirty,
      bloomNeedsRebuild: this.bloomNeedsRebuild,
      deferBloomResize,
    });
    this.bloom = next.bloom;
    this.bloomDirty = next.bloomDirty;
    this.bloomNeedsRebuild = next.bloomNeedsRebuild;
  }
}

export function collectStaleRows(
  cached: ReadonlyMap<string, StoredFileRow>,
  seenHashes: ReadonlySet<string>,
  activeRootHashes: ReadonlySet<string>,
  excludeDigestHex: string,
): readonly StoredFileRow[] {
  const out: StoredFileRow[] = [];
  for (const [hashHex, row] of cached.entries()) {
    const isActive = activeRootHashes.has(row.rootHashHex);
    if (isActive ? !seenHashes.has(hashHex) : row.excludeHashHex !== excludeDigestHex) {
      out.push(row);
    }
  }
  return out;
}
