import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, fchmodSync, openSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type { OwnerQuotePass, ShinglePosting } from "../leak-guard/owner-quote-matcher.ts";
import {
  SHINGLE_HASH_KEY_BYTES, createShingleHashSeed, hashShingleToInt64, type ShingleHashSeed,
} from "../shared/shingle-hash.ts";
import {
  BLOOM_MIN_BYTES, bloomAddHash, bloomMayContainHash, computeBloomSha256, computeTargetBloomBytes,
  hasRequiredSchema, isQuickCheckOk, isValidBloomByteLength, listTableNames, parseNonNegIntMeta,
  toBuffer, toSafeNumber,
} from "../shared/sqlite-bloom.ts";
import {
  OwnerQuoteCacheError, ensureCacheDirWritable, extractSafeCacheErrorCode,
  isCorruptSqliteError, isSqliteSchemaError, removeDbFiles,
} from "../shared/sqlite-cache-error.ts";
import { queryPostingsInDb } from "./quote-cache-db.ts";
import { CACHE_DB_FILENAME } from "./quote-cache-schema.ts";

const SNAPSHOT_SCHEMA_VERSION = "1";
const SNAPSHOT_SCHEMA_SQL = [
  "CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;",
  "CREATE TABLE docs (doc_id INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, has_ts INTEGER NOT NULL DEFAULT 0);",
  "CREATE TABLE postings (hash INTEGER NOT NULL, pass INTEGER NOT NULL, doc_id INTEGER NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY (hash, pass, doc_id, pos)) WITHOUT ROWID;",
].join("\n");
const SOURCE_TABLES: Readonly<Record<string, readonly string[]>> = {
  meta: ["key", "value"],
  files: ["file_id", "path_hash", "format", "dev", "ino", "size", "mtime_ns", "offset", "head_len", "head_hash", "role_state", "excluded"],
  docs: ["doc_id", "file_id", "at_ms", "has_ts"],
  postings: ["hash", "pass", "doc_id", "pos"],
};
const SNAPSHOT_DOMAIN_TAG = Buffer.from("orca-board:pure-hash-snapshot:v1\0", "utf8");
const SHA256_BYTES = 32;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const EXPECTED_TABLES: readonly string[] = ["docs", "meta", "postings"];
const EXPECTED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  docs: ["at_ms", "doc_id", "has_ts"], meta: ["key", "value"], postings: ["doc_id", "hash", "pass", "pos"],
};
const REQUIRED_META_KEYS: readonly string[] = [
  "schema_version", "hash_key", "posting_count", "bloom", "bloom_sha256", "snapshot_sha256",
];
const ALLOWED_META_KEYS: ReadonlySet<string> = new Set([...REQUIRED_META_KEYS, "exported_at_ms"]);

export interface ExportPureHashSnapshotOptions { readonly cacheDir: string; readonly snapshotPath: string; readonly exportedAtMs?: number; }
export interface ExportPureHashSnapshotResult { readonly snapshotSha256: string; }
export type VerifyPureHashSnapshotResult =
  | { readonly ok: true; readonly snapshotSha256: string; readonly docCount: number; readonly postingCount: number }
  | { readonly ok: false; readonly reason: string };
export interface VerifiedPureHashSnapshotReader {
  readonly snapshotSha256: string;
  readonly queryPostings: (key: string, passMode: OwnerQuotePass, minAtMs: number) => readonly ShinglePosting[];
  readonly close: () => void;
}
interface DigestHeader { readonly schemaVersion: Buffer; readonly hashKey: Buffer; readonly bloom: Uint8Array; readonly bloomSha256: Buffer; }
type DigestOutcome =
  | { readonly ok: true; readonly snapshotSha256: string; readonly docCount: number; readonly postingCount: number }
  | { readonly ok: false; readonly reason: string };
type ValidationOutcome =
  | { readonly ok: true; readonly snapshotSha256: string; readonly docCount: number; readonly postingCount: number; readonly seed: ShingleHashSeed; readonly bloom: Uint8Array }
  | { readonly ok: false; readonly reason: string };

function hexDigestEquals(a: string, b: string): boolean {
  return SHA256_HEX_RE.test(a) && SHA256_HEX_RE.test(b) && timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}
