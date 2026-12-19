import { createHmac } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { isQuickCheckOk, listTableNames, type ReadInspectResult } from "../conversation/quote-cache-db.ts";
import {
  OwnerQuoteCacheError, acquireWriteLockWithHolder, isCorruptSqliteError,
  isSqliteSchemaError, tightenDbFilePermissions, toCacheIoError,
} from "../conversation/quote-cache-lock.ts";
import {
  computeBloomSha256, hasRequiredSchema, parseNonNegIntMeta, readBloomState,
  rebuildAndPersistBloomInTx, repairBloomInTxIfNeeded, toBuffer, toSafeNumber,
} from "../conversation/quote-cache-schema.ts";
import {
  bloomAddHash, computeTargetBloomBytes, createShingleHashSeed,
  generateShingleHashKey, type ShingleHashSeed,
} from "../conversation/shingle-hash.ts";

export const PUBLIC_MAIN_DB_FILENAME = "public-main.sqlite";
export const PUBLIC_MAIN_RESET_LOCK = ".public-main-reset.lock";
export const PUBLIC_MAIN_PASS_BOTH = 0;
export const PUBLIC_MAIN_PASS_PROSE = 1;
export const PUBLIC_MAIN_PASS_RAW = 2;
const PUBLIC_MAIN_SCHEMA_VERSION = "2";

const REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  meta: ["key", "value"],
  blobs: ["blob_id", "blob_digest", "indexed"],
  trees: ["tree_id", "tree_digest", "updated_at"],
  tree_blobs: ["tree_id", "blob_id"],
  postings: ["hash", "pass", "blob_id", "pos"],
};

const SCHEMA_SQL = [
  "CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;",
  "CREATE TABLE blobs (blob_id INTEGER PRIMARY KEY AUTOINCREMENT, blob_digest BLOB NOT NULL UNIQUE, indexed INTEGER NOT NULL);",
  "CREATE TABLE trees (tree_id INTEGER PRIMARY KEY AUTOINCREMENT, tree_digest BLOB NOT NULL UNIQUE, updated_at INTEGER NOT NULL);",
  "CREATE TABLE tree_blobs (tree_id INTEGER NOT NULL, blob_id INTEGER NOT NULL, PRIMARY KEY (tree_id, blob_id)) WITHOUT ROWID;",
  "CREATE TABLE postings (hash INTEGER NOT NULL, pass INTEGER NOT NULL, blob_id INTEGER NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY (hash, pass, blob_id, pos)) WITHOUT ROWID;",
].join("\n");

export interface PublicMainMetaState {
  readonly hashKey: Buffer;
  readonly seed: ShingleHashSeed;
  readonly postingCount: number;
  readonly bloom: Uint8Array | null;
  readonly bloomCorrupt: boolean;
}

export interface PreparedBlobHashStream {
  readonly pass: number;
  readonly hashes: readonly bigint[];
}

export interface PreparedBlobIndex {
  readonly blobSha: string;
  readonly indexed: 0 | 1;
  readonly streams: readonly PreparedBlobHashStream[];
}

export interface StoredBlobEntry {
  readonly blobId: number;
  readonly indexed: number;
}

export function keyedObjectDigest(hashKey: Buffer, prefix: "tree:" | "blob:", sha: string): Buffer {
  return createHmac("sha256", hashKey).update(`${prefix}${sha}`, "utf8").digest();
}

export function readPublicMainMetaState(db: DatabaseSync): PublicMainMetaState | null {
  const getMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
  const versionBuf = toBuffer(getMeta.get("schema_version")?.["value"]);
  if (versionBuf === null || versionBuf.toString("utf8") !== PUBLIC_MAIN_SCHEMA_VERSION) return null;
  const hashKey = toBuffer(getMeta.get("hash_key")?.["value"]);
  if (hashKey === null || hashKey.byteLength !== 16) return null;
  const postingCount = parseNonNegIntMeta(toBuffer(getMeta.get("posting_count")?.["value"]));
  if (postingCount === null) return null;
  const { bloom, bloomCorrupt } = readBloomState(db);
  return { hashKey, seed: createShingleHashSeed(hashKey), postingCount, bloom, bloomCorrupt };
}

