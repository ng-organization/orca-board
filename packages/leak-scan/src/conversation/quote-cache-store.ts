import { join } from "node:path";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import type { OwnerQuotePass, ShinglePosting } from "../leak-guard/owner-quote-matcher.ts";
import {
  CACHE_DB_FILENAME, OwnerQuoteCacheError, acquireWriteLockWithHolder, computeBloomSha256,
  ensureCacheDirWritable, openOrResetQuoteCacheDb, parseStoredFileRow, readCacheMetaState,
  rebuildAndPersistBloomInTx, syncQuoteBloomOffLock, tightenDbFilePermissions, toCacheIoError, toSafeNumber,
  type OpenQuoteCacheOptions, type OpenedQuoteCacheDb, type OwnerQuoteCacheErrorCode,
  type OwnerQuoteLockHolder, type OwnerQuoteLockOperation, type StoredFileRow,
} from "./quote-cache-db.ts";
import { UPSERT_FILE_SQL, type UpsertFileInput } from "./quote-cache-schema.ts";
import {
  PASS_BOTH, PASS_PROSE_ONLY, PASS_RAW_ONLY, bloomAddHash, bloomMayContainHash,
  computeTargetBloomBytes, type PostingInsertRow, type ShingleHashSeed,
} from "./shingle-hash.ts";

export {
  OwnerQuoteCacheError, PASS_BOTH,
  type OpenQuoteCacheOptions, type OwnerQuoteCacheErrorCode,
  type OwnerQuoteLockHolder, type OwnerQuoteLockOperation, type PostingInsertRow, type StoredFileRow,
};

const INSERT_POSTING_CHUNK_ROWS = 64;
const INSERT_POSTING_CHUNK_SQL = `INSERT OR IGNORE INTO postings (hash, pass, doc_id, pos) VALUES ${Array.from(
  { length: INSERT_POSTING_CHUNK_ROWS }, () => "(?, ?, ?, ?)",
).join(", ")}`;

