import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_CACHE_BUSY_TIMEOUT_MS,
  OwnerQuoteCacheError,
  acquireWriteLockWithHolder,
  cleanupStaleHolderFiles,
  ensureDbFileCreatedPrivate,
  isCorruptSqliteError,
  removeDbFiles,
  tightenDbFilePermissions,
  toCacheIoError,
  withResetFileLock,
} from "./sqlite-cache-error.ts";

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

function configureWalConnection(
  db: DatabaseSync,
  dbPath: string,
  busyTimeoutMs: number,
): void {
  const timeout = Math.max(0, Math.trunc(busyTimeoutMs));
  db.exec(`PRAGMA busy_timeout = ${String(timeout)};`);
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA temp_store = MEMORY;");
  db.exec("PRAGMA cache_size = -32768;");
  db.exec("PRAGMA wal_autocheckpoint = 4000;");
  if (readJournalMode(db) !== "wal") {
    let switchedMode = "";
    const release = acquireWriteLockWithHolder(dbPath, "init", () => {
      const updated = db.prepare("PRAGMA journal_mode = WAL").get()?.["journal_mode"];
      switchedMode = typeof updated === "string" ? updated.toLowerCase() : "";
    });
    release();
    if (switchedMode !== "wal") {
      throw new OwnerQuoteCacheError("cache_io_error");
    }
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

function closeDbQuietly(db: DatabaseSync | undefined): void {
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