function initializePublicMainSchemaInTx(db: DatabaseSync): PublicMainMetaState {
  const hashKey = generateShingleHashKey();
  db.exec(SCHEMA_SQL);
  const putMeta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
  putMeta.run("schema_version", Buffer.from(PUBLIC_MAIN_SCHEMA_VERSION, "utf8"));
  putMeta.run("hash_key", hashKey);
  putMeta.run("posting_count", Buffer.from("0", "utf8"));
  return { hashKey, seed: createShingleHashSeed(hashKey), postingCount: 0, bloom: null, bloomCorrupt: false };
}

export function inspectPublicMainDbReadOnly(db: DatabaseSync): ReadInspectResult<PublicMainMetaState> {
  try {
    const tables = listTableNames(db);
    if (tables.length === 0) return { kind: "needs_write", operation: "init" };
    if (!isQuickCheckOk(db) || !hasRequiredSchema(db, tables, REQUIRED_COLUMNS)) return { kind: "corrupt" };
    const meta = readPublicMainMetaState(db);
    if (meta === null) return { kind: "corrupt" };
    if (meta.bloomCorrupt) return { kind: "needs_write", operation: "repair" };
    return { kind: "ok", state: meta };
  } catch (err: unknown) {
    if (isSqliteSchemaError(err) || isCorruptSqliteError(err)) return { kind: "corrupt" };
    throw err;
  }
}

export function validateAndRepairPublicMainDbInTx(db: DatabaseSync): PublicMainMetaState | null {
  try {
    const tables = listTableNames(db);
    if (tables.length === 0) return initializePublicMainSchemaInTx(db);
    if (!isQuickCheckOk(db) || !hasRequiredSchema(db, tables, REQUIRED_COLUMNS)) return null;
    const meta = readPublicMainMetaState(db);
    if (meta === null) return null;
    const bloom = repairBloomInTxIfNeeded(db, meta.postingCount, meta.bloom, meta.bloomCorrupt);
    return { ...meta, bloom, bloomCorrupt: false };
  } catch (err: unknown) {
    if (isSqliteSchemaError(err) || isCorruptSqliteError(err)) return null;
    throw err;
  }
}

export function loadExistingBlobMap(db: DatabaseSync): Map<string, StoredBlobEntry> {
  const out = new Map<string, StoredBlobEntry>();
  for (const row of db.prepare("SELECT blob_id, blob_digest, indexed FROM blobs").all()) {
    const blobId = toSafeNumber(row["blob_id"]);
    const digest = toBuffer(row["blob_digest"]);
    const indexed = toSafeNumber(row["indexed"]);
    if (blobId !== null && digest !== null && indexed !== null) {
      out.set(digest.toString("hex"), { blobId, indexed });
    }
  }
  return out;
}

export function loadTreeBlobIds(db: DatabaseSync, treeId: number): Set<number> {
  const ids = new Set<number>();
  for (const row of db.prepare("SELECT blob_id FROM tree_blobs WHERE tree_id = ?").all(treeId)) {
    const blobId = toSafeNumber(row["blob_id"]);
    if (blobId !== null) ids.add(blobId);
  }
  return ids;
}

export function findTreeIdByDigest(db: DatabaseSync, treeDigest: Buffer): number | null {
  const row = db.prepare("SELECT tree_id FROM trees WHERE tree_digest = ?").get(treeDigest);
  return toSafeNumber(row?.["tree_id"]);
}

