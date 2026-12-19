import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  SHINGLE_HASH_KEY_BYTES,
  createShingleHashSeed,
  generateShingleHashKey,
  type ShingleHashSeed,
} from "../shared/shingle-hash.ts";
import {
  computeTargetBloomBytes,
  parseNonNegIntMeta,
  readBloomState,
  repairBloomInTxIfNeeded,
  toBuffer,
  toSafeNumber,
} from "../shared/sqlite-bloom.ts";
import { hasRequiredSchema, isQuickCheckOk, listTableNames } from "../shared/sqlite-integrity.ts";
import { isCorruptSqliteError, isSqliteSchemaError } from "../shared/sqlite-cache-error.ts";
import type { ReadInspectResult } from "../shared/sqlite-wal-open.ts";
import { emptyOwnerQuoteExcludeList } from "./exclude-list.ts";

export const CACHE_DB_FILENAME = "owner-quote.sqlite";

const CACHE_SCHEMA_VERSION = "5";
const EXCLUDE_HASH_HEX_RE = /^[0-9a-f]{64}$/u;

export const REQUIRED_TABLE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  meta: ["key", "value"],
  files: [
    "file_id", "path_hash", "root_hash", "exclude_hash",
    "format", "dev", "ino", "size",
    "mtime_ns", "offset", "head_len", "head_hash", "role_state", "excluded",
  ],
  docs: ["doc_id", "file_id", "at_ms", "has_ts"],
  postings: ["hash", "pass", "doc_id", "pos"],
};

const SCHEMA_SQL = [
  "CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;",
  [
    "CREATE TABLE files (",
    "  file_id INTEGER PRIMARY KEY AUTOINCREMENT, path_hash BLOB NOT NULL UNIQUE,",
    "  root_hash BLOB NOT NULL, exclude_hash BLOB NOT NULL,",
    "  format INTEGER NOT NULL, dev INTEGER NOT NULL, ino INTEGER NOT NULL,",
    "  size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, offset INTEGER NOT NULL,",
    "  head_len INTEGER NOT NULL, head_hash BLOB NOT NULL,",
    "  role_state INTEGER NOT NULL DEFAULT 0, excluded INTEGER NOT NULL DEFAULT 0",
    ");",
  ].join(" "),
  [
    "CREATE TABLE docs (",
    "  doc_id INTEGER PRIMARY KEY AUTOINCREMENT, file_id INTEGER NOT NULL,",
    "  at_ms INTEGER NOT NULL, has_ts INTEGER NOT NULL DEFAULT 0",
    ");",
  ].join(" "),
  "CREATE INDEX idx_docs_file_id ON docs (file_id);",
  [
    "CREATE TABLE postings (",
    "  hash INTEGER NOT NULL, pass INTEGER NOT NULL,",
    "  doc_id INTEGER NOT NULL, pos INTEGER NOT NULL,",
    "  PRIMARY KEY (hash, pass, doc_id, pos)",
    ") WITHOUT ROWID;",
  ].join(" "),
].join("\n");

export const UPSERT_FILE_SQL = [
  "INSERT INTO files (",
  "  path_hash, root_hash, exclude_hash, format, dev, ino, size, mtime_ns,",
  "  offset, head_len, head_hash, role_state, excluded",
  ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  "ON CONFLICT(path_hash) DO UPDATE SET",
  "  root_hash = excluded.root_hash, exclude_hash = excluded.exclude_hash,",
  "  format = excluded.format, dev = excluded.dev, ino = excluded.ino,",
  "  size = excluded.size, mtime_ns = excluded.mtime_ns, offset = excluded.offset,",
  "  head_len = excluded.head_len, head_hash = excluded.head_hash,",
  "  role_state = excluded.role_state, excluded = excluded.excluded",
  "RETURNING file_id",
].join(" ");

export interface UpsertFileInput {
  readonly pathHash: Buffer;
  readonly rootHash: Buffer;
  readonly excludeHash: Buffer;
  readonly format: number;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: number;
  readonly mtimeNs: bigint;
  readonly offset: number;
  readonly headLen: number;
  readonly headHash: Buffer;
  readonly roleState?: number;
  readonly excluded?: number;
}