function parseDigestHex(val: SQLOutputValue | undefined): string | null {
  if (typeof val === "string") return SHA256_HEX_RE.test(val) ? val : null;
  const buf = toBuffer(val);
  if (buf === null) return null;
  if (buf.byteLength === SHA256_BYTES) return buf.toString("hex");
  const text = buf.toString("utf8");
  return SHA256_HEX_RE.test(text) ? text : null;
}
function toInt64BigInt(val: SQLOutputValue | undefined): bigint | null {
  return typeof val === "bigint" && val >= INT64_MIN && val <= INT64_MAX ? val : null;
}
function updateLenPrefixed(hasher: ReturnType<typeof createHash>, data: Uint8Array): void {
  const len = Buffer.alloc(4);
  len.writeUInt32LE(data.byteLength, 0);
  hasher.update(len);
  hasher.update(data);
}
function updateCount(hasher: ReturnType<typeof createHash>, count: number): void {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(count), 0);
  hasher.update(buf);
}
function closeQuietly(db: DatabaseSync | undefined): void {
  if (db === undefined) return;
  try { db.close(); } catch (err: unknown) { if (!(err instanceof Error)) throw err; }
}
function isSameSortedList(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((item, idx) => item === expected[idx]);
}

function hashRowsInto(
  db: DatabaseSync,
  hasher: ReturnType<typeof createHash>,
  bloomCheck: Uint8Array | null,
): { readonly ok: true; readonly docCount: number; readonly postingCount: number } | { readonly ok: false; readonly reason: string } {
  const docStmt = db.prepare("SELECT doc_id, at_ms, has_ts FROM docs ORDER BY doc_id");
  docStmt.setReadBigInts(true);
  const docRec = Buffer.alloc(17);
  let docCount = 0;
  for (const row of docStmt.iterate()) {
    const [docId, atMs, hasTs] = [toInt64BigInt(row["doc_id"]), toInt64BigInt(row["at_ms"]), toInt64BigInt(row["has_ts"])];
    if (docId === null || atMs === null || (hasTs !== 0n && hasTs !== 1n)) return { ok: false, reason: "snapshot_docs_invalid" };
    docRec.writeBigInt64LE(docId, 0); docRec.writeBigInt64LE(atMs, 8); docRec.writeUInt8(Number(hasTs), 16);
    hasher.update(docRec); docCount += 1;
  }
  updateCount(hasher, docCount);
  const postStmt = db.prepare("SELECT hash, pass, doc_id, pos FROM postings ORDER BY hash, pass, doc_id, pos");
  postStmt.setReadBigInts(true);
  const postRec = Buffer.alloc(32);
  let postingCount = 0;
  for (const row of postStmt.iterate()) {
    const [hash, pass, docId, pos] = [toInt64BigInt(row["hash"]), toInt64BigInt(row["pass"]), toInt64BigInt(row["doc_id"]), toInt64BigInt(row["pos"])];
    if (hash === null || (pass !== 0n && pass !== 1n && pass !== 2n) || docId === null || pos === null || pos < 0n) {
      return { ok: false, reason: "snapshot_postings_invalid" };
    }
    if (bloomCheck !== null && !bloomMayContainHash(bloomCheck, hash)) return { ok: false, reason: "snapshot_bloom_missing_hash" };
    postRec.writeBigInt64LE(hash, 0); postRec.writeBigInt64LE(pass, 8); postRec.writeBigInt64LE(docId, 16); postRec.writeBigInt64LE(pos, 24);
    hasher.update(postRec); postingCount += 1;
  }
  updateCount(hasher, postingCount);
  return { ok: true, docCount, postingCount };
}

function computeSnapshotDigest(db: DatabaseSync, header: DigestHeader, verifyBloom = false): DigestOutcome {
  const hasher = createHash("sha256");
  hasher.update(SNAPSHOT_DOMAIN_TAG);
  for (const part of [header.schemaVersion, header.hashKey, header.bloom, header.bloomSha256]) updateLenPrefixed(hasher, part);
  const res = hashRowsInto(db, hasher, verifyBloom ? header.bloom : null);
  return res.ok ? { ok: true, snapshotSha256: hasher.digest("hex"), docCount: res.docCount, postingCount: res.postingCount } : res;
}

