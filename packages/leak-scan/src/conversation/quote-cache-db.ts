import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_CACHE_BUSY_TIMEOUT_MS, OwnerQuoteCacheError, acquireWriteLockWithHolder,
  cleanupStaleHolderFiles, ensureCacheDirWritable, ensureDbFileCreatedPrivate,
  isCorruptSqliteError, removeDbFiles, tightenDbFilePermissions,
  toCacheIoError, withResetFileLock,
  type OwnerQuoteCacheErrorCode, type OwnerQuoteLockHolder, type OwnerQuoteLockOperation,
} from "./quote-cache-lock.ts";
import {
  CACHE_DB_FILENAME, buildBloomFromPostings, computeBloomSha256, inspectQuoteDbReadOnly,
  isBloomSizedAndValid, isQuickCheckOk, listTableNames, parseStoredFileRow,
  readCacheMetaState, rebuildAndPersistBloomInTx, toCacheSnapshot, toSafeNumber,
  validateAndRepairQuoteDbInTx,
  type CacheStateSnapshot, type ReadInspectResult, type StoredFileRow,
} from "./quote-cache-schema.ts";
import { computeTargetBloomBytes, type ShingleHashSeed } from "./shingle-hash.ts";

export {
  CACHE_DB_FILENAME, OwnerQuoteCacheError, acquireWriteLockWithHolder, computeBloomSha256,
  ensureCacheDirWritable, isQuickCheckOk, listTableNames, parseStoredFileRow,
  readCacheMetaState, rebuildAndPersistBloomInTx, tightenDbFilePermissions, toCacheIoError,
  toSafeNumber,
  type CacheStateSnapshot, type OwnerQuoteCacheErrorCode, type OwnerQuoteLockHolder,
  type OwnerQuoteLockOperation, type ReadInspectResult, type StoredFileRow,
};

export interface OpenQuoteCacheOptions {
  readonly busyTimeoutMs?: number;
}

export interface OpenedQuoteCacheDb extends CacheStateSnapshot {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly seed: ShingleHashSeed;
}

function configureConnection(db: DatabaseSync, dbPath: string, busyTimeoutMs: number): void {
  const timeout = Math.max(0, Math.trunc(busyTimeoutMs));
  db.exec(`PRAGMA busy_timeout = ${String(timeout)};`);
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA temp_store = MEMORY;");
  db.exec("PRAGMA cache_size = -32768;");
  db.exec("PRAGMA wal_autocheckpoint = 4000;");
  const rawMode = db.prepare("PRAGMA journal_mode").get()?.["journal_mode"];
  const mode = typeof rawMode === "string" ? rawMode.toLowerCase() : "";
  if (mode !== "wal") {
    const release = acquireWriteLockWithHolder(dbPath, "init", () => {
      db.exec("PRAGMA journal_mode = WAL;");
    });
    release();
  }
  tightenDbFilePermissions(dbPath);
}

function rollbackQuietly(db: DatabaseSync | undefined): void {
  if (db === undefined) return;
  try {
    db.exec("ROLLBACK;");
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
  }
}

function closeDbQuietly(db: DatabaseSync | undefined): void {
  if (db === undefined) return;
  try {
    db.close();
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
  }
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
    if (isBloomSizedAndValid(snap)) return { kind: "already_valid", state: toCacheSnapshot(snap, snap.bloom) };
    const targetBytes = computeTargetBloomBytes(snap.postingCount);
    const rebuilt = targetBytes > 0 ? buildBloomFromPostings(db, targetBytes) : null;
    const sha = rebuilt !== null ? computeBloomSha256(rebuilt) : null;
    db.exec("COMMIT;");
    inReadTx = false;
    return { kind: "prepared", candidate: { writeGen: snap.writeGen, postingCount: snap.postingCount, rebuilt, sha } };
  } finally {
    if (inReadTx) rollbackQuietly(db);
  }
}

function tryCommitSyncedBloom(
  db: DatabaseSync,
  dbPath: string,
  operation: "repair" | "update",
  candidate: PreparedBloomCandidate,
): { readonly kind: "done"; readonly state: CacheStateSnapshot | null } | { readonly kind: "retry" } {
  const release = acquireWriteLockWithHolder(dbPath, operation, () => {
    db.exec("BEGIN IMMEDIATE;");
  });
  let inTx = true;
  try {
    const live = readCacheMetaState(db);
    if (live === null) return { kind: "done", state: null };
    if (isBloomSizedAndValid(live)) return { kind: "done", state: toCacheSnapshot(live, live.bloom) };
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
    return { kind: "done", state: { ...toCacheSnapshot(live, candidate.rebuilt), writeGen: nextGen } };
  } finally {
    if (inTx) rollbackQuietly(db);
    release();
  }
}

export function syncQuoteBloomOffLock(
  db: DatabaseSync,
  dbPath: string,
  operation: "repair" | "update" = "repair",
): CacheStateSnapshot | null {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = buildBloomCandidateOffLock(db);
    if (res.kind === "corrupt") return null;
    if (res.kind === "already_valid") return res.state;
    const committed = tryCommitSyncedBloom(db, dbPath, operation, res.candidate);
    if (committed.kind === "done") return committed.state;
  }
  return null;
}

type OpenAttempt<T> = { readonly kind: "ok"; readonly db: DatabaseSync; readonly state: T } | { readonly kind: "corrupt" };

