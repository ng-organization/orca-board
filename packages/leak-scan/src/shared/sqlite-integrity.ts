import { createHash, timingSafeEqual } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { SHINGLE_HASH_KEY_BYTES, createShingleHashSeed, type ShingleHashSeed } from "./shingle-hash.ts";
import {
  bloomMayContainHash,
  computeBloomSha256,
  isValidBloomByteLength,
  parseNonNegIntMeta,
  toBuffer,
  toSafeNumber,
} from "./sqlite-bloom.ts";

const SHA256_BYTES = 32;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const SNAPSHOT_DOMAIN_TAG = Buffer.from("orca-board:pure-hash-snapshot:v1\0", "utf8");
export const SNAPSHOT_SCHEMA_VERSION = "1";
const REQUIRED_SNAPSHOT_META_KEYS: readonly string[] = [
  "schema_version", "hash_key", "posting_count", "bloom", "bloom_sha256", "snapshot_sha256",
];
const ALLOWED_SNAPSHOT_META_KEYS: ReadonlySet<string> = new Set([
  ...REQUIRED_SNAPSHOT_META_KEYS,
  "exported_at_ms",
]);

export interface SnapshotDigestHeader {
  readonly schemaVersion: Buffer;
  readonly hashKey: Buffer;
  readonly bloom: Uint8Array;
  readonly bloomSha256: Buffer;
}

type CountOutcome =
  | { readonly ok: true; readonly count: number }
  | { readonly ok: false; readonly reason: string };

export type SnapshotDigestOutcome =
  | { readonly ok: true; readonly snapshotSha256: string; readonly docCount: number; readonly postingCount: number }
  | { readonly ok: false; readonly reason: string };

export type SnapshotMetaOutcome =
  | {
      readonly ok: true;
      readonly header: SnapshotDigestHeader;
      readonly seed: ShingleHashSeed;
      readonly postingCount: number;
      readonly snapshotSha256: string;
    }
  | { readonly ok: false; readonly reason: string };

export function listTableNames(db: DatabaseSync): readonly unknown[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => row["name"]);
}

export function isQuickCheckOk(db: DatabaseSync): boolean {
  const quick = db.prepare("PRAGMA quick_check(1)").all();
  return quick.length === 1 && quick[0]?.["quick_check"] === "ok";
}

export function hasRequiredSchema(
  db: DatabaseSync,
  tables: readonly unknown[],
  requiredColumns: Readonly<Record<string, readonly string[]>>,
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

function isSameSortedStringList(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((item, idx) => item === expected[idx]);
}

function collectExactUserTables(db: DatabaseSync): readonly string[] | string {
  const tables: string[] = [];
  for (const row of db.prepare("SELECT type, name FROM sqlite_master").all()) {
    const type = row["type"];
    const name = row["name"];
    if (typeof type !== "string" || typeof name !== "string") return "snapshot_sqlite_corrupt";
    if (name.startsWith("sqlite_")) {
      if (type !== "table" && type !== "index") return "snapshot_unexpected_objects";
      continue;
    }
    if (type !== "table") return "snapshot_unexpected_objects";
    tables.push(name);
  }
  return tables.sort();
}

export function validateExactSqliteSchema(
  db: DatabaseSync,
  expectedTables: readonly string[],
  expectedColumns: Readonly<Record<string, readonly string[]>>,
): string | null {
  if (!isQuickCheckOk(db)) return "snapshot_sqlite_corrupt";
  const tables = collectExactUserTables(db);
  if (typeof tables === "string") return tables;
  if (!isSameSortedStringList(tables, expectedTables)) return "snapshot_unexpected_tables";
  for (const [table, expectedCols] of Object.entries(expectedColumns)) {
    const actualCols = db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => row["name"])
      .filter((name): name is string => typeof name === "string")
      .sort();
    if (!isSameSortedStringList(actualCols, expectedCols)) {
      return `snapshot_unexpected_columns_${table}`;
    }
  }
  const freelistCount = toSafeNumber(db.prepare("PRAGMA freelist_count").get()?.["freelist_count"]);
  return freelistCount === 0 ? null : "snapshot_freelist_not_empty";
}

