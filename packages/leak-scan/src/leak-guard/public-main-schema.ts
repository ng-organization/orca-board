import { createHmac } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  createShingleHashSeed,
  generateShingleHashKey,
  type ShingleHashSeed,
} from "../shared/shingle-hash.ts";
import {
  parseNonNegIntMeta,
  readBloomState,
  repairBloomInTxIfNeeded,
  toBuffer,
  toSafeNumber,
} from "../shared/sqlite-bloom.ts";
import { hasRequiredSchema, isQuickCheckOk, listTableNames } from "../shared/sqlite-integrity.ts";
import { isCorruptSqliteError, isSqliteSchemaError } from "../shared/sqlite-cache-error.ts";
import type { ReadInspectResult } from "../shared/sqlite-wal-open.ts";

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
  [
    "CREATE TABLE blobs (",
    "  blob_id INTEGER PRIMARY KEY AUTOINCREMENT,",
    "  blob_digest BLOB NOT NULL UNIQUE,",
    "  indexed INTEGER NOT NULL",
    ");",
  ].join("\n"),
  [
    "CREATE TABLE trees (",
    "  tree_id INTEGER PRIMARY KEY AUTOINCREMENT,",
    "  tree_digest BLOB NOT NULL UNIQUE,",
    "  updated_at INTEGER NOT NULL",
    ");",
  ].join("\n"),
  [
    "CREATE TABLE tree_blobs (",
    "  tree_id INTEGER NOT NULL,",
    "  blob_id INTEGER NOT NULL,",
    "  PRIMARY KEY (tree_id, blob_id)",
    ") WITHOUT ROWID;",
  ].join("\n"),
  [
    "CREATE TABLE postings (",
    "  hash INTEGER NOT NULL,",
    "  pass INTEGER NOT NULL,",
    "  blob_id INTEGER NOT NULL,",
    "  pos INTEGER NOT NULL,",
    "  PRIMARY KEY (hash, pass, blob_id, pos)",
    ") WITHOUT ROWID;",
  ].join("\n"),
].join("\n");

export interface PublicMainMetaState {
  readonly hashKey: Buffer;
  readonly seed: ShingleHashSeed;
  readonly postingCount: number;
  readonly bloom: Uint8Array | null;
  readonly bloomCorrupt: boolean;
}

export interface StoredBlobEntry {
  readonly blobId: number;
  readonly indexed: number;
}

export function keyedObjectDigest(
  hashKey: Buffer,
  prefix: "tree:" | "blob:",
  sha: string,
): Buffer {
  return createHmac("sha256", hashKey).update(`${prefix}${sha}`, "utf8").digest();
}

export function readPublicMainMetaState(db: DatabaseSync): PublicMainMetaState | null {
  const getMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
  const versionBuf = toBuffer(getMeta.get("schema_version")?.["value"]);
  if (versionBuf === null || versionBuf.toString("utf8") !== PUBLIC_MAIN_SCHEMA_VERSION) {
    return null;
  }
  const hashKey = toBuffer(getMeta.get("hash_key")?.["value"]);
  if (hashKey === null || hashKey.byteLength !== 16) return null;
  const postingCount = parseNonNegIntMeta(toBuffer(getMeta.get("posting_count")?.["value"]));
  if (postingCount === null) return null;
  const { bloom, bloomCorrupt } = readBloomState(db);
  return {
    hashKey,
    seed: createShingleHashSeed(hashKey),
    postingCount,
    bloom,
    bloomCorrupt,
  };
}

function initializePublicMainSchemaInTx(db: DatabaseSync): PublicMainMetaState {
  const hashKey = generateShingleHashKey();
  db.exec(SCHEMA_SQL);
  const putMeta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
  putMeta.run("schema_version", Buffer.from(PUBLIC_MAIN_SCHEMA_VERSION, "utf8"));
  putMeta.run("hash_key", hashKey);
  putMeta.run("posting_count", Buffer.from("0", "utf8"));
  return {
    hashKey,
    seed: createShingleHashSeed(hashKey),
    postingCount: 0,
    bloom: null,
    bloomCorrupt: false,
  };
}

export function inspectPublicMainDbReadOnly(
  db: DatabaseSync,
): ReadInspectResult<PublicMainMetaState> {
  try {
    const tables = listTableNames(db);
    if (tables.length === 0) return { kind: "needs_write", operation: "init" };
    if (!isQuickCheckOk(db) || !hasRequiredSchema(db, tables, REQUIRED_COLUMNS)) {
      return { kind: "corrupt" };
    }
    const meta = readPublicMainMetaState(db);
    if (meta === null) return { kind: "corrupt" };
    if (meta.bloomCorrupt) return { kind: "needs_write", operation: "repair" };
    return { kind: "ok", state: meta };
  } catch (err: unknown) {
    if (isSqliteSchemaError(err) || isCorruptSqliteError(err)) return { kind: "corrupt" };
    throw err;
  }
}

export function validateAndRepairPublicMainDbInTx(
  db: DatabaseSync,
): PublicMainMetaState | null {
  try {
    const tables = listTableNames(db);
    if (tables.length === 0) return initializePublicMainSchemaInTx(db);
    if (!isQuickCheckOk(db) || !hasRequiredSchema(db, tables, REQUIRED_COLUMNS)) return null;
    const meta = readPublicMainMetaState(db);
    if (meta === null) return null;
    const bloom = repairBloomInTxIfNeeded(
      db,
      meta.postingCount,
      meta.bloom,
      meta.bloomCorrupt,
    );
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
