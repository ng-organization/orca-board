import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import type { OwnerQuotePass } from "../leak-guard/owner-quote-matcher.ts";
import type { ShinglePosting } from "../shared/owner-quote-hits.ts";
import {
  PASS_PROSE_ONLY,
  PASS_RAW_ONLY,
  type PostingInsertRow,
  type ShingleHashSeed,
} from "../shared/shingle-hash.ts";
import {
  bloomAddHash,
  bloomMayContainHash,
  toSafeNumber,
} from "../shared/sqlite-bloom.ts";
import {
  OwnerQuoteCacheError,
  toCacheIoError,
} from "../shared/sqlite-cache-error.ts";
import {
  openOrResetSqliteDb,
  syncBloomOffLock,
  type OpenQuoteCacheOptions,
} from "../shared/sqlite-wal-open.ts";
import {
  CACHE_DB_FILENAME,
  UPSERT_FILE_SQL,
  inspectQuoteDbReadOnly,
  isBloomSizedAndValid,
  parseStoredFileRow,
  readCacheMetaState,
  toCacheSnapshot,
  validateAndRepairQuoteDbInTx,
  type CacheStateSnapshot,
  type StoredFileRow,
  type UpsertFileInput,
} from "./quote-cache-schema.ts";

export { CACHE_DB_FILENAME, type OpenQuoteCacheOptions };

export function syncQuoteBloomOffLock(
  db: DatabaseSync,
  dbPath: string,
  operation: "repair" | "update" = "repair",
  onSnapshotBuilt?: (attempt: number) => void,
): CacheStateSnapshot | null {
  return syncBloomOffLock({
    db,
    dbPath,
    operation,
    readMeta: readCacheMetaState,
    isValid: isBloomSizedAndValid,
    toSnapshot: toCacheSnapshot,
    onSnapshotBuilt,
  });
}

const INSERT_POSTING_CHUNK_ROWS = 64;
const INSERT_POSTING_CHUNK_SQL = `INSERT OR IGNORE INTO postings (hash, pass, doc_id, pos) VALUES ${Array.from(
  { length: INSERT_POSTING_CHUNK_ROWS },
  () => "(?, ?, ?, ?)",
).join(", ")}`;

export interface OpenedQuoteCacheDb extends CacheStateSnapshot {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly seed: ShingleHashSeed;
}

export interface PreparedQuoteStoreStatements {
  readonly stmtInsertDoc: StatementSync;
  readonly stmtInsertPosting: StatementSync;
  readonly stmtInsertPostingChunk: StatementSync;
  readonly stmtSelectPostings: StatementSync;
  readonly stmtPutMeta: StatementSync;
}

export function prepareQuoteStoreStatements(db: DatabaseSync): PreparedQuoteStoreStatements {
  return {
    stmtInsertDoc: db.prepare("INSERT INTO docs (file_id, at_ms, has_ts) VALUES (?, ?, ?)"),
    stmtInsertPosting: db.prepare(
      "INSERT OR IGNORE INTO postings (hash, pass, doc_id, pos) VALUES (?, ?, ?, ?)",
    ),
    stmtInsertPostingChunk: db.prepare(INSERT_POSTING_CHUNK_SQL),
    stmtSelectPostings: db.prepare(
      [
        "SELECT p.pass, p.doc_id, p.pos",
        "FROM postings p JOIN docs d ON d.doc_id = p.doc_id",
        "WHERE p.hash = ? AND d.at_ms >= ?",
      ].join(" "),
    ),
    stmtPutMeta: db.prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ),
  };
}

export function upsertStoredFileInDb(db: DatabaseSync, input: UpsertFileInput): number {
  const row = db.prepare(UPSERT_FILE_SQL).get(
    input.pathHash,
    input.rootHash,
    input.excludeHash,
    input.format,
    input.dev,
    input.ino,
    input.size,
    input.mtimeNs,
    input.offset,
    input.headLen,
    input.headHash,
    input.roleState ?? 0,
    input.excluded ?? 0,
  );
  const fileId = toSafeNumber(row?.["file_id"]);
  if (fileId === null) throw new OwnerQuoteCacheError("cache_io_error");
  return fileId;
}

export function listStoredFilesInDb(db: DatabaseSync, dbPath: string): Map<string, StoredFileRow> {
  try {
    const stmt = db.prepare(
      [
        "SELECT file_id, path_hash, root_hash, exclude_hash, format, dev, ino, size,",
        "mtime_ns, offset, head_len, head_hash, role_state, excluded FROM files",
      ].join(" "),
    );
    stmt.setReadBigInts(true);
    const out = new Map<string, StoredFileRow>();
    for (const row of stmt.all()) {
      const parsed = parseStoredFileRow(row);
      if (parsed !== null) out.set(parsed.pathHashHex, parsed);
    }
    return out;
  } catch (err: unknown) {
    throw toCacheIoError(err, dbPath);
  }
}

/**
 * Deletes all `postings` and `docs` rows belonging to `fileIds` in a single
 * merged `IN (...)` query so `postings` is scanned at most once per batch
 * (and skipped completely via `idx_docs_file_id` when those files own zero docs).
 */