export function sha256HexEquals(a: string, b: string): boolean {
  return (
    SHA256_HEX_RE.test(a) &&
    SHA256_HEX_RE.test(b) &&
    timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"))
  );
}

export function isValidSha256Hex(value: string): boolean {
  return SHA256_HEX_RE.test(value);
}

function parseSha256DigestHex(val: SQLOutputValue | undefined): string | null {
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

function updateLenPrefixedBytes(hasher: ReturnType<typeof createHash>, data: Uint8Array): void {
  const len = Buffer.alloc(4);
  len.writeUInt32LE(data.byteLength, 0);
  hasher.update(len);
  hasher.update(data);
}

function updateUint64Count(hasher: ReturnType<typeof createHash>, count: number): void {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(count), 0);
  hasher.update(buf);
}

function hashDocsInto(db: DatabaseSync, hasher: ReturnType<typeof createHash>): CountOutcome {
  const docStmt = db.prepare("SELECT doc_id, at_ms, has_ts FROM docs ORDER BY doc_id");
  docStmt.setReadBigInts(true);
  const docRec = Buffer.alloc(17);
  let docCount = 0;
  for (const row of docStmt.iterate()) {
    const docId = toInt64BigInt(row["doc_id"]);
    const atMs = toInt64BigInt(row["at_ms"]);
    const hasTs = toInt64BigInt(row["has_ts"]);
    if (docId === null || atMs === null || (hasTs !== 0n && hasTs !== 1n)) {
      return { ok: false, reason: "snapshot_docs_invalid" };
    }
    docRec.writeBigInt64LE(docId, 0);
    docRec.writeBigInt64LE(atMs, 8);
    docRec.writeUInt8(Number(hasTs), 16);
    hasher.update(docRec);
    docCount += 1;
  }
  updateUint64Count(hasher, docCount);
  return { ok: true, count: docCount };
}

function hashPostingsInto(
  db: DatabaseSync,
  hasher: ReturnType<typeof createHash>,
  bloomCheck: Uint8Array | null,
): CountOutcome {
  const postStmt = db.prepare(
    "SELECT hash, pass, doc_id, pos FROM postings ORDER BY hash, pass, doc_id, pos",
  );
  postStmt.setReadBigInts(true);
  const postRec = Buffer.alloc(32);
  let postingCount = 0;
  for (const row of postStmt.iterate()) {
    const hash = toInt64BigInt(row["hash"]);
    const pass = toInt64BigInt(row["pass"]);
    const docId = toInt64BigInt(row["doc_id"]);
    const pos = toInt64BigInt(row["pos"]);
    if (hash === null || (pass !== 0n && pass !== 1n && pass !== 2n) || docId === null || pos === null || pos < 0n) {
      return { ok: false, reason: "snapshot_postings_invalid" };
    }
    if (bloomCheck !== null && !bloomMayContainHash(bloomCheck, hash)) {
      return { ok: false, reason: "snapshot_bloom_missing_hash" };
    }
    postRec.writeBigInt64LE(hash, 0);
    postRec.writeBigInt64LE(pass, 8);
    postRec.writeBigInt64LE(docId, 16);
    postRec.writeBigInt64LE(pos, 24);
    hasher.update(postRec);
    postingCount += 1;
  }
  updateUint64Count(hasher, postingCount);
  return { ok: true, count: postingCount };
}

