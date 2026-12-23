import { DatabaseSync } from "node:sqlite";
import { buildBloomFromPostings, computeBloomSha256, computeTargetBloomBytes } from "./sqlite-bloom.ts";
import {
  DEFAULT_CACHE_BUSY_TIMEOUT_MS, OwnerQuoteCacheError, acquireWriteLockWithHolder,
  cleanupStaleHolderFiles, ensureDbFileCreatedPrivate, extractSafeCacheErrorCode,
  isCorruptSqliteError, removeDbFiles, runSelfLockingWrite, tightenDbFilePermissions, toCacheIoError, withResetFileLock,
} from "./sqlite-cache-error.ts";

const DEFAULT_JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
const AUTO_VACUUM_INCREMENTAL = 2;
const DEFAULT_INCREMENTAL_VACUUM_PAGES = 4096;

export type ReadInspectResult<T> =
  | { readonly kind: "ok"; readonly state: T }
  | { readonly kind: "needs_write"; readonly operation: "init" | "repair" }
  | { readonly kind: "corrupt" };

export interface OpenQuoteCacheOptions {
  readonly busyTimeoutMs?: number;
}

function readJournalMode(db: DatabaseSync): string {
  const rawMode = db.prepare("PRAGMA journal_mode").get()?.["journal_mode"];
  return typeof rawMode === "string" ? rawMode.toLowerCase() : "";
}

function readIntPragma(db: DatabaseSync, pragma: string): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get();
  const value = row === undefined ? undefined : Object.values(row)[0];
  return typeof value === "number" || typeof value === "bigint" ? Number(value) : -1;
}

function vacuumUnderWriteLock(db: DatabaseSync, dbPath: string, pages: number): void {
  const release = acquireWriteLockWithHolder(dbPath, "update", () => {
    db.exec("BEGIN IMMEDIATE;");
  });
  try {
    db.exec(`PRAGMA incremental_vacuum(${String(pages)});`);
    db.exec("COMMIT;");
  } catch (err: unknown) {
    rollbackQuietly(db);
    throw err;
  } finally {
    release();
  }
}

export function runIncrementalVacuumIfNeeded(
  db: DatabaseSync,
  dbPath: string,
  maxPages = DEFAULT_INCREMENTAL_VACUUM_PAGES,
): void {
  const pages = Math.trunc(maxPages);
  if (pages <= 0) return;
  try {
    if (readIntPragma(db, "auto_vacuum") !== AUTO_VACUUM_INCREMENTAL) return;
    if (readIntPragma(db, "freelist_count") <= 0) return;
    vacuumUnderWriteLock(db, dbPath, pages);
  } catch (err: unknown) {
    const safeCode = err instanceof OwnerQuoteCacheError ? err.fsCode : extractSafeCacheErrorCode(err);
    if (safeCode === "SQLITE_BUSY" || safeCode === "SQLITE_LOCKED") return;
    throw err;
  }
}

function configureWalConnection(db: DatabaseSync, dbPath: string, busyTimeoutMs: number): void {
  const timeout = Math.max(0, Math.trunc(busyTimeoutMs));
  db.exec(`PRAGMA busy_timeout = ${String(timeout)};`);
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA temp_store = MEMORY;");
  db.exec("PRAGMA cache_size = -32768;");
  db.exec("PRAGMA wal_autocheckpoint = 4000;");
  db.exec(`PRAGMA journal_size_limit = ${String(DEFAULT_JOURNAL_SIZE_LIMIT_BYTES)};`);
  if (readJournalMode(db) !== "wal") {
    const switchedMode = runSelfLockingWrite(dbPath, "init", () => {
      if (readIntPragma(db, "page_count") === 0) db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      const updated = db.prepare("PRAGMA journal_mode = WAL").get()?.["journal_mode"];
      return typeof updated === "string" ? updated.toLowerCase() : "";
    });
    if (switchedMode !== "wal") throw new OwnerQuoteCacheError("cache_io_error");
  }
  tightenDbFilePermissions(dbPath);
}

export function rollbackQuietly(db: DatabaseSync | undefined): void {
  if (db === undefined) return;
  try {
    db.exec("ROLLBACK;");
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
  }
}

export function closeDbQuietly(db: DatabaseSync | undefined): void {
  if (db === undefined) return;
  try {
    db.close();
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
  }
}

type OpenAttempt<T> =
  | { readonly kind: "ok"; readonly db: DatabaseSync; readonly state: T }
  | { readonly kind: "corrupt" };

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
    release();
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
    configureWalConnection(db, params.dbPath, params.busyTimeoutMs);
    const outcome = validateOpenedDb(db, params);
    if (outcome.kind === "corrupt") closeDbQuietly(db);
    return outcome;
  } catch (err: unknown) {
    closeDbQuietly(db);
    if (isCorruptSqliteError(err)) return { kind: "corrupt" };
    throw toCacheIoError(err, params.dbPath, params.lockFileName);
  }
}

export interface BloomMetaLike {
  readonly writeGen: number;
  readonly postingCount: number;
  readonly bloom: Uint8Array | null;
}

interface PreparedBloomCandidate {
  readonly writeGen: number;
  readonly postingCount: number;
  readonly rebuilt: Uint8Array | null;
  readonly sha: Buffer | null;
}