function validateSnapshotSchema(db: DatabaseSync): string | null {
  if (!isQuickCheckOk(db)) return "snapshot_sqlite_corrupt";
  const tables = listTableNames(db).filter((n): n is string => typeof n === "string" && !n.startsWith("sqlite_")).sort();
  if (!isSameSortedList(tables, EXPECTED_TABLES)) return "snapshot_unexpected_tables";
  for (const [table, expectedCols] of Object.entries(EXPECTED_COLUMNS)) {
    const actualCols = db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r["name"]).filter((n): n is string => typeof n === "string").sort();
    if (!isSameSortedList(actualCols, expectedCols)) return `snapshot_unexpected_columns_${table}`;
  }
  return null;
}

function validateSnapshotMeta(
  db: DatabaseSync,
): { readonly ok: true; readonly header: DigestHeader; readonly seed: ShingleHashSeed; readonly postingCount: number; readonly snapshotSha256: string } | { readonly ok: false; readonly reason: string } {
  const map = new Map<string, SQLOutputValue | undefined>();
  for (const row of db.prepare("SELECT key, value FROM meta").all()) {
    const key = row["key"];
    if (typeof key !== "string" || !ALLOWED_META_KEYS.has(key)) return { ok: false, reason: "snapshot_unexpected_meta_key" };
    map.set(key, row["value"]);
  }
  const missing = REQUIRED_META_KEYS.find((k) => !map.has(k));
  if (missing !== undefined) return { ok: false, reason: `snapshot_missing_meta_${missing}` };
  const schemaVersion = toBuffer(map.get("schema_version"));
  if (schemaVersion === null || schemaVersion.toString("utf8") !== SNAPSHOT_SCHEMA_VERSION) return { ok: false, reason: "snapshot_schema_version_mismatch" };
  const hashKey = toBuffer(map.get("hash_key"));
  if (hashKey === null || hashKey.byteLength !== SHINGLE_HASH_KEY_BYTES) return { ok: false, reason: "snapshot_hash_key_invalid" };
  const postingCount = parseNonNegIntMeta(toBuffer(map.get("posting_count")));
  if (postingCount === null) return { ok: false, reason: "snapshot_posting_count_invalid" };
  const bloomBuf = toBuffer(map.get("bloom"));
  if (bloomBuf === null || !isValidBloomByteLength(bloomBuf.byteLength)) return { ok: false, reason: "snapshot_bloom_invalid" };
  const bloomSha256 = computeBloomSha256(bloomBuf);
  const storedBloomSha = parseDigestHex(map.get("bloom_sha256"));
  if (storedBloomSha === null || !hexDigestEquals(storedBloomSha, bloomSha256.toString("hex"))) return { ok: false, reason: "snapshot_bloom_sha256_mismatch" };
  const snapshotSha256 = parseDigestHex(map.get("snapshot_sha256"));
  if (snapshotSha256 === null) return { ok: false, reason: "snapshot_sha256_invalid" };
  if (map.has("exported_at_ms") && parseNonNegIntMeta(toBuffer(map.get("exported_at_ms"))) === null) return { ok: false, reason: "snapshot_exported_at_invalid" };
  return { ok: true, header: { schemaVersion, hashKey, bloom: new Uint8Array(bloomBuf), bloomSha256 }, seed: createShingleHashSeed(hashKey), postingCount, snapshotSha256 };
}

function validateSnapshotDb(db: DatabaseSync, expectedSha256?: string): ValidationOutcome {
  if (expectedSha256 !== undefined && !SHA256_HEX_RE.test(expectedSha256)) return { ok: false, reason: "invalid_expected_sha256" };
  const schemaErr = validateSnapshotSchema(db);
  if (schemaErr !== null) return { ok: false, reason: schemaErr };
  const meta = validateSnapshotMeta(db);
  if (!meta.ok) return meta;
  const digest = computeSnapshotDigest(db, meta.header, true);
  if (!digest.ok) return digest;
  if (digest.postingCount !== meta.postingCount) return { ok: false, reason: "snapshot_posting_count_mismatch" };
  if (!hexDigestEquals(digest.snapshotSha256, meta.snapshotSha256)) return { ok: false, reason: "snapshot_sha256_mismatch" };
  if (expectedSha256 !== undefined && !hexDigestEquals(digest.snapshotSha256, expectedSha256)) return { ok: false, reason: "snapshot_expected_sha256_mismatch" };
  return { ok: true, snapshotSha256: digest.snapshotSha256, docCount: digest.docCount, postingCount: digest.postingCount, seed: meta.seed, bloom: meta.header.bloom };
}