function runWriteValidationOnOpenDb<T>(
  db: DatabaseSync,
  dbPath: string,
  operation: "init" | "repair",
  validateInTx: (db: DatabaseSync) => T | null,
): OpenAttempt<T> {
  const release = acquireWriteLockWithHolder(dbPath, operation, () => {
    db.exec("BEGIN IMMEDIATE;");
  });
  let inTx = true;
  try {
    const state = validateInTx(db);
    if (state === null) return { kind: "corrupt" };
    db.exec("COMMIT;");
    inTx = false;
    tightenDbFilePermissions(dbPath);
    return { kind: "ok", db, state };
  } finally {
    if (inTx) rollbackQuietly(db);
    release();
  }
}

function inspectReadSnapshot<T>(
  db: DatabaseSync,
  inspectReadOnly: (db: DatabaseSync) => ReadInspectResult<T>,
): ReadInspectResult<T> {
  db.exec("BEGIN DEFERRED;");
  let inReadTx = true;
  try {
    const res = inspectReadOnly(db);
    db.exec("COMMIT;");
    inReadTx = false;
    return res;
  } finally {
    if (inReadTx) rollbackQuietly(db);
  }
}

interface SqliteOpenSpec<T> {
  readonly dbPath: string;
  readonly busyTimeoutMs: number;
  readonly lockFileName?: string;
  readonly inspectReadOnly?: (db: DatabaseSync) => ReadInspectResult<T>;
  readonly repairOffLock?: (db: DatabaseSync, dbPath: string) => T | null;
  readonly validateInTx: (db: DatabaseSync) => T | null;
}

function validateOpenedDb<T>(db: DatabaseSync, params: SqliteOpenSpec<T>): OpenAttempt<T> {
  if (params.inspectReadOnly === undefined) {
    return runWriteValidationOnOpenDb(db, params.dbPath, "init", params.validateInTx);
  }
  const readRes = inspectReadSnapshot(db, params.inspectReadOnly);
  if (readRes.kind === "ok") return { kind: "ok", db, state: readRes.state };
  if (readRes.kind === "corrupt") return { kind: "corrupt" };
  if (readRes.operation === "repair" && params.repairOffLock !== undefined) {
    const repaired = params.repairOffLock(db, params.dbPath);
    if (repaired !== null) return { kind: "ok", db, state: repaired };
  }
  return runWriteValidationOnOpenDb(db, params.dbPath, readRes.operation, params.validateInTx);
}

function attemptOpenSqliteDb<T>(params: SqliteOpenSpec<T>): OpenAttempt<T> {
  let db: DatabaseSync | undefined;
  try {
    ensureDbFileCreatedPrivate(params.dbPath);
    cleanupStaleHolderFiles(params.dbPath);
    db = new DatabaseSync(params.dbPath);
    configureConnection(db, params.dbPath, params.busyTimeoutMs);
    const outcome = validateOpenedDb(db, params);
    if (outcome.kind === "corrupt") closeDbQuietly(db);
    return outcome;
  } catch (err: unknown) {
    closeDbQuietly(db);
    if (isCorruptSqliteError(err)) return { kind: "corrupt" };
    throw toCacheIoError(err, params.dbPath, params.lockFileName);
  }
}

export function openOrResetSqliteDb<T>(params: {
  readonly dbPath: string;
  readonly lockFileName?: string;
  readonly busyTimeoutMs?: number;
  readonly inspectReadOnly?: (db: DatabaseSync) => ReadInspectResult<T>;
  readonly repairOffLock?: (db: DatabaseSync, dbPath: string) => T | null;
  readonly validateInTx: (db: DatabaseSync) => T | null;
}): { readonly db: DatabaseSync; readonly dbPath: string; readonly state: T } {
  const busyTimeoutMs = params.busyTimeoutMs ?? DEFAULT_CACHE_BUSY_TIMEOUT_MS;
  const spec: SqliteOpenSpec<T> = { ...params, busyTimeoutMs };
  const first = attemptOpenSqliteDb(spec);
  if (first.kind === "ok") return { db: first.db, dbPath: params.dbPath, state: first.state };

  return withResetFileLock(
    params.dbPath,
    busyTimeoutMs,
    () => {
      const recheck = attemptOpenSqliteDb(spec);
      if (recheck.kind === "ok") return { db: recheck.db, dbPath: params.dbPath, state: recheck.state };
      removeDbFiles(params.dbPath);
      const fresh = attemptOpenSqliteDb(spec);
      if (fresh.kind === "ok") return { db: fresh.db, dbPath: params.dbPath, state: fresh.state };
      throw new OwnerQuoteCacheError("cache_io_error");
    },
    params.lockFileName,
  );
}

export function openOrResetQuoteCacheDb(dbPath: string, options?: OpenQuoteCacheOptions): OpenedQuoteCacheDb {
  const opened = openOrResetSqliteDb({
    dbPath,
    ...(options?.busyTimeoutMs !== undefined ? { busyTimeoutMs: options.busyTimeoutMs } : {}),
    inspectReadOnly: inspectQuoteDbReadOnly,
    repairOffLock: (db, targetPath) => syncQuoteBloomOffLock(db, targetPath, "repair"),
    validateInTx: validateAndRepairQuoteDbInTx,
  });
  return { db: opened.db, dbPath: opened.dbPath, ...opened.state };
}
