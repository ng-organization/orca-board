import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { SQLITE_MIGRATIONS, runSqliteMigrations } from "../sqlite-migrations.ts";
import { createSqliteStore } from "../sqlite-store.ts";

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("preserves original error when SQLite auto-rolls back via RAISE(ROLLBACK, ...)", () => {
  const dir = makeTempDir("orca-sqlite-auto-rollback-");
  const dbFile = join(dir, "orca.sqlite");
  const backupsDir = join(dir, "backups");
  const migrations = [
    ...SQLITE_MIGRATIONS.slice(0, 1),
    {
      version: 2,
      name: "raise_rollback_trigger",
      up(db: DatabaseSync): void {
        db.exec(`
          CREATE TABLE rollback_probe (id INTEGER PRIMARY KEY) STRICT;
          CREATE TRIGGER fail_insert BEFORE INSERT ON rollback_probe
          BEGIN
            SELECT RAISE(ROLLBACK, 'trigger-rollback-boom');
          END;
          INSERT INTO rollback_probe (id) VALUES (1);
        `);
      },
    },
  ];
  createSqliteStore({ dbFile, backupsDir, migrations: migrations.slice(0, 1) }).close();

  const db = new DatabaseSync(dbFile);
  try {
    expect(() =>
      runSqliteMigrations({
        db,
        dbFile,
        backupsDir,
        migrations,
        now: () => new Date("2026-12-06T12:00:00.000Z"),
      }),
    ).toThrow(/trigger-rollback-boom/u);
    expect(db.isTransaction).toBe(false);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });
  } finally {
    db.close();
  }
});

it("skips backup pruning when upgrade-state.json backupPath is relative", () => {
  const dir = makeTempDir("orca-sqlite-relative-state-");
  const dbFile = join(dir, "orca.sqlite");
  const backupsDir = join(dir, "backups");
  const stateDir = join(dir, "state");
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  createSqliteStore({ dbFile, backupsDir, stateDir, migrations: SQLITE_MIGRATIONS.slice(0, 1) }).close();
  const existing = [1, 2, 3, 4].map(
    (day) => `migration-v1-2026-01-0${String(day)}T00-00-00-000Z.sqlite`,
  );
  for (const name of existing) {
    writeFileSync(join(backupsDir, name), "old", { mode: 0o600 });
  }
  writeFileSync(
    join(stateDir, "upgrade-state.json"),
    JSON.stringify({ backupPath: "relative/backup.sqlite" }),
    { mode: 0o600 },
  );

  createSqliteStore({
    dbFile,
    backupsDir,
    stateDir,
    migrations: SQLITE_MIGRATIONS,
    now: () => new Date("2026-01-06T00:00:00.000Z"),
  }).close();

  const names = readdirSync(backupsDir);
  for (const name of existing) expect(names).toContain(name);
  expect(names).toContain("migration-v1-2026-01-06T00-00-00-000Z.sqlite");
});

it("skips broken migration backup symlinks during rotation without throwing", () => {
  const dir = makeTempDir("orca-sqlite-broken-symlink-");
  const dbFile = join(dir, "orca.sqlite");
  const backupsDir = join(dir, "backups");
  const stateDir = join(dir, "state");
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  createSqliteStore({ dbFile, backupsDir, stateDir, migrations: SQLITE_MIGRATIONS.slice(0, 1) }).close();
  const keepNames = [2, 3, 4].map(
    (day) => `migration-v1-2026-01-0${String(day)}T00-00-00-000Z.sqlite`,
  );
  for (const name of keepNames) {
    writeFileSync(join(backupsDir, name), "old", { mode: 0o600 });
  }
  symlinkSync(
    join(dir, "missing-target.sqlite"),
    join(backupsDir, "migration-v1-2026-01-05T00-00-00-000Z.sqlite"),
  );

  createSqliteStore({
    dbFile,
    backupsDir,
    stateDir,
    migrations: SQLITE_MIGRATIONS,
    now: () => new Date("2026-01-06T00:00:00.000Z"),
  }).close();

  const names = readdirSync(backupsDir);
  expect(names).toContain("migration-v1-2026-01-06T00-00-00-000Z.sqlite");
  expect(names).toContain("migration-v1-2026-01-04T00-00-00-000Z.sqlite");
  expect(names).toContain("migration-v1-2026-01-03T00-00-00-000Z.sqlite");
});
