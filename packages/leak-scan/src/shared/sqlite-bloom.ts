import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue, StatementSync } from "node:sqlite";

const BLOOM_MIN_POSTINGS = 20_000;
export const BLOOM_MIN_BYTES = 64 * 1024;
const BLOOM_MAX_BYTES = 4 * 1024 * 1024;
const BLOOM_SHA256_BYTES = 32;

export function isValidBloomByteLength(byteLength: number): boolean {
  if (byteLength < BLOOM_MIN_BYTES || byteLength > BLOOM_MAX_BYTES) return false;
  return (byteLength & (byteLength - 1)) === 0;
}

export function computeTargetBloomBytes(postingCount: number): number {
  if (postingCount < BLOOM_MIN_POSTINGS) return 0;
  let size = BLOOM_MIN_BYTES;
  const desired = postingCount * 2;
  while (size < desired && size < BLOOM_MAX_BYTES) size *= 2;
  return size;
}

function bloomBitPositions(hash: bigint, bitMask: bigint): readonly [number, number, number] {
  const unsigned = BigInt.asUintN(64, hash);
  return [
    Number(unsigned & bitMask),
    Number((unsigned >> 21n) & bitMask),
    Number((unsigned >> 42n) & bitMask),
  ];
}

export function bloomAddHash(bloom: Uint8Array, hash: bigint): void {
  const bitMask = BigInt(bloom.byteLength * 8 - 1);
  const [b1, b2, b3] = bloomBitPositions(hash, bitMask);
  bloom[b1 >>> 3] = (bloom[b1 >>> 3] ?? 0) | (1 << (b1 & 7));
  bloom[b2 >>> 3] = (bloom[b2 >>> 3] ?? 0) | (1 << (b2 & 7));
  bloom[b3 >>> 3] = (bloom[b3 >>> 3] ?? 0) | (1 << (b3 & 7));
}

export function bloomMayContainHash(bloom: Uint8Array, hash: bigint): boolean {
  const bitMask = BigInt(bloom.byteLength * 8 - 1);
  const [b1, b2, b3] = bloomBitPositions(hash, bitMask);
  return (
    (((bloom[b1 >>> 3] ?? 0) >>> (b1 & 7)) & 1) === 1 &&
    (((bloom[b2 >>> 3] ?? 0) >>> (b2 & 7)) & 1) === 1 &&
    (((bloom[b3 >>> 3] ?? 0) >>> (b3 & 7)) & 1) === 1
  );
}

export function toBuffer(val: SQLOutputValue | undefined): Buffer | null {
  return val instanceof Uint8Array
    ? Buffer.from(val.buffer, val.byteOffset, val.byteLength)
    : null;
}

export function toSafeNumber(val: SQLOutputValue | undefined): number | null {
  if (typeof val === "number" && Number.isSafeInteger(val)) return val;
  if (typeof val === "bigint") {
    const num = Number(val);
    return Number.isSafeInteger(num) ? num : null;
  }
  return null;
}

export function parseNonNegIntMeta(buf: Buffer | null): number | null {
  if (buf === null) return null;
  const text = buf.toString("utf8");
  if (!/^[0-9]+$/u.test(text)) return null;
  const num = Number.parseInt(text, 10);
  return Number.isSafeInteger(num) && num >= 0 ? num : null;
}

export function computeBloomSha256(bloom: Uint8Array): Buffer {
  return createHash("sha256").update(bloom).digest();
}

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
      db
        .prepare(`PRAGMA table_info(${tableName})`)
        .all()
        .map((row) => row["name"]),
    );
    if (!expectedCols.every((col) => actualCols.has(col))) return false;
  }
  return true;
}

export function readBloomState(
  db: DatabaseSync,
): { readonly bloom: Uint8Array | null; readonly bloomCorrupt: boolean } {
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
  return valid
    ? { bloom: new Uint8Array(bloomBuf), bloomCorrupt: false }
    : { bloom: null, bloomCorrupt: true };
}

export function buildBloomFromPostings(db: DatabaseSync, targetBytes: number): Uint8Array {
  const rebuilt = new Uint8Array(targetBytes);
  const stmt = db.prepare("SELECT hash FROM postings");
  stmt.setReadBigInts(true);
  let prevHash: bigint | null = null;
  for (const row of stmt.iterate()) {
    const hash = row["hash"];
    if (typeof hash === "bigint" && hash !== prevHash) {
      prevHash = hash;
      bloomAddHash(rebuilt, hash);
    }
  }
  return rebuilt;
}

export function rebuildAndPersistBloomInTx(db: DatabaseSync, targetBytes: number): Uint8Array {
  const rebuilt = buildBloomFromPostings(db, targetBytes);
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

export function flushBloomMetaInTx(params: {
  readonly db: DatabaseSync;
  readonly stmtPutMeta: StatementSync;
  readonly postingCount: number;
  readonly bloom: Uint8Array | null;
  readonly bloomDirty: boolean;
  readonly bloomNeedsRebuild: boolean;
  readonly deferBloomResize: boolean;
}): {
  readonly bloom: Uint8Array | null;
  readonly bloomDirty: boolean;
  readonly bloomNeedsRebuild: boolean;
} {
  const { db, stmtPutMeta, postingCount, bloom, bloomDirty, bloomNeedsRebuild, deferBloomResize } =
    params;
  const clearBloom = (): {
    readonly bloom: null;
    readonly bloomDirty: false;
    readonly bloomNeedsRebuild: false;
  } => {
    if (bloom !== null || bloomNeedsRebuild) {
      db.prepare("DELETE FROM meta WHERE key IN ('bloom', 'bloom_sha256')").run();
    }
    return { bloom: null, bloomDirty: false, bloomNeedsRebuild: false };
  };
  const persistCurrent = (): {
    readonly bloom: Uint8Array | null;
    readonly bloomDirty: false;
    readonly bloomNeedsRebuild: boolean;
  } => {
    if (bloomDirty && bloom !== null) {
      stmtPutMeta.run("bloom", bloom);
      stmtPutMeta.run("bloom_sha256", computeBloomSha256(bloom));
    }
    return { bloom, bloomDirty: false, bloomNeedsRebuild };
  };
  const targetBytes = computeTargetBloomBytes(postingCount);
  if (targetBytes === 0) return clearBloom();
  if (bloomNeedsRebuild) {
    if (deferBloomResize) return clearBloom();
    return {
      bloom: rebuildAndPersistBloomInTx(db, targetBytes),
      bloomDirty: false,
      bloomNeedsRebuild: false,
    };
  }
  if (bloom === null || bloom.byteLength < targetBytes) {
    if (deferBloomResize) return persistCurrent();
    return {
      bloom: rebuildAndPersistBloomInTx(db, targetBytes),
      bloomDirty: false,
      bloomNeedsRebuild: false,
    };
  }
  return persistCurrent();
}
