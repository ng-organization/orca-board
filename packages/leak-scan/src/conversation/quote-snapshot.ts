import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fchmodSync, openSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { OwnerQuotePass, ShinglePosting } from "../leak-guard/owner-quote-matcher.ts";
import {
  SHINGLE_HASH_KEY_BYTES,
  hashShingleToInt64,
  type ShingleHashSeed,
} from "../shared/shingle-hash.ts";
import {
  BLOOM_MIN_BYTES,
  bloomAddHash,
  computeBloomSha256,
  computeTargetBloomBytes,
  toBuffer,
  toSafeNumber,
} from "../shared/sqlite-bloom.ts";
import {
  OwnerQuoteCacheError,
  assertPathOutsideDbFiles,
  ensureCacheDirWritable,
  extractSafeCacheErrorCode,
  isCorruptSqliteError,
  isSqliteSchemaError,
  removeDbFiles,
} from "../shared/sqlite-cache-error.ts";
import {
  SNAPSHOT_SCHEMA_VERSION,
  computeSnapshotDigest,
  hasRequiredSchema,
  isValidSha256Hex,
  listTableNames,
  sha256HexEquals,
  validateExactSqliteSchema,
  validateSnapshotMeta,
  writeSnapshotMeta,
  type SnapshotDigestHeader,
} from "../shared/sqlite-integrity.ts";
import { closeDbQuietly } from "../shared/sqlite-wal-open.ts";
import { queryPostingsInDb } from "./quote-cache-db.ts";
import { CACHE_DB_FILENAME, REQUIRED_TABLE_COLUMNS } from "./quote-cache-schema.ts";

const SNAPSHOT_SCHEMA_SQL = [
  "CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;",
  "CREATE TABLE docs (doc_id INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, has_ts INTEGER NOT NULL DEFAULT 0);",
  "CREATE TABLE postings (hash INTEGER NOT NULL, pass INTEGER NOT NULL, doc_id INTEGER NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY (hash, pass, doc_id, pos)) WITHOUT ROWID;",
].join("\n");
const EXPECTED_TABLES: readonly string[] = ["docs", "meta", "postings"];
const EXPECTED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  docs: ["at_ms", "doc_id", "has_ts"],
  meta: ["key", "value"],
  postings: ["doc_id", "hash", "pass", "pos"],
};

export interface ExportPureHashSnapshotOptions {
  readonly cacheDir: string;
  readonly snapshotPath: string;
  readonly exportedAtMs?: number;
}
export interface ExportPureHashSnapshotResult {
  readonly snapshotSha256: string;
}
export type VerifyPureHashSnapshotResult =
  | { readonly ok: true; readonly snapshotSha256: string; readonly docCount: number; readonly postingCount: number }
  | { readonly ok: false; readonly reason: string };
export interface VerifiedPureHashSnapshotReader {
  readonly snapshotSha256: string;
  readonly queryPostings: (key: string, passMode: OwnerQuotePass, minAtMs: number) => readonly ShinglePosting[];
  readonly close: () => void;
}
type ValidationOutcome =
  | {
      readonly ok: true;
      readonly snapshotSha256: string;
      readonly docCount: number;
      readonly postingCount: number;
      readonly seed: ShingleHashSeed;
      readonly bloom: Uint8Array;
    }
  | { readonly ok: false; readonly reason: string };

function validateSnapshotDb(db: DatabaseSync, expectedSha256?: string): ValidationOutcome {
  if (expectedSha256 !== undefined && !isValidSha256Hex(expectedSha256)) {
    return { ok: false, reason: "invalid_expected_sha256" };
  }
  const schemaErr = validateExactSqliteSchema(db, EXPECTED_TABLES, EXPECTED_COLUMNS);
  if (schemaErr !== null) return { ok: false, reason: schemaErr };
  const meta = validateSnapshotMeta(db);
  if (!meta.ok) return meta;
  const digest = computeSnapshotDigest(db, meta.header, true);
  if (!digest.ok) return digest;
  if (digest.postingCount !== meta.postingCount) {
    return { ok: false, reason: "snapshot_posting_count_mismatch" };
  }
  if (!sha256HexEquals(digest.snapshotSha256, meta.snapshotSha256)) {
    return { ok: false, reason: "snapshot_sha256_mismatch" };
  }
  if (expectedSha256 !== undefined && !sha256HexEquals(digest.snapshotSha256, expectedSha256)) {
    return { ok: false, reason: "snapshot_expected_sha256_mismatch" };
  }
  return {
    ok: true,
    snapshotSha256: digest.snapshotSha256,
    docCount: digest.docCount,
    postingCount: digest.postingCount,
    seed: meta.seed,
    bloom: meta.header.bloom,
  };
}