function writeSnapshotMeta(
  targetDb: DatabaseSync,
  schemaVersion: Buffer,
  hashKey: Buffer,
  postingCount: number,
  bloom: Uint8Array,
  bloomSha256: Buffer,
  snapshotSha256: string,
  exportedAtMs: number | undefined,
): void {
  const putMeta = targetDb.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
  for (const [k, v] of [
    ["schema_version", schemaVersion], ["hash_key", hashKey],
    ["posting_count", Buffer.from(String(postingCount), "utf8")],
    ["bloom", bloom], ["bloom_sha256", bloomSha256],
    ["snapshot_sha256", Buffer.from(snapshotSha256, "utf8")],
    ...(exportedAtMs !== undefined ? [["exported_at_ms", Buffer.from(String(exportedAtMs), "utf8")]] : []),
  ] as const) putMeta.run(k, v);
}

function populateSnapshotDb(sourceDb: DatabaseSync, targetDb: DatabaseSync, exportedAtMs: number | undefined): string {
  if (!hasRequiredSchema(sourceDb, listTableNames(sourceDb), SOURCE_TABLES)) {
    throw new OwnerQuoteCacheError("cache_io_error", "source_schema_invalid");
  }
  const rawKey = toBuffer(sourceDb.prepare("SELECT value FROM meta WHERE key = 'hash_key'").get()?.["value"]);
  if (rawKey === null || rawKey.byteLength !== SHINGLE_HASH_KEY_BYTES) throw new OwnerQuoteCacheError("cache_io_error", "source_hash_key_invalid");
  const expectedPostings = toSafeNumber(sourceDb.prepare("SELECT COUNT(*) AS cnt FROM postings").get()?.["cnt"]);
  if (expectedPostings === null || expectedPostings < 0) throw new OwnerQuoteCacheError("cache_io_error", "source_posting_count_invalid");
  const hashKey = Buffer.from(rawKey);
  const bloom = new Uint8Array(Math.max(BLOOM_MIN_BYTES, computeTargetBloomBytes(expectedPostings)));
  targetDb.exec("PRAGMA journal_mode = DELETE; PRAGMA temp_store = MEMORY; PRAGMA synchronous = NORMAL; BEGIN IMMEDIATE;");
  try {
    targetDb.exec(SNAPSHOT_SCHEMA_SQL);
    const insDoc = targetDb.prepare("INSERT INTO docs (doc_id, at_ms, has_ts) VALUES (?, ?, ?)");
    const selDocs = sourceDb.prepare("SELECT doc_id, at_ms, has_ts FROM docs ORDER BY doc_id");
    selDocs.setReadBigInts(true);
    for (const r of selDocs.iterate()) insDoc.run(r["doc_id"] ?? null, r["at_ms"] ?? null, r["has_ts"] ?? null);
    const insPost = targetDb.prepare("INSERT INTO postings (hash, pass, doc_id, pos) VALUES (?, ?, ?, ?)");
    const selPosts = sourceDb.prepare("SELECT hash, pass, doc_id, pos FROM postings ORDER BY hash, pass, doc_id, pos");
    selPosts.setReadBigInts(true);
    let postingCount = 0;
    for (const r of selPosts.iterate()) {
      const hash = r["hash"];
      if (typeof hash !== "bigint") throw new OwnerQuoteCacheError("cache_io_error", "source_postings_invalid");
      insPost.run(hash, r["pass"] ?? null, r["doc_id"] ?? null, r["pos"] ?? null);
      bloomAddHash(bloom, hash); postingCount += 1;
    }
    const [schemaVersion, bloomSha256] = [Buffer.from(SNAPSHOT_SCHEMA_VERSION, "utf8"), computeBloomSha256(bloom)];
    const digest = computeSnapshotDigest(targetDb, { schemaVersion, hashKey, bloom, bloomSha256 });
    if (!digest.ok) throw new OwnerQuoteCacheError("cache_io_error", digest.reason);
    writeSnapshotMeta(targetDb, schemaVersion, hashKey, postingCount, bloom, bloomSha256, digest.snapshotSha256, exportedAtMs);
    targetDb.exec("COMMIT;");
    return digest.snapshotSha256;
  } catch (err: unknown) {
    try { targetDb.exec("ROLLBACK;"); } catch (rbErr: unknown) { if (!(rbErr instanceof Error)) throw rbErr; }
    throw err;
  }
}