export interface CachedTranscriptMeta {
  readonly format: number;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: number;
  readonly mtimeNs: bigint;
  readonly offset: number;
  readonly headLen: number;
  readonly headHash: Buffer;
  readonly roleState: number;
  readonly excluded: number;
}

export interface StoredFileRow extends CachedTranscriptMeta {
  readonly fileId: number;
  readonly pathHashHex: string;
  readonly rootHashHex: string;
  readonly excludeHashHex: string;
}

export interface LoadedCacheMetaState {
  readonly seed: ShingleHashSeed;
  readonly postingCount: number;
  readonly excludeHashHex: string;
  readonly bloom: Uint8Array | null;
  readonly bloomCorrupt: boolean;
  readonly writeGen: number;
}

export interface CacheStateSnapshot {
  readonly seed: ShingleHashSeed;
  readonly postingCount: number;
  readonly excludeHashHex: string;
  readonly bloom: Uint8Array | null;
  readonly writeGen: number;
}

export function isSameCachedRow(
  a: StoredFileRow | undefined,
  b: StoredFileRow | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.fileId === b.fileId &&
    a.rootHashHex === b.rootHashHex &&
    a.excludeHashHex === b.excludeHashHex &&
    a.format === b.format &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.offset === b.offset &&
    a.headLen === b.headLen &&
    a.roleState === b.roleState &&
    a.excluded === b.excluded &&
    a.headHash.equals(b.headHash)
  );
}

function toBigIntVal(val: SQLOutputValue | undefined): bigint | null {
  if (typeof val === "bigint") return val;
  return typeof val === "number" && Number.isSafeInteger(val) ? BigInt(val) : null;
}

export function readCacheMetaState(db: DatabaseSync): LoadedCacheMetaState | null {
  const getMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
  const versionBuf = toBuffer(getMeta.get("schema_version")?.["value"]);
  if (versionBuf === null || versionBuf.toString("utf8") !== CACHE_SCHEMA_VERSION) return null;
  const keyBuf = toBuffer(getMeta.get("hash_key")?.["value"]);
  if (keyBuf === null || keyBuf.byteLength !== SHINGLE_HASH_KEY_BYTES) return null;
  const postingCount = parseNonNegIntMeta(toBuffer(getMeta.get("posting_count")?.["value"]));
  if (postingCount === null) return null;
  const excludeBuf = toBuffer(getMeta.get("exclude_hash")?.["value"]);
  const excludeHashHex = excludeBuf !== null ? excludeBuf.toString("utf8") : "";
  if (!EXCLUDE_HASH_HEX_RE.test(excludeHashHex)) return null;
  const rawWriteGen = toBuffer(getMeta.get("write_gen")?.["value"]);
  const writeGen = rawWriteGen !== null ? (parseNonNegIntMeta(rawWriteGen) ?? 0) : 0;
  const { bloom, bloomCorrupt } = readBloomState(db);
  return {
    seed: createShingleHashSeed(keyBuf),
    postingCount,
    excludeHashHex,
    bloom,
    bloomCorrupt,
    writeGen,
  };
}

export function toCacheSnapshot(
  meta: LoadedCacheMetaState,
  bloom: Uint8Array | null,
): CacheStateSnapshot {
  return {
    seed: meta.seed,
    postingCount: meta.postingCount,
    excludeHashHex: meta.excludeHashHex,
    bloom,
    writeGen: meta.writeGen,
  };
}

export function isBloomSizedAndValid(meta: LoadedCacheMetaState): boolean {
  if (meta.bloomCorrupt) return false;
  const targetBytes = computeTargetBloomBytes(meta.postingCount);
  if (targetBytes === 0) return meta.bloom === null;
  return meta.bloom !== null && meta.bloom.byteLength >= targetBytes;
}

function initializeSchemaInTx(db: DatabaseSync): CacheStateSnapshot {
  const hashKey = generateShingleHashKey();
  const emptyExcludeHash = emptyOwnerQuoteExcludeList().digestHex;
  db.exec(SCHEMA_SQL);
  const putMeta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
  putMeta.run("schema_version", Buffer.from(CACHE_SCHEMA_VERSION, "utf8"));
  putMeta.run("hash_key", hashKey);
  putMeta.run("posting_count", Buffer.from("0", "utf8"));
  putMeta.run("exclude_hash", Buffer.from(emptyExcludeHash, "utf8"));
  putMeta.run("write_gen", Buffer.from("0", "utf8"));
  return {
    seed: createShingleHashSeed(hashKey),
    postingCount: 0,
    excludeHashHex: emptyExcludeHash,
    bloom: null,
    writeGen: 0,
  };
}