export function computeSnapshotDigest(
  db: DatabaseSync,
  header: SnapshotDigestHeader,
  verifyBloom = false,
): SnapshotDigestOutcome {
  const hasher = createHash("sha256");
  hasher.update(SNAPSHOT_DOMAIN_TAG);
  for (const part of [header.schemaVersion, header.hashKey, header.bloom, header.bloomSha256]) {
    updateLenPrefixedBytes(hasher, part);
  }
  const docsRes = hashDocsInto(db, hasher);
  if (!docsRes.ok) return docsRes;
  const postsRes = hashPostingsInto(db, hasher, verifyBloom ? header.bloom : null);
  if (!postsRes.ok) return postsRes;
  return {
    ok: true,
    snapshotSha256: hasher.digest("hex"),
    docCount: docsRes.count,
    postingCount: postsRes.count,
  };
}

export function validateSnapshotMeta(db: DatabaseSync): SnapshotMetaOutcome {
  const map = new Map<string, SQLOutputValue | undefined>();
  for (const row of db.prepare("SELECT key, value FROM meta").all()) {
    const key = row["key"];
    if (typeof key !== "string" || !ALLOWED_SNAPSHOT_META_KEYS.has(key)) {
      return { ok: false, reason: "snapshot_unexpected_meta_key" };
    }
    map.set(key, row["value"]);
  }
  const missing = REQUIRED_SNAPSHOT_META_KEYS.find((k) => !map.has(k));
  if (missing !== undefined) return { ok: false, reason: `snapshot_missing_meta_${missing}` };
  const schemaVersion = toBuffer(map.get("schema_version"));
  if (schemaVersion === null || schemaVersion.toString("utf8") !== SNAPSHOT_SCHEMA_VERSION) {
    return { ok: false, reason: "snapshot_schema_version_mismatch" };
  }
  const hashKey = toBuffer(map.get("hash_key"));
  if (hashKey === null || hashKey.byteLength !== SHINGLE_HASH_KEY_BYTES) {
    return { ok: false, reason: "snapshot_hash_key_invalid" };
  }
  const postingCount = parseNonNegIntMeta(toBuffer(map.get("posting_count")));
  if (postingCount === null) return { ok: false, reason: "snapshot_posting_count_invalid" };
  const bloomBuf = toBuffer(map.get("bloom"));
  if (bloomBuf === null || !isValidBloomByteLength(bloomBuf.byteLength)) {
    return { ok: false, reason: "snapshot_bloom_invalid" };
  }
  const bloomSha256 = computeBloomSha256(bloomBuf);
  const storedBloomSha = parseSha256DigestHex(map.get("bloom_sha256"));
  if (storedBloomSha === null || !sha256HexEquals(storedBloomSha, bloomSha256.toString("hex"))) {
    return { ok: false, reason: "snapshot_bloom_sha256_mismatch" };
  }
  const snapshotSha256 = parseSha256DigestHex(map.get("snapshot_sha256"));
  if (snapshotSha256 === null) return { ok: false, reason: "snapshot_sha256_invalid" };
  if (map.has("exported_at_ms") && parseNonNegIntMeta(toBuffer(map.get("exported_at_ms"))) === null) {
    return { ok: false, reason: "snapshot_exported_at_invalid" };
  }
  return {
    ok: true,
    header: { schemaVersion, hashKey, bloom: new Uint8Array(bloomBuf), bloomSha256 },
    seed: createShingleHashSeed(hashKey),
    postingCount,
    snapshotSha256,
  };
}

export function writeSnapshotMeta(
  targetDb: DatabaseSync,
  header: SnapshotDigestHeader,
  postingCount: number,
  snapshotSha256: string,
  exportedAtMs: number | undefined,
): void {
  const putMeta = targetDb.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
  const entries = [
    ["schema_version", header.schemaVersion],
    ["hash_key", header.hashKey],
    ["posting_count", Buffer.from(String(postingCount), "utf8")],
    ["bloom", header.bloom],
    ["bloom_sha256", header.bloomSha256],
    ["snapshot_sha256", Buffer.from(snapshotSha256, "utf8")],
    ...(exportedAtMs !== undefined ? [["exported_at_ms", Buffer.from(String(exportedAtMs), "utf8")]] : []),
  ] as const;
  for (const [k, v] of entries) {
    putMeta.run(k, v);
  }
}
