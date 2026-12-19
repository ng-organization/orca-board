import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { emptyOwnerQuoteExcludeList } from "./exclude-list.ts";
import {
  SHINGLE_HASH_KEY_BYTES,
  bloomAddHash,
  computeTargetBloomBytes,
  createShingleHashSeed,
  generateShingleHashKey,
  isValidBloomByteLength,
  type ShingleHashSeed,
} from "./shingle-hash.ts";

export const CACHE_DB_FILENAME = "owner-quote.sqlite";
const CACHE_SCHEMA_VERSION = "5";
const BLOOM_SHA256_BYTES = 32;
const EXCLUDE_HASH_HEX_RE = /^[0-9a-f]{64}$/u;

const REQUIRED_TABLE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  meta: ["key", "value"],
  files: [
    "file_id", "path_hash", "format", "dev", "ino", "size",
    "mtime_ns", "offset", "head_len", "head_hash", "role_state", "excluded",
  ],
  docs: ["doc_id", "file_id", "at_ms", "has_ts"],
  postings: ["hash", "pass", "doc_id", "pos"],
};

const SCHEMA_SQL = [
  "CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;",
  "CREATE TABLE files (file_id INTEGER PRIMARY KEY AUTOINCREMENT, path_hash BLOB NOT NULL UNIQUE, format INTEGER NOT NULL, dev INTEGER NOT NULL, ino INTEGER NOT NULL, size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, offset INTEGER NOT NULL, head_len INTEGER NOT NULL, head_hash BLOB NOT NULL, role_state INTEGER NOT NULL DEFAULT 0, excluded INTEGER NOT NULL DEFAULT 0);",
  "CREATE TABLE docs (doc_id INTEGER PRIMARY KEY AUTOINCREMENT, file_id INTEGER NOT NULL, at_ms INTEGER NOT NULL, has_ts INTEGER NOT NULL DEFAULT 0);",
  "CREATE INDEX idx_docs_file_id ON docs (file_id);",
  "CREATE TABLE postings (hash INTEGER NOT NULL, pass INTEGER NOT NULL, doc_id INTEGER NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY (hash, pass, doc_id, pos)) WITHOUT ROWID;",
].join("\n");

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
}

export interface LoadedCacheMetaState {
  readonly seed: ShingleHashSeed;
  readonly postingCount: number;
  readonly excludeHashHex: string;
  readonly bloom: Uint8Array | null;
  readonly bloomCorrupt: boolean;
}

export interface CacheStateSnapshot {
  readonly seed: ShingleHashSeed;
  readonly postingCount: number;
  readonly excludeHashHex: string;
  readonly bloom: Uint8Array | null;
}

export function toBuffer(val: SQLOutputValue | undefined): Buffer | null {
  return val instanceof Uint8Array ? Buffer.from(val.buffer, val.byteOffset, val.byteLength) : null;
}