export interface SyncBloomOffLockOptions<TMeta extends BloomMetaLike, TSnapshot> {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly operation: "repair" | "update";
  readonly readMeta: (db: DatabaseSync) => TMeta | null;
  readonly isValid: (meta: TMeta) => boolean;
  readonly toSnapshot: (meta: TMeta, bloom: Uint8Array | null) => TSnapshot & { readonly writeGen: number };
  readonly onSnapshotBuilt?: ((attempt: number) => void) | undefined;
}

function buildBloomCandidateOffLock<TMeta extends BloomMetaLike, TSnapshot>(
  opts: SyncBloomOffLockOptions<TMeta, TSnapshot>,
):
  | { readonly kind: "already_valid"; readonly state: TSnapshot & { readonly writeGen: number } }
  | { readonly kind: "corrupt" }
  | { readonly kind: "prepared"; readonly candidate: PreparedBloomCandidate } {
  opts.db.exec("BEGIN DEFERRED;");
  let inReadTx = true;
  try {
    const snap = opts.readMeta(opts.db);
    if (snap === null) return { kind: "corrupt" };
    if (opts.isValid(snap)) return { kind: "already_valid", state: opts.toSnapshot(snap, snap.bloom) };
    const targetBytes = computeTargetBloomBytes(snap.postingCount);
    const rebuilt = targetBytes > 0 ? buildBloomFromPostings(opts.db, targetBytes) : null;
    const sha = rebuilt !== null ? computeBloomSha256(rebuilt) : null;
    opts.db.exec("COMMIT;");
    inReadTx = false;
    return {
      kind: "prepared",
      candidate: { writeGen: snap.writeGen, postingCount: snap.postingCount, rebuilt, sha },
    };
  } finally {
    if (inReadTx) rollbackQuietly(opts.db);
  }
}

function tryCommitBloomCandidate<TMeta extends BloomMetaLike, TSnapshot>(
  opts: SyncBloomOffLockOptions<TMeta, TSnapshot>,
  candidate: PreparedBloomCandidate,
):
  | { readonly kind: "done"; readonly state: (TSnapshot & { readonly writeGen: number }) | null }
  | { readonly kind: "retry" } {
  const release = acquireWriteLockWithHolder(opts.dbPath, opts.operation, () => {
    opts.db.exec("BEGIN IMMEDIATE;");
  });
  let inTx = true;
  try {
    const live = opts.readMeta(opts.db);
    if (live === null) return { kind: "done", state: null };
    if (opts.isValid(live)) return { kind: "done", state: opts.toSnapshot(live, live.bloom) };
    if (live.writeGen !== candidate.writeGen || live.postingCount !== candidate.postingCount) {
      return { kind: "retry" };
    }
    const putMeta = opts.db.prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    const nextGen = live.writeGen + 1;
    putMeta.run("write_gen", Buffer.from(String(nextGen), "utf8"));
    if (candidate.rebuilt !== null && candidate.sha !== null) {
      putMeta.run("bloom", candidate.rebuilt);
      putMeta.run("bloom_sha256", candidate.sha);
    } else {
      opts.db.prepare("DELETE FROM meta WHERE key IN ('bloom', 'bloom_sha256')").run();
    }
    opts.db.exec("COMMIT;");
    inTx = false;
    release();
    tightenDbFilePermissions(opts.dbPath);
    return { kind: "done", state: { ...opts.toSnapshot(live, candidate.rebuilt), writeGen: nextGen } };
  } finally {
    if (inTx) rollbackQuietly(opts.db);
    release();
  }
}

/**
 * Builds or resizes a SQLite Bloom filter off-lock using a WAL read snapshot,
 * then commits it under a sub-millisecond `write_gen` CAS check.
 */
export function syncBloomOffLock<TMeta extends BloomMetaLike, TSnapshot>(
  opts: SyncBloomOffLockOptions<TMeta, TSnapshot>,
): (TSnapshot & { readonly writeGen: number }) | null {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = buildBloomCandidateOffLock(opts);
    if (res.kind === "corrupt") return null;
    if (res.kind === "already_valid") return res.state;
    opts.onSnapshotBuilt?.(attempt);
    const committed = tryCommitBloomCandidate(opts, res.candidate);
    if (committed.kind === "done") return committed.state;
  }
  return null;
}

/**
 * Opens and validates a SQLite cache database, resetting and recreating it
 * under an exclusive reset file lock ONLY when SQLite reports genuine file or
 * schema corruption (`isCorruptSqliteError` or failed schema/meta validation).
 *
 * Safety contract: transient lock contention (`SQLITE_BUSY` / `SQLITE_LOCKED`)
 * or filesystem permission errors MUST NEVER be treated as database corruption
 * and MUST NEVER delete the live database; they propagate fail-closed via
 * `toCacheIoError` with active lock-holder attribution.
 */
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
  if (first.kind === "ok") {
    return { db: first.db, dbPath: params.dbPath, state: first.state };
  }
  return withResetFileLock(
    params.dbPath,
    busyTimeoutMs,
    () => {
      const recheck = attemptOpenSqliteDb(spec);
      if (recheck.kind === "ok") {
        return { db: recheck.db, dbPath: params.dbPath, state: recheck.state };
      }
      removeDbFiles(params.dbPath);
      const fresh = attemptOpenSqliteDb(spec);
      if (fresh.kind === "ok") {
        return { db: fresh.db, dbPath: params.dbPath, state: fresh.state };
      }
      throw new OwnerQuoteCacheError("cache_io_error");
    },
    params.lockFileName,
  );
}