function populateSnapshotDb(
  sourceDb: DatabaseSync,
  targetDb: DatabaseSync,
  exportedAtMs: number | undefined,
): string {
  if (!hasRequiredSchema(sourceDb, listTableNames(sourceDb), REQUIRED_TABLE_COLUMNS)) {
    throw new OwnerQuoteCacheError("cache_io_error", "source_schema_invalid");
  }
  const rawKey = toBuffer(sourceDb.prepare("SELECT value FROM meta WHERE key = 'hash_key'").get()?.["value"]);
  if (rawKey === null || rawKey.byteLength !== SHINGLE_HASH_KEY_BYTES) {
    throw new OwnerQuoteCacheError("cache_io_error", "source_hash_key_invalid");
  }
  const expectedPostings = toSafeNumber(sourceDb.prepare("SELECT COUNT(*) AS cnt FROM postings").get()?.["cnt"]);
  if (expectedPostings === null || expectedPostings < 0) {
    throw new OwnerQuoteCacheError("cache_io_error", "source_posting_count_invalid");
  }
  const hashKey = Buffer.from(rawKey);
  const bloom = new Uint8Array(Math.max(BLOOM_MIN_BYTES, computeTargetBloomBytes(expectedPostings)));
  targetDb.exec("PRAGMA journal_mode = DELETE; PRAGMA temp_store = MEMORY; PRAGMA synchronous = NORMAL; BEGIN IMMEDIATE;");
  try {
    targetDb.exec(SNAPSHOT_SCHEMA_SQL);
    const insDoc = targetDb.prepare("INSERT INTO docs (doc_id, at_ms, has_ts) VALUES (?, ?, ?)");
    const selDocs = sourceDb.prepare("SELECT doc_id, at_ms, has_ts FROM docs ORDER BY doc_id");
    selDocs.setReadBigInts(true);
    for (const r of selDocs.iterate()) {
      insDoc.run(r["doc_id"] ?? null, r["at_ms"] ?? null, r["has_ts"] ?? null);
    }
    const insPost = targetDb.prepare("INSERT INTO postings (hash, pass, doc_id, pos) VALUES (?, ?, ?, ?)");
    const selPosts = sourceDb.prepare("SELECT hash, pass, doc_id, pos FROM postings ORDER BY hash, pass, doc_id, pos");
    selPosts.setReadBigInts(true);
    let postingCount = 0;
    for (const r of selPosts.iterate()) {
      const hash = r["hash"];
      if (typeof hash !== "bigint") {
        throw new OwnerQuoteCacheError("cache_io_error", "source_postings_invalid");
      }
      insPost.run(hash, r["pass"] ?? null, r["doc_id"] ?? null, r["pos"] ?? null);
      bloomAddHash(bloom, hash);
      postingCount += 1;
    }
    const header: SnapshotDigestHeader = {
      schemaVersion: Buffer.from(SNAPSHOT_SCHEMA_VERSION, "utf8"),
      hashKey,
      bloom,
      bloomSha256: computeBloomSha256(bloom),
    };
    const digest = computeSnapshotDigest(targetDb, header);
    if (!digest.ok) throw new OwnerQuoteCacheError("cache_io_error", digest.reason);
    writeSnapshotMeta(targetDb, header, postingCount, digest.snapshotSha256, exportedAtMs);
    targetDb.exec("COMMIT;");
    return digest.snapshotSha256;
  } catch (err: unknown) {
    try {
      targetDb.exec("ROLLBACK;");
    } catch (rbErr: unknown) {
      if (!(rbErr instanceof Error)) throw rbErr;
    }
    throw err;
  }
}