function insertBlobHashStreamInTx(params: {
  readonly blobId: number;
  readonly stream: PreparedBlobHashStream;
  readonly stmtInsertPosting: StatementSync;
  readonly bloom: Uint8Array | null;
  readonly postingCountRef: { value: number };
  readonly bloomDirtyRef: { value: boolean };
}): void {
  for (let pos = 0; pos < params.stream.hashes.length; pos += 1) {
    const hash = params.stream.hashes[pos];
    if (hash === undefined) continue;
    const res = params.stmtInsertPosting.run(hash, params.stream.pass, params.blobId, pos);
    if (Number(res.changes) === 0) continue;
    params.postingCountRef.value += 1;
    if (params.bloom !== null) {
      bloomAddHash(params.bloom, hash);
      params.bloomDirtyRef.value = true;
    }
  }
}

function insertPreparedBlobInTx(params: {
  readonly item: PreparedBlobIndex;
  readonly hashKey: Buffer;
  readonly existingBlobs: Map<string, StoredBlobEntry>;
  readonly stmtInsertBlob: StatementSync;
  readonly stmtInsertPosting: StatementSync;
  readonly bloom: Uint8Array | null;
  readonly postingCountRef: { value: number };
  readonly bloomDirtyRef: { value: boolean };
}): void {
  const digest = keyedObjectDigest(params.hashKey, "blob:", params.item.blobSha);
  const digestHex = digest.toString("hex");
  if (params.existingBlobs.has(digestHex)) return;
  const row = params.stmtInsertBlob.get(digest, params.item.indexed);
  const blobId = toSafeNumber(row?.["blob_id"]);
  if (blobId === null) throw new OwnerQuoteCacheError("cache_io_error");
  for (const stream of params.item.streams) {
    insertBlobHashStreamInTx({
      blobId, stream, stmtInsertPosting: params.stmtInsertPosting,
      bloom: params.bloom, postingCountRef: params.postingCountRef, bloomDirtyRef: params.bloomDirtyRef,
    });
  }
  params.existingBlobs.set(digestHex, { blobId, indexed: params.item.indexed });
}

function syncBloomMetaInTx(params: {
  readonly db: DatabaseSync;
  readonly postingCount: number;
  readonly bloom: Uint8Array | null;
  readonly bloomDirty: boolean;
}): Uint8Array | null {
  const putMeta = params.db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  putMeta.run("posting_count", Buffer.from(String(params.postingCount), "utf8"));
  const targetBytes = computeTargetBloomBytes(params.postingCount);
  if (targetBytes === 0) {
    if (params.bloom !== null) params.db.prepare("DELETE FROM meta WHERE key IN ('bloom', 'bloom_sha256')").run();
    return null;
  }
  if (params.bloom === null || params.bloom.byteLength < targetBytes) {
    return rebuildAndPersistBloomInTx(params.db, targetBytes);
  }
  if (params.bloomDirty) {
    putMeta.run("bloom", params.bloom);
    putMeta.run("bloom_sha256", computeBloomSha256(params.bloom));
  }
  return params.bloom;
}

function insertTreeBlobLinksInTx(params: {
  readonly db: DatabaseSync;
  readonly treeDigest: Buffer;
  readonly allBlobShas: readonly string[];
  readonly hashKey: Buffer;
  readonly existingBlobs: Map<string, StoredBlobEntry>;
}): number {
  const treeRow = params.db
    .prepare("INSERT INTO trees (tree_digest, updated_at) VALUES (?, ?) RETURNING tree_id")
    .get(params.treeDigest, Date.now());
  const treeId = toSafeNumber(treeRow?.["tree_id"]);
  if (treeId === null) throw new OwnerQuoteCacheError("cache_io_error");
  const stmtInsertTreeBlob = params.db.prepare("INSERT OR IGNORE INTO tree_blobs (tree_id, blob_id) VALUES (?, ?)");
  for (const blobSha of params.allBlobShas) {
    const stored = params.existingBlobs.get(keyedObjectDigest(params.hashKey, "blob:", blobSha).toString("hex"));
    if (stored !== undefined && stored.indexed === 1) stmtInsertTreeBlob.run(treeId, stored.blobId);
  }
  return treeId;
}