export class QuoteCacheStore {
  seed: ShingleHashSeed;
  excludeHashHex: string;
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly stmtInsertDoc: StatementSync;
  private readonly stmtInsertPosting: StatementSync;
  private readonly stmtInsertPostingChunk: StatementSync;
  private readonly stmtSelectPostings: StatementSync;
  private readonly stmtPutMeta: StatementSync;
  private postingCount: number;
  private writeGen: number;
  private bloom: Uint8Array | null;
  private bloomDirty = false;
  private bloomNeedsRebuild = false;
  private excludeHashDirty = false;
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
    this.stmtInsertDoc = this.db.prepare("INSERT INTO docs (file_id, at_ms, has_ts) VALUES (?, ?, ?)");
    this.stmtInsertPosting = this.db.prepare("INSERT OR IGNORE INTO postings (hash, pass, doc_id, pos) VALUES (?, ?, ?, ?)");
    this.stmtInsertPostingChunk = this.db.prepare(INSERT_POSTING_CHUNK_SQL);
    this.stmtSelectPostings = this.db.prepare(
      "SELECT p.pass, p.doc_id, p.pos FROM postings p JOIN docs d ON d.doc_id = p.doc_id WHERE p.hash = ? AND d.at_ms >= ?",
    );
    this.stmtPutMeta = this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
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
    this.releaseWriteHolder = acquireWriteLockWithHolder(this.dbPath, operation, () => { this.db.exec("BEGIN IMMEDIATE;"); });
    this.inTx = true;
    try { this.reloadMetaLocked(); } catch (err: unknown) { this.rollback(); throw toCacheIoError(err, this.dbPath); }
  }

  commitWrite(options?: { readonly deferBloomResize?: boolean }): void {
    if (!this.inTx) return;
    try {
      this.writeGen += 1;
      this.stmtPutMeta.run("write_gen", Buffer.from(String(this.writeGen), "utf8"));
      this.syncBloomAndMeta(options?.deferBloomResize === true);
      this.db.exec("COMMIT;");
      this.inTx = false;
    } catch (err: unknown) {
      this.rollback();
      throw toCacheIoError(err, this.dbPath);
    }
    this.clearWriteHolder();
    tightenDbFilePermissions(this.dbPath);
  }

  rollback(): void {
    if (!this.inTx) { this.clearWriteHolder(); return; }
    try { this.db.exec("ROLLBACK;"); } catch (err: unknown) { if (!(err instanceof Error)) throw err; }
    finally {
      this.inTx = false;
      this.bloomDirty = false;
      this.bloomNeedsRebuild = false;
      this.excludeHashDirty = false;
      this.clearWriteHolder();
    }
  }

  ensureBloomUpToDateOffLock(): void {
    if (this.inTx) return;
    const target = computeTargetBloomBytes(this.postingCount);
    if (!this.bloomNeedsRebuild && (target === 0 ? this.bloom === null : this.bloom !== null && this.bloom.byteLength >= target)) return;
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
    try { this.reloadMetaLocked(); } catch (err: unknown) { throw toCacheIoError(err, this.dbPath); }
  }

  setExcludeHashHex(hex: string): void {
    this.beginWrite();
    if (this.excludeHashHex === hex) return;
    this.excludeHashHex = hex;
    this.excludeHashDirty = true;
  }

  listFiles(): Map<string, StoredFileRow> {
    try {
      const stmt = this.db.prepare(
        "SELECT file_id, path_hash, format, dev, ino, size, mtime_ns, offset, head_len, head_hash, role_state, excluded FROM files",
      );
      stmt.setReadBigInts(true);
      const out = new Map<string, StoredFileRow>();
      for (const row of stmt.all()) {
        const parsed = parseStoredFileRow(row);
        if (parsed !== null) out.set(parsed.pathHashHex, parsed);
      }
      return out;
    } catch (err: unknown) {
      throw toCacheIoError(err, this.dbPath);
    }
  }

  upsertFile(input: UpsertFileInput): number {
    this.beginWrite();
    const row = this.db.prepare(UPSERT_FILE_SQL).get(
      input.pathHash, input.format, input.dev, input.ino, input.size, input.mtimeNs,
      input.offset, input.headLen, input.headHash, input.roleState ?? 0, input.excluded ?? 0,
    );
    const fileId = toSafeNumber(row?.["file_id"]);
    if (fileId === null) throw new OwnerQuoteCacheError("cache_io_error");
    return fileId;
  }

  deleteFilePostings(fileId: number): void {
    this.beginWrite();
    const deleted = this.db.prepare("DELETE FROM postings WHERE doc_id IN (SELECT doc_id FROM docs WHERE file_id = ?)").run(fileId);
    this.postingCount = Math.max(0, this.postingCount - Number(deleted.changes));
    this.db.prepare("DELETE FROM docs WHERE file_id = ?").run(fileId);
  }

  deleteFileRecord(fileId: number): void {
    this.deleteFilePostings(fileId);
    this.db.prepare("DELETE FROM files WHERE file_id = ?").run(fileId);
  }

  createDoc(fileId: number, atMs = Date.now(), hasTs = true): number {
    this.beginWrite();
    return Number(this.stmtInsertDoc.run(fileId, Math.trunc(atMs), hasTs ? 1 : 0).lastInsertRowid);
  }

  refreshFallbackDocTimestamps(fileId: number, fallbackAtMs: number): void {
    this.beginWrite();
    this.db.prepare("UPDATE docs SET at_ms = ? WHERE file_id = ? AND has_ts = 0").run(Math.trunc(fallbackAtMs), fileId);
  }

  insertPosting(hash: bigint, pass: number, docId: number, pos: number): void {
    if (Number(this.stmtInsertPosting.run(hash, pass, docId, pos).changes) > 0) {
      this.postingCount += 1;
      if (this.bloom !== null && !this.bloomNeedsRebuild) {
        bloomAddHash(this.bloom, hash);
        this.bloomDirty = true;
      }
    }
  }

  insertPostingsBatch(rows: readonly PostingInsertRow[]): void {
    if (rows.length === 0) return;
    const args = new Array<SQLInputValue>(INSERT_POSTING_CHUNK_ROWS * 4);
    let idx = 0;
    while (idx + INSERT_POSTING_CHUNK_ROWS <= rows.length) {
      for (let k = 0; k < INSERT_POSTING_CHUNK_ROWS; k += 1) {
        const item = rows[idx + k];
        if (item === undefined) continue;
        args[k * 4] = item.hash;
        args[k * 4 + 1] = item.pass;
        args[k * 4 + 2] = item.docId;
        args[k * 4 + 3] = item.pos;
      }
      const added = Number(this.stmtInsertPostingChunk.run(...args).changes);
      if (added > 0) {
        this.postingCount += added;
        this.recordChunkBloomBits(rows, idx, idx + INSERT_POSTING_CHUNK_ROWS);
      }
      idx += INSERT_POSTING_CHUNK_ROWS;
    }
    for (; idx < rows.length; idx += 1) {
      const item = rows[idx];
      if (item !== undefined) this.insertPosting(item.hash, item.pass, item.docId, item.pos);
    }
  }

  queryPostings(hash: bigint, passMode: OwnerQuotePass, minAtMs = 0): readonly ShinglePosting[] {
    if (this.bloom !== null && !bloomMayContainHash(this.bloom, hash)) return [];
    const excludedPass = passMode === "prose" ? PASS_RAW_ONLY : PASS_PROSE_ONLY;
    try {
      const out: ShinglePosting[] = [];
      for (const row of this.stmtSelectPostings.all(hash, Math.trunc(minAtMs))) {
        const pass = row["pass"];
        const docIdx = row["doc_id"];
        const pos = row["pos"];
        if (typeof pass === "number" && typeof docIdx === "number" && typeof pos === "number" && pass !== excludedPass) {
          out.push({ docIdx, pos });
        }
      }
      return out;
    } catch (err: unknown) {
      throw toCacheIoError(err, this.dbPath);
    }
  }

  private recordChunkBloomBits(rows: readonly PostingInsertRow[], start: number, end: number): void {
    if (this.bloom === null || this.bloomNeedsRebuild) return;
    for (let i = start; i < end; i += 1) {
      const item = rows[i];
      if (item !== undefined) bloomAddHash(this.bloom, item.hash);
    }
    this.bloomDirty = true;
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

  private persistCurrentBloomIfDirty(): void {
    if (!this.bloomDirty || this.bloom === null) return;
    this.stmtPutMeta.run("bloom", this.bloom);
    this.stmtPutMeta.run("bloom_sha256", computeBloomSha256(this.bloom));
    this.bloomDirty = false;
  }

  private syncBloomAndMeta(deferBloomResize: boolean): void {
    this.stmtPutMeta.run("posting_count", Buffer.from(String(this.postingCount), "utf8"));
    if (this.excludeHashDirty) {
      this.stmtPutMeta.run("exclude_hash", Buffer.from(this.excludeHashHex, "utf8"));
      this.excludeHashDirty = false;
    }
    const targetBytes = computeTargetBloomBytes(this.postingCount);
    if (targetBytes === 0) { this.clearBloomIfPresent(); return; }
    if (this.bloomNeedsRebuild) {
      if (deferBloomResize) { this.clearBloomIfPresent(); return; }
      this.bloom = rebuildAndPersistBloomInTx(this.db, targetBytes);
      this.bloomDirty = false;
      this.bloomNeedsRebuild = false;
      return;
    }
    if (this.bloom === null || this.bloom.byteLength < targetBytes) {
      if (deferBloomResize) { this.persistCurrentBloomIfDirty(); return; }
      this.bloom = rebuildAndPersistBloomInTx(this.db, targetBytes);
      this.bloomDirty = false;
      return;
    }
    this.persistCurrentBloomIfDirty();
  }

  private clearBloomIfPresent(): void {
    if (this.bloom === null && !this.bloomNeedsRebuild) return;
    this.db.prepare("DELETE FROM meta WHERE key IN ('bloom', 'bloom_sha256')").run();
    this.bloom = null;
    this.bloomDirty = false;
    this.bloomNeedsRebuild = false;
  }
}