export function exportPureHashSnapshot(options: ExportPureHashSnapshotOptions): ExportPureHashSnapshotResult {
  if (options.exportedAtMs !== undefined && (!Number.isSafeInteger(options.exportedAtMs) || options.exportedAtMs < 0)) {
    throw new OwnerQuoteCacheError("invalid_options");
  }
  const localDbPath = join(options.cacheDir, CACHE_DB_FILENAME);
  assertPathOutsideDbFiles(options.snapshotPath, localDbPath, "snapshot_overwrites_local_cache");
  let sourceDb: DatabaseSync | undefined;
  let targetDb: DatabaseSync | undefined;
  let tmpPath: string | undefined;
  try {
    sourceDb = new DatabaseSync(localDbPath, { readOnly: true });
    sourceDb.exec("BEGIN;");
    const dir = dirname(options.snapshotPath);
    ensureCacheDirWritable(dir);
    tmpPath = join(dir, `.${basename(options.snapshotPath)}.${String(process.pid)}.${randomBytes(8).toString("hex")}.tmp`);
    const fd = openSync(tmpPath, "wx", 0o600);
    try {
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
    targetDb = new DatabaseSync(tmpPath);
    const snapshotSha256 = populateSnapshotDb(sourceDb, targetDb, options.exportedAtMs);
    sourceDb.exec("COMMIT;");
    closeDbQuietly(targetDb);
    targetDb = undefined;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, options.snapshotPath);
    tmpPath = undefined;
    chmodSync(options.snapshotPath, 0o600);
    return { snapshotSha256 };
  } catch (err: unknown) {
    closeDbQuietly(targetDb);
    if (tmpPath !== undefined) removeDbFiles(tmpPath);
    if (err instanceof OwnerQuoteCacheError) throw err;
    throw new OwnerQuoteCacheError("cache_io_error", extractSafeCacheErrorCode(err));
  } finally {
    closeDbQuietly(sourceDb);
  }
}

function openAndValidateSnapshot(
  snapshotPath: string,
  expectedSha256?: string,
):
  | ({ readonly ok: true; readonly db: DatabaseSync } & Extract<ValidationOutcome, { readonly ok: true }>)
  | { readonly ok: false; readonly reason: string } {
  if (typeof snapshotPath !== "string" || snapshotPath.trim() === "") {
    return { ok: false, reason: "snapshot_path_invalid" };
  }
  let db: DatabaseSync | undefined;
  try {
    if (!statSync(snapshotPath).isFile()) return { ok: false, reason: "snapshot_not_file" };
    db = new DatabaseSync(snapshotPath, { readOnly: true });
    const result = validateSnapshotDb(db, expectedSha256);
    if (!result.ok) {
      closeDbQuietly(db);
      return result;
    }
    return { ...result, db };
  } catch (err: unknown) {
    closeDbQuietly(db);
    if (isCorruptSqliteError(err) || isSqliteSchemaError(err)) {
      return { ok: false, reason: "snapshot_sqlite_corrupt" };
    }
    return { ok: false, reason: extractSafeCacheErrorCode(err) ?? "snapshot_open_failed" };
  }
}

export function verifyPureHashSnapshot(
  snapshotPath: string,
  expectedSha256?: string,
): VerifyPureHashSnapshotResult {
  const opened = openAndValidateSnapshot(snapshotPath, expectedSha256);
  if (!opened.ok) return opened;
  opened.db.close();
  return {
    ok: true,
    snapshotSha256: opened.snapshotSha256,
    docCount: opened.docCount,
    postingCount: opened.postingCount,
  };
}

export function openVerifiedPureHashSnapshot(
  snapshotPath: string,
  expectedSha256?: string,
): VerifiedPureHashSnapshotReader {
  const opened = openAndValidateSnapshot(snapshotPath, expectedSha256);
  if (!opened.ok) throw new OwnerQuoteCacheError("snapshot_invalid", opened.reason);
  const stmtSelect = opened.db.prepare(
    "SELECT p.pass, p.doc_id, p.pos FROM postings p JOIN docs d ON d.doc_id = p.doc_id WHERE p.hash = ? AND d.at_ms >= ?",
  );
  return {
    snapshotSha256: opened.snapshotSha256,
    queryPostings: (key, passMode, minAtMs) =>
      queryPostingsInDb({
        stmtSelect,
        bloom: opened.bloom,
        hash: hashShingleToInt64(key, opened.seed),
        passMode,
        minAtMs,
        dbPath: snapshotPath,
      }),
    close: () => {
      opened.db.close();
    },
  };
}