export type PersistPublicMainTreeResult =
  | { readonly kind: "ok"; readonly treeId: number; readonly meta: PublicMainMetaState }
  | { readonly kind: "hash_key_changed"; readonly meta: PublicMainMetaState };

export interface PersistPublicMainTreeParams {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly treeSha: string;
  readonly allBlobShas: readonly string[];
  readonly coveredAllBlobs: boolean;
  readonly prepareForSeed: (seed: ShingleHashSeed) => readonly PreparedBlobIndex[];
  readonly initialHashKey: Buffer;
  readonly initialPrepared: readonly PreparedBlobIndex[];
}

function rollbackDbQuietly(db: DatabaseSync): void {
  try {
    db.exec("ROLLBACK;");
  } catch (rbErr: unknown) {
    if (!(rbErr instanceof Error)) throw rbErr;
  }
}

function writePublicMainTreeInOpenTx(params: PersistPublicMainTreeParams): {
  readonly committed: boolean;
  readonly result: PersistPublicMainTreeResult;
} {
  const { db, dbPath, treeSha, allBlobShas, coveredAllBlobs, prepareForSeed, initialHashKey, initialPrepared } = params;
  const meta = readPublicMainMetaState(db);
  if (meta === null) throw new OwnerQuoteCacheError("cache_io_error");
  const treeDigest = keyedObjectDigest(meta.hashKey, "tree:", treeSha);
  const existingTreeId = findTreeIdByDigest(db, treeDigest);
  if (existingTreeId !== null) {
    return { committed: false, result: { kind: "ok", treeId: existingTreeId, meta } };
  }
  const sameHashKey = meta.hashKey.equals(initialHashKey);
  if (!sameHashKey && !coveredAllBlobs) {
    return { committed: false, result: { kind: "hash_key_changed", meta } };
  }
  const prepared = sameHashKey ? initialPrepared : prepareForSeed(meta.seed);
  const existingBlobs = loadExistingBlobMap(db);
  const stmtInsertBlob = db.prepare("INSERT INTO blobs (blob_digest, indexed) VALUES (?, ?) RETURNING blob_id");
  const stmtInsertPosting = db.prepare("INSERT OR IGNORE INTO postings (hash, pass, blob_id, pos) VALUES (?, ?, ?, ?)");
  const postingCountRef = { value: meta.postingCount };
  const bloomDirtyRef = { value: false };
  for (const item of prepared) {
    insertPreparedBlobInTx({
      item, hashKey: meta.hashKey, existingBlobs, stmtInsertBlob,
      stmtInsertPosting, bloom: meta.bloom, postingCountRef, bloomDirtyRef,
    });
  }
  const treeId = insertTreeBlobLinksInTx({ db, treeDigest, allBlobShas, hashKey: meta.hashKey, existingBlobs });
  const nextBloom = syncBloomMetaInTx({
    db, postingCount: postingCountRef.value, bloom: meta.bloom, bloomDirty: bloomDirtyRef.value,
  });
  db.exec("COMMIT;");
  tightenDbFilePermissions(dbPath);
  return {
    committed: true,
    result: { kind: "ok", treeId, meta: { ...meta, postingCount: postingCountRef.value, bloom: nextBloom } },
  };
}

export function persistPublicMainTreeInTx(params: PersistPublicMainTreeParams): PersistPublicMainTreeResult {
  const releaseHolder = acquireWriteLockWithHolder(params.dbPath, "update", () => {
    params.db.exec("BEGIN IMMEDIATE;");
  });
  let committed = false;
  try {
    const out = writePublicMainTreeInOpenTx(params);
    committed = out.committed;
    return out.result;
  } catch (err: unknown) {
    throw toCacheIoError(err, params.dbPath, PUBLIC_MAIN_RESET_LOCK);
  } finally {
    if (!committed) rollbackDbQuietly(params.db);
    releaseHolder();
  }
}