export function toSafeNumber(val: SQLOutputValue | undefined): number | null {
  if (typeof val === "number" && Number.isSafeInteger(val)) return val;
  if (typeof val === "bigint") {
    const n = Number(val);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function toBigIntVal(val: SQLOutputValue | undefined): bigint | null {
  if (typeof val === "bigint") return val;
  return typeof val === "number" && Number.isSafeInteger(val) ? BigInt(val) : null;
}

export function parseNonNegIntMeta(buf: Buffer | null): number | null {
  if (buf === null) return null;
  const text = buf.toString("utf8");
  if (!/^[0-9]+$/u.test(text)) return null;
  const n = Number.parseInt(text, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function computeBloomSha256(bloom: Uint8Array): Buffer {
  return createHash("sha256").update(bloom).digest();
}

export function readBloomState(db: DatabaseSync): { readonly bloom: Uint8Array | null; readonly bloomCorrupt: boolean } {
  const getMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
  const bloomRow = getMeta.get("bloom");
  const shaRow = getMeta.get("bloom_sha256");
  if (bloomRow === undefined) return { bloom: null, bloomCorrupt: shaRow !== undefined };
  const bloomBuf = toBuffer(bloomRow["value"]);
  const shaBuf = toBuffer(shaRow?.["value"]);
  const valid =
    bloomBuf !== null &&
    shaBuf !== null &&
    shaBuf.byteLength === BLOOM_SHA256_BYTES &&
    isValidBloomByteLength(bloomBuf.byteLength) &&
    computeBloomSha256(bloomBuf).equals(shaBuf);
  return valid ? { bloom: new Uint8Array(bloomBuf), bloomCorrupt: false } : { bloom: null, bloomCorrupt: true };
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
  const { bloom, bloomCorrupt } = readBloomState(db);
  return { seed: createShingleHashSeed(keyBuf), postingCount, excludeHashHex, bloom, bloomCorrupt };
}

/**
 * Rebuilds the Bloom filter via streaming row iteration (O(1) JS memory)
 * and persists both the Bloom bytes and their SHA-256 checksum.
 */
export function rebuildAndPersistBloomInTx(db: DatabaseSync, targetBytes: number): Uint8Array {
  const rebuilt = new Uint8Array(targetBytes);
  const stmt = db.prepare("SELECT DISTINCT hash FROM postings");
  stmt.setReadBigInts(true);
  for (const row of stmt.iterate()) {
    const hash = row["hash"];
    if (typeof hash === "bigint") bloomAddHash(rebuilt, hash);
  }
  const putMeta = db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  putMeta.run("bloom", rebuilt);
  putMeta.run("bloom_sha256", computeBloomSha256(rebuilt));
  return rebuilt;
}

export function repairBloomInTxIfNeeded(
  db: DatabaseSync,
  postingCount: number,
  bloom: Uint8Array | null,
  bloomCorrupt: boolean,
): Uint8Array | null {
  if (!bloomCorrupt) return bloom;
  const targetBytes = computeTargetBloomBytes(postingCount);
  if (targetBytes === 0) {
    db.prepare("DELETE FROM meta WHERE key IN ('bloom', 'bloom_sha256')").run();
    return null;
  }
  return rebuildAndPersistBloomInTx(db, targetBytes);
}

export function initializeSchemaInTx(db: DatabaseSync): CacheStateSnapshot {
  const hashKey = generateShingleHashKey();
  const emptyExcludeHash = emptyOwnerQuoteExcludeList().digestHex;
  db.exec(SCHEMA_SQL);
  const putMeta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
  putMeta.run("schema_version", Buffer.from(CACHE_SCHEMA_VERSION, "utf8"));
  putMeta.run("hash_key", hashKey);
  putMeta.run("posting_count", Buffer.from("0", "utf8"));
  putMeta.run("exclude_hash", Buffer.from(emptyExcludeHash, "utf8"));
  return {
    seed: createShingleHashSeed(hashKey),
    postingCount: 0,
    excludeHashHex: emptyExcludeHash,
    bloom: null,
  };
}

export function hasRequiredSchema(
  db: DatabaseSync,
  tables: readonly unknown[],
  requiredColumns: Readonly<Record<string, readonly string[]>> = REQUIRED_TABLE_COLUMNS,
): boolean {
  for (const [tableName, expectedCols] of Object.entries(requiredColumns)) {
    if (!tables.includes(tableName)) return false;
    const actualCols = new Set(
      db.prepare(`PRAGMA table_info(${tableName})`).all().map((row) => row["name"]),
    );
    if (!expectedCols.every((col) => actualCols.has(col))) return false;
  }
  return true;
}

export function parseStoredFileRow(row: Record<string, SQLOutputValue>): StoredFileRow | null {
  const fileId = toSafeNumber(row["file_id"]);
  const pathHash = toBuffer(row["path_hash"]);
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
    fileId === null || pathHash === null || format === null ||
    dev === null || ino === null || size === null ||
    mtimeNs === null || offset === null || headLen === null ||
    headHash === null || roleState === null || excluded === null
  ) {
    return null;
  }
  return {
    fileId, pathHashHex: pathHash.toString("hex"), format,
    dev, ino, size, mtimeNs, offset, headLen, headHash, roleState, excluded,
  };
}
