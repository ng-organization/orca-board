import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { ShingleHashSeed } from "../shared/shingle-hash.ts";
import {
  bloomAddHash,
  computeBloomSha256,
  computeTargetBloomBytes,
  rebuildAndPersistBloomInTx,
  toSafeNumber,
} from "../shared/sqlite-bloom.ts";
import {
  OwnerQuoteCacheError,
  acquireWriteLockWithHolder,
  tightenDbFilePermissions,
  toCacheIoError,
} from "../shared/sqlite-cache-error.ts";
import { rollbackQuietly } from "../shared/sqlite-wal-open.ts";
import {
  PUBLIC_MAIN_DB_FILENAME,
  PUBLIC_MAIN_PASS_BOTH,
  PUBLIC_MAIN_PASS_PROSE,
  PUBLIC_MAIN_PASS_RAW,
  PUBLIC_MAIN_RESET_LOCK,
  findTreeIdByDigest,
  inspectPublicMainDbReadOnly,
  keyedObjectDigest,
  loadExistingBlobMap,
  loadTreeBlobIds,
  readPublicMainMetaState,
  validateAndRepairPublicMainDbInTx,
  type PublicMainMetaState,
  type StoredBlobEntry,
} from "./public-main-schema.ts";

export {
  PUBLIC_MAIN_DB_FILENAME,
  PUBLIC_MAIN_PASS_BOTH,
  PUBLIC_MAIN_PASS_PROSE,
  PUBLIC_MAIN_PASS_RAW,
  PUBLIC_MAIN_RESET_LOCK,
  findTreeIdByDigest,
  inspectPublicMainDbReadOnly,
  keyedObjectDigest,
  loadExistingBlobMap,
  loadTreeBlobIds,
  readPublicMainMetaState,
  validateAndRepairPublicMainDbInTx,
  type PublicMainMetaState,
};

export interface PreparedBlobHashStream {
  readonly pass: number;
  readonly hashes: readonly bigint[];
}

export interface PreparedBlobIndex {
  readonly blobSha: string;
  readonly indexed: 0 | 1;
  readonly streams: readonly PreparedBlobHashStream[];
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
      blobId,
      stream,
      stmtInsertPosting: params.stmtInsertPosting,
      bloom: params.bloom,
      postingCountRef: params.postingCountRef,
      bloomDirtyRef: params.bloomDirtyRef,
    });
  }
  params.existingBlobs.set(digestHex, { blobId, indexed: params.item.indexed });
}

function insertPreparedBlobsBatchInTx(params: {
  readonly db: DatabaseSync;
  readonly meta: PublicMainMetaState;
  readonly prepared: readonly PreparedBlobIndex[];
  readonly existingBlobs: Map<string, StoredBlobEntry>;
}): { readonly postingCount: number; readonly bloomDirty: boolean } {
  const stmtInsertBlob = params.db.prepare(
    "INSERT INTO blobs (blob_digest, indexed) VALUES (?, ?) RETURNING blob_id",
  );
  const stmtInsertPosting = params.db.prepare(
    "INSERT OR IGNORE INTO postings (hash, pass, blob_id, pos) VALUES (?, ?, ?, ?)",
  );
  const postingCountRef = { value: params.meta.postingCount };
  const bloomDirtyRef = { value: false };
  for (const item of params.prepared) {
    insertPreparedBlobInTx({
      item,
      hashKey: params.meta.hashKey,
      existingBlobs: params.existingBlobs,
      stmtInsertBlob,
      stmtInsertPosting,
      bloom: params.meta.bloom,
      postingCountRef,
      bloomDirtyRef,
    });
  }
  return { postingCount: postingCountRef.value, bloomDirty: bloomDirtyRef.value };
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
    if (params.bloom !== null) {
      params.db.prepare("DELETE FROM meta WHERE key IN ('bloom', 'bloom_sha256')").run();
    }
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
  const stmtInsertTreeBlob = params.db.prepare(
    "INSERT OR IGNORE INTO tree_blobs (tree_id, blob_id) VALUES (?, ?)",
  );
  for (const blobSha of params.allBlobShas) {
    const blobKey = keyedObjectDigest(params.hashKey, "blob:", blobSha).toString("hex");
    const stored = params.existingBlobs.get(blobKey);
    if (stored !== undefined && stored.indexed === 1) {
      stmtInsertTreeBlob.run(treeId, stored.blobId);
    }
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

function writePublicMainTreeInOpenTx(params: PersistPublicMainTreeParams): {
  readonly committed: boolean;
  readonly result: PersistPublicMainTreeResult;
} {
  const meta = readPublicMainMetaState(params.db);
  if (meta === null) throw new OwnerQuoteCacheError("cache_io_error");
  const treeDigest = keyedObjectDigest(meta.hashKey, "tree:", params.treeSha);
  const existingTreeId = findTreeIdByDigest(params.db, treeDigest);
  if (existingTreeId !== null) {
    return { committed: false, result: { kind: "ok", treeId: existingTreeId, meta } };
  }
  const sameHashKey = meta.hashKey.equals(params.initialHashKey);
  if (!sameHashKey && !params.coveredAllBlobs) {
    return { committed: false, result: { kind: "hash_key_changed", meta } };
  }
  const prepared = sameHashKey ? params.initialPrepared : params.prepareForSeed(meta.seed);
  const existingBlobs = loadExistingBlobMap(params.db);
  const inserted = insertPreparedBlobsBatchInTx({
    db: params.db,
    meta,
    prepared,
    existingBlobs,
  });
  const treeId = insertTreeBlobLinksInTx({
    db: params.db,
    treeDigest,
    allBlobShas: params.allBlobShas,
    hashKey: meta.hashKey,
    existingBlobs,
  });
  const nextBloom = syncBloomMetaInTx({
    db: params.db,
    postingCount: inserted.postingCount,
    bloom: meta.bloom,
    bloomDirty: inserted.bloomDirty,
  });
  params.db.exec("COMMIT;");
  return {
    committed: true,
    result: {
      kind: "ok",
      treeId,
      meta: { ...meta, postingCount: inserted.postingCount, bloom: nextBloom },
    },
  };
}

export function persistPublicMainTreeInTx(
  params: PersistPublicMainTreeParams,
): PersistPublicMainTreeResult {
  const releaseHolder = acquireWriteLockWithHolder(params.dbPath, "update", () => {
    params.db.exec("BEGIN IMMEDIATE;");
  });
  let committed = false;
  try {
    const out = writePublicMainTreeInOpenTx(params);
    committed = out.committed;
    if (committed) {
      releaseHolder();
      tightenDbFilePermissions(params.dbPath);
    }
    return out.result;
  } catch (err: unknown) {
    throw toCacheIoError(err, params.dbPath, PUBLIC_MAIN_RESET_LOCK);
  } finally {
    if (!committed) rollbackQuietly(params.db);
    releaseHolder();
  }
}