export function deleteFilesPostingsInDb(db: DatabaseSync, fileIds: readonly number[]): number {
  if (fileIds.length === 0) return 0;
  const placeholders = fileIds.map(() => "?").join(", ");
  const hasDocs = db
    .prepare(`SELECT 1 AS present FROM docs WHERE file_id IN (${placeholders}) LIMIT 1`)
    .get(...fileIds);
  if (hasDocs === undefined) return 0;
  const deleted = db
    .prepare(
      `DELETE FROM postings WHERE doc_id IN (SELECT doc_id FROM docs WHERE file_id IN (${placeholders}))`,
    )
    .run(...fileIds);
  db.prepare(`DELETE FROM docs WHERE file_id IN (${placeholders})`).run(...fileIds);
  return Number(deleted.changes);
}

function fillPostingChunkArgs(
  rows: readonly PostingInsertRow[],
  offset: number,
  args: SQLInputValue[],
): void {
  for (let k = 0; k < INSERT_POSTING_CHUNK_ROWS; k += 1) {
    const item = rows[offset + k];
    if (item === undefined) continue;
    args[k * 4] = item.hash;
    args[k * 4 + 1] = item.pass;
    args[k * 4 + 2] = item.docId;
    args[k * 4 + 3] = item.pos;
  }
}

function markBloomRange(
  bloom: Uint8Array | null,
  rows: readonly PostingInsertRow[],
  start: number,
  end: number,
): boolean {
  if (bloom === null) return false;
  for (let i = start; i < end; i += 1) {
    const item = rows[i];
    if (item !== undefined) bloomAddHash(bloom, item.hash);
  }
  return true;
}

function insertPostingRemainderInDb(
  stmtSingle: StatementSync,
  rows: readonly PostingInsertRow[],
  startIdx: number,
  activeBloom: Uint8Array | null,
): { readonly addedCount: number; readonly touchedBloom: boolean } {
  let addedCount = 0;
  let touchedBloom = false;
  for (let idx = startIdx; idx < rows.length; idx += 1) {
    const item = rows[idx];
    if (item === undefined) continue;
    if (Number(stmtSingle.run(item.hash, item.pass, item.docId, item.pos).changes) > 0) {
      addedCount += 1;
      if (activeBloom !== null) {
        bloomAddHash(activeBloom, item.hash);
        touchedBloom = true;
      }
    }
  }
  return { addedCount, touchedBloom };
}

export function insertPostingsBatchInDb(params: {
  readonly stmtChunk: StatementSync;
  readonly stmtSingle: StatementSync;
  readonly rows: readonly PostingInsertRow[];
  readonly bloom: Uint8Array | null;
  readonly bloomNeedsRebuild: boolean;
}): { readonly addedCount: number; readonly touchedBloom: boolean } {
  const { stmtChunk, stmtSingle, rows, bloom, bloomNeedsRebuild } = params;
  if (rows.length === 0) return { addedCount: 0, touchedBloom: false };
  const activeBloom = bloomNeedsRebuild ? null : bloom;
  const args = new Array<SQLInputValue>(INSERT_POSTING_CHUNK_ROWS * 4);
  let addedCount = 0;
  let touchedBloom = false;
  let idx = 0;
  while (idx + INSERT_POSTING_CHUNK_ROWS <= rows.length) {
    fillPostingChunkArgs(rows, idx, args);
    const added = Number(stmtChunk.run(...args).changes);
    if (added > 0) {
      addedCount += added;
      if (markBloomRange(activeBloom, rows, idx, idx + INSERT_POSTING_CHUNK_ROWS)) {
        touchedBloom = true;
      }
    }
    idx += INSERT_POSTING_CHUNK_ROWS;
  }
  const rem = insertPostingRemainderInDb(stmtSingle, rows, idx, activeBloom);
  return {
    addedCount: addedCount + rem.addedCount,
    touchedBloom: touchedBloom || rem.touchedBloom,
  };
}

export function queryPostingsInDb(params: {
  readonly stmtSelect: StatementSync;
  readonly bloom: Uint8Array | null;
  readonly hash: bigint;
  readonly passMode: OwnerQuotePass;
  readonly minAtMs: number;
  readonly dbPath: string;
}): readonly ShinglePosting[] {
  if (params.bloom !== null && !bloomMayContainHash(params.bloom, params.hash)) return [];
  const excludedPass = params.passMode === "prose" ? PASS_RAW_ONLY : PASS_PROSE_ONLY;
  try {
    const out: ShinglePosting[] = [];
    for (const row of params.stmtSelect.all(params.hash, Math.trunc(params.minAtMs))) {
      const pass = row["pass"];
      const docIdx = row["doc_id"];
      const pos = row["pos"];
      if (
        typeof pass === "number" &&
        typeof docIdx === "number" &&
        typeof pos === "number" &&
        pass !== excludedPass
      ) {
        out.push({ docIdx, pos });
      }
    }
    return out;
  } catch (err: unknown) {
    throw toCacheIoError(err, params.dbPath);
  }
}

/**
 * Opens the owner-quote SQLite cache in WAL mode with zero write lock on
 * healthy snapshots, preserving live databases on `SQLITE_BUSY` and resetting
 * only genuinely corrupt files under the reset file lock.
 */
export function openOrResetQuoteCacheDb(
  dbPath: string,
  options?: OpenQuoteCacheOptions,
): OpenedQuoteCacheDb {
  const opened = openOrResetSqliteDb({
    dbPath,
    ...(options?.busyTimeoutMs !== undefined ? { busyTimeoutMs: options.busyTimeoutMs } : {}),
    inspectReadOnly: inspectQuoteDbReadOnly,
    repairOffLock: (db, targetPath) => syncQuoteBloomOffLock(db, targetPath, "repair"),
    validateInTx: validateAndRepairQuoteDbInTx,
  });
  return { db: opened.db, dbPath: opened.dbPath, ...opened.state };
}
