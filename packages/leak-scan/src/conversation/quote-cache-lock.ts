import type { DatabaseSync } from "node:sqlite";
import {
  buildBloomFromPostings,
  computeBloomSha256,
  computeTargetBloomBytes,
} from "../shared/sqlite-bloom.ts";
import {
  DEFAULT_CACHE_BUSY_TIMEOUT_MS,
  OwnerQuoteCacheError,
  acquireWriteLockWithHolder,
  ensureCacheDirWritable,
  tightenDbFilePermissions,
  toCacheIoError,
  yieldToPendingWriteWaiters,
  type OwnerQuoteCacheErrorCode,
  type OwnerQuoteLockHolder,
  type OwnerQuoteLockOperation,
} from "../shared/sqlite-cache-error.ts";
import { rollbackQuietly } from "../shared/sqlite-wal-open.ts";
import { getErrorCode } from "../shared/types.ts";
import {
  isBloomSizedAndValid,
  readCacheMetaState,
  toCacheSnapshot,
  type CacheStateSnapshot,
} from "./quote-cache-schema.ts";

export {
  DEFAULT_CACHE_BUSY_TIMEOUT_MS,
  OwnerQuoteCacheError,
  acquireWriteLockWithHolder,
  ensureCacheDirWritable,
  tightenDbFilePermissions,
  toCacheIoError,
  yieldToPendingWriteWaiters,
  type OwnerQuoteCacheErrorCode,
  type OwnerQuoteLockHolder,
  type OwnerQuoteLockOperation,
};

export function isMissingTranscriptPathError(err: unknown): boolean {
  const code = getErrorCode(err);
  return code === "ENOENT" || code === "ENOTDIR";
}

export function toTranscriptUnreadableError(err: unknown): OwnerQuoteCacheError {
  if (err instanceof OwnerQuoteCacheError) {
    return err;
  }
  return new OwnerQuoteCacheError("transcript_unreadable", getErrorCode(err) ?? null);
}

interface PreparedBloomCandidate {
  readonly writeGen: number;
  readonly postingCount: number;
  readonly rebuilt: Uint8Array | null;
  readonly sha: Buffer | null;
}

type OffLockBloomOutcome =
  | { readonly kind: "already_valid"; readonly state: CacheStateSnapshot }
  | { readonly kind: "corrupt" }
  | { readonly kind: "prepared"; readonly candidate: PreparedBloomCandidate };

function buildBloomCandidateOffLock(db: DatabaseSync): OffLockBloomOutcome {
  db.exec("BEGIN DEFERRED;");
  let inReadTx = true;
  try {
    const snap = readCacheMetaState(db);
    if (snap === null) return { kind: "corrupt" };
    if (isBloomSizedAndValid(snap)) {
      return { kind: "already_valid", state: toCacheSnapshot(snap, snap.bloom) };
    }
    const targetBytes = computeTargetBloomBytes(snap.postingCount);
    const rebuilt = targetBytes > 0 ? buildBloomFromPostings(db, targetBytes) : null;
    const sha = rebuilt !== null ? computeBloomSha256(rebuilt) : null;
    db.exec("COMMIT;");
    inReadTx = false;
    return {
      kind: "prepared",
      candidate: { writeGen: snap.writeGen, postingCount: snap.postingCount, rebuilt, sha },
    };
  } finally {
    if (inReadTx) rollbackQuietly(db);
  }
}

function tryCommitSyncedBloom(
  db: DatabaseSync,
  dbPath: string,
  operation: "repair" | "update",
  candidate: PreparedBloomCandidate,
):
  | { readonly kind: "done"; readonly state: CacheStateSnapshot | null }
  | { readonly kind: "retry" } {
  const release = acquireWriteLockWithHolder(dbPath, operation, () => {
    db.exec("BEGIN IMMEDIATE;");
  });
  let inTx = true;
  try {
    const live = readCacheMetaState(db);
    if (live === null) return { kind: "done", state: null };
    if (isBloomSizedAndValid(live)) {
      return { kind: "done", state: toCacheSnapshot(live, live.bloom) };
    }
    if (live.writeGen !== candidate.writeGen || live.postingCount !== candidate.postingCount) {
      return { kind: "retry" };
    }
    const putMeta = db.prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    const nextGen = live.writeGen + 1;
    putMeta.run("write_gen", Buffer.from(String(nextGen), "utf8"));
    if (candidate.rebuilt !== null && candidate.sha !== null) {
      putMeta.run("bloom", candidate.rebuilt);
      putMeta.run("bloom_sha256", candidate.sha);
    } else {
      db.prepare("DELETE FROM meta WHERE key IN ('bloom', 'bloom_sha256')").run();
    }
    db.exec("COMMIT;");
    inTx = false;
    tightenDbFilePermissions(dbPath);
    return {
      kind: "done",
      state: { ...toCacheSnapshot(live, candidate.rebuilt), writeGen: nextGen },
    };
  } finally {
    if (inTx) rollbackQuietly(db);
    release();
  }
}

/**
 * Builds or resizes the owner-quote Bloom filter off-lock using a WAL read
 * snapshot, then commits it under a sub-millisecond `write_gen` CAS check.
 */
export function syncQuoteBloomOffLock(
  db: DatabaseSync,
  dbPath: string,
  operation: "repair" | "update" = "repair",
  onSnapshotBuilt?: (attempt: number) => void,
): CacheStateSnapshot | null {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = buildBloomCandidateOffLock(db);
    if (res.kind === "corrupt") return null;
    if (res.kind === "already_valid") return res.state;
    onSnapshotBuilt?.(attempt);
    const committed = tryCommitSyncedBloom(db, dbPath, operation, res.candidate);
    if (committed.kind === "done") return committed.state;
  }
  return null;
}