export function exportPureHashSnapshot(options: ExportPureHashSnapshotOptions): ExportPureHashSnapshotResult {
  if (options.exportedAtMs !== undefined && (!Number.isSafeInteger(options.exportedAtMs) || options.exportedAtMs < 0)) {
    throw new OwnerQuoteCacheError("invalid_options");
  }
  let sourceDb: DatabaseSync | undefined; let targetDb: DatabaseSync | undefined; let tmpPath: string | undefined;
  try {
    sourceDb = new DatabaseSync(join(options.cacheDir, CACHE_DB_FILENAME), { readOnly: true });
    sourceDb.exec("BEGIN;");
    const dir = dirname(options.snapshotPath); ensureCacheDirWritable(dir);
    tmpPath = join(dir, `.${basename(options.snapshotPath)}.${String(process.pid)}.${randomBytes(8).toString("hex")}.tmp`);
    const fd = openSync(tmpPath, "wx", 0o600); try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
    targetDb = new DatabaseSync(tmpPath);
    const snapshotSha256 = populateSnapshotDb(sourceDb, targetDb, options.exportedAtMs);
    sourceDb.exec("COMMIT;"); closeQuietly(targetDb); targetDb = undefined;
    chmodSync(tmpPath, 0o600); renameSync(tmpPath, options.snapshotPath); tmpPath = undefined; chmodSync(options.snapshotPath, 0o600);
    return { snapshotSha256 };
  } catch (err: unknown) {
    closeQuietly(targetDb); if (tmpPath !== undefined) removeDbFiles(tmpPath);
    if (err instanceof OwnerQuoteCacheError) throw err;
    throw new OwnerQuoteCacheError("cache_io_error", extractSafeCacheErrorCode(err));
  } finally { closeQuietly(sourceDb); }
}

function openAndValidateSnapshot(
  snapshotPath: string,
  expectedSha256?: string,
): ({ readonly ok: true; readonly db: DatabaseSync } & Extract<ValidationOutcome, { readonly ok: true }>) | { readonly ok: false; readonly reason: string } {
  if (typeof snapshotPath !== "string" || snapshotPath.trim() === "") return { ok: false, reason: "snapshot_path_invalid" };
  let db: DatabaseSync | undefined;
  try {
    if (!statSync(snapshotPath).isFile()) return { ok: false, reason: "snapshot_not_file" };
    db = new DatabaseSync(snapshotPath, { readOnly: true });
    const result = validateSnapshotDb(db, expectedSha256);
    if (!result.ok) { closeQuietly(db); return result; }
    return { ...result, db };
  } catch (err: unknown) {
    closeQuietly(db);
    if (isCorruptSqliteError(err) || isSqliteSchemaError(err)) return { ok: false, reason: "snapshot_sqlite_corrupt" };
    return { ok: false, reason: extractSafeCacheErrorCode(err) ?? "snapshot_open_failed" };
  }
}

export function verifyPureHashSnapshot(snapshotPath: string, expectedSha256?: string): VerifyPureHashSnapshotResult {
  const opened = openAndValidateSnapshot(snapshotPath, expectedSha256);
  if (!opened.ok) return opened;
  opened.db.close();
  return { ok: true, snapshotSha256: opened.snapshotSha256, docCount: opened.docCount, postingCount: opened.postingCount };
}

export function openVerifiedPureHashSnapshot(snapshotPath: string, expectedSha256?: string): VerifiedPureHashSnapshotReader {
  const opened = openAndValidateSnapshot(snapshotPath, expectedSha256);
  if (!opened.ok) throw new OwnerQuoteCacheError("snapshot_invalid", opened.reason);
  const stmtSelect = opened.db.prepare(
    "SELECT p.pass, p.doc_id, p.pos FROM postings p JOIN docs d ON d.doc_id = p.doc_id WHERE p.hash = ? AND d.at_ms >= ?",
  );
  return {
    snapshotSha256: opened.snapshotSha256,
    queryPostings: (key, passMode, minAtMs) => queryPostingsInDb({
      stmtSelect, bloom: opened.bloom, hash: hashShingleToInt64(key, opened.seed), passMode, minAtMs, dbPath: snapshotPath,
    }),
    close: () => { opened.db.close(); },
  };
}
