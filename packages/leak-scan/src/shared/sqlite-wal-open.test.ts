import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { openOrResetSqliteDb, runIncrementalVacuumIfNeeded } from "./sqlite-wal-open.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function readPragmaInt(db: DatabaseSync, pragma: string): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get();
  const value = row === undefined ? undefined : Object.values(row)[0];
  return typeof value === "number" || typeof value === "bigint" ? Number(value) : -1;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createPopulatedBlobDb(dbPath: string, rows: number, autoVacuumNone: boolean): DatabaseSync {
  const db = autoVacuumNone
    ? new DatabaseSync(dbPath)
    : openOrResetSqliteDb({
        dbPath,
        validateInTx: (conn) => {
          conn.exec("CREATE TABLE IF NOT EXISTS blobs (id INTEGER PRIMARY KEY, data BLOB NOT NULL);");
          return true;
        },
      }).db;
  if (autoVacuumNone) {
    db.exec("PRAGMA auto_vacuum = NONE;");
    db.exec("CREATE TABLE blobs (id INTEGER PRIMARY KEY, data BLOB NOT NULL);");
  }
  const ins = db.prepare("INSERT INTO blobs (data) VALUES (?)");
  const chunk = Buffer.alloc(4096, 0x61);
  db.exec("BEGIN IMMEDIATE;");
  for (let i = 0; i < rows; i += 1) ins.run(chunk);
  db.exec("COMMIT;");
  db.exec("DELETE FROM blobs;");
  return db;
}

it("configures auto_vacuum=INCREMENTAL on a brand-new empty DB and keeps pre-initialized WAL header DB usable", () => {
  const dir = makeTempDir("wal-open-empty-");
  const fresh = openOrResetSqliteDb({
    dbPath: join(dir, "fresh.sqlite"),
    validateInTx: (db) => {
      db.exec("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, body BLOB);");
      return true;
    },
  });
  try {
    expect(readPragmaInt(fresh.db, "journal_size_limit")).toBeGreaterThan(0);
    expect(readPragmaInt(fresh.db, "auto_vacuum")).toBe(2);
  } finally {
    fresh.db.close();
  }

  const preWalPath = join(dir, "pre-wal.sqlite");
  const pre = new DatabaseSync(preWalPath);
  try {
    pre.exec("PRAGMA journal_mode = WAL;");
  } finally {
    pre.close();
  }
  const opened = openOrResetSqliteDb({
    dbPath: preWalPath,
    validateInTx: (db) => {
      db.exec("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, body BLOB);");
      return true;
    },
  });
  try {
    expect(readPragmaInt(opened.db, "journal_size_limit")).toBeGreaterThan(0);
    expect(readPragmaInt(opened.db, "auto_vacuum")).toBe(0);
  } finally {
    opened.db.close();
  }
});

it("reclaims at most maxPages per incremental vacuum run", () => {
  const dir = makeTempDir("wal-open-budget-");
  const dbPath = join(dir, "inc.sqlite");
  const db = createPopulatedBlobDb(dbPath, 40, false);
  try {
    const freelistBefore = readPragmaInt(db, "freelist_count");
    expect(freelistBefore).toBeGreaterThan(20);
    runIncrementalVacuumIfNeeded(db, dbPath, 5);
    const freelistAfterStep = readPragmaInt(db, "freelist_count");
    expect(freelistAfterStep).toBeLessThan(freelistBefore);
    expect(freelistAfterStep).toBeGreaterThan(0);
    expect(freelistBefore - freelistAfterStep).toBeLessThanOrEqual(5);
    runIncrementalVacuumIfNeeded(db, dbPath, 100);
    expect(readPragmaInt(db, "freelist_count")).toBe(0);
  } finally {
    db.close();
  }
});

it("leaves legacy auto_vacuum=NONE databases untouched on incremental vacuum", () => {
  const dir = makeTempDir("wal-open-legacy-");
  const dbPath = join(dir, "legacy.sqlite");
  const legacy = createPopulatedBlobDb(dbPath, 10, true);
  try {
    const freelistBefore = readPragmaInt(legacy, "freelist_count");
    expect(freelistBefore).toBeGreaterThan(0);
    runIncrementalVacuumIfNeeded(legacy, dbPath, 100);
    expect(readPragmaInt(legacy, "freelist_count")).toBe(freelistBefore);
    expect(readPragmaInt(legacy, "auto_vacuum")).toBe(0);
  } finally {
    legacy.close();
  }
});