function hasValidQuoteFileRows(db: DatabaseSync): boolean {
  const badFiles = db
    .prepare(
      [
        "SELECT COUNT(*) AS cnt FROM files",
        "WHERE size < 0 OR offset < 0 OR offset > size",
        "OR head_len < 0 OR role_state NOT IN (0, 1, 2) OR excluded NOT IN (0, 1)",
        "OR length(root_hash) != 32 OR length(exclude_hash) != 32",
      ].join(" "),
    )
    .get();
  return toSafeNumber(badFiles?.["cnt"]) === 0;
}

export function inspectQuoteDbReadOnly(
  db: DatabaseSync,
): ReadInspectResult<CacheStateSnapshot> {
  try {
    const tables = listTableNames(db);
    if (tables.length === 0) return { kind: "needs_write", operation: "init" };
    if (!isQuickCheckOk(db) || !hasRequiredSchema(db, tables, REQUIRED_TABLE_COLUMNS)) {
      return { kind: "corrupt" };
    }
    const meta = readCacheMetaState(db);
    if (meta === null || !hasValidQuoteFileRows(db)) return { kind: "corrupt" };
    if (meta.bloomCorrupt) return { kind: "needs_write", operation: "repair" };
    return { kind: "ok", state: toCacheSnapshot(meta, meta.bloom) };
  } catch (err: unknown) {
    if (isSqliteSchemaError(err) || isCorruptSqliteError(err)) return { kind: "corrupt" };
    throw err;
  }
}

export function validateAndRepairQuoteDbInTx(
  db: DatabaseSync,
): CacheStateSnapshot | null {
  try {
    const tables = listTableNames(db);
    if (tables.length === 0) return initializeSchemaInTx(db);
    if (!isQuickCheckOk(db) || !hasRequiredSchema(db, tables, REQUIRED_TABLE_COLUMNS)) return null;
    const meta = readCacheMetaState(db);
    if (meta === null || !hasValidQuoteFileRows(db)) return null;
    const bloom = repairBloomInTxIfNeeded(db, meta.postingCount, meta.bloom, meta.bloomCorrupt);
    return toCacheSnapshot(meta, bloom);
  } catch (err: unknown) {
    if (isSqliteSchemaError(err) || isCorruptSqliteError(err)) return null;
    throw err;
  }
}

export function parseStoredFileRow(
  row: Record<string, SQLOutputValue>,
): StoredFileRow | null {
  const fileId = toSafeNumber(row["file_id"]);
  const pathHash = toBuffer(row["path_hash"]);
  const rootHash = toBuffer(row["root_hash"]);
  const excludeHash = toBuffer(row["exclude_hash"]);
  const format = toSafeNumber(row["format"]);
  const dev = toBigIntVal(row["dev"]);
  const ino = toBigIntVal(row["ino"]);
  const size = toSafeNumber(row["size"]);
  const mtimeNs = toBigIntVal(row["mtime_ns"]);
  const offset = toSafeNumber(row["offset"]);
  const headLen = toSafeNumber(row["head_len"]);
  const headHash = toBuffer(row["head_hash"]);
  const roleState = toSafeNumber(row["role_state"]);
  const excluded = toSafeNumber(row["excluded"]);
  if (
    fileId === null || pathHash === null || rootHash === null || excludeHash === null ||
    format === null || dev === null || ino === null || size === null ||
    mtimeNs === null || offset === null || headLen === null ||
    headHash === null || roleState === null || excluded === null
  ) {
    return null;
  }
  return {
    fileId,
    pathHashHex: pathHash.toString("hex"),
    rootHashHex: rootHash.toString("hex"),
    excludeHashHex: excludeHash.toString("hex"),
    format,
    dev,
    ino,
    size,
    mtimeNs,
    offset,
    headLen,
    headHash,
    roleState,
    excluded,
  };
}
