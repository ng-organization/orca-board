// #825 验收预写：AC1（单事务迁移整批回滚）、AC2（原子备份与分离轮转）、AC3（旧版拒开新库不改库）。
// 只经迁移入口测外面看得到的结果：runSqliteMigrations / openMigratedSqliteDb，传自定义迁移清单，
// 库文件和备份目录都在本测试自己建的临时目录里。
// 测试假定（小单没写死、这里定下来）：
// - 打开库的入参（CreateSqliteStoreOptions）多一个 stateDir，迁移备份轮转读 <stateDir>/upgrade-state.json；
// - upgrade-state.json 是 JSON 对象，字段 backupPath 写被引用备份的绝对路径。
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { SUPPORTED_SQLITE_SCHEMA_VERSION } from "@orca-board/host-runtime";
import { SQLITE_MIGRATIONS, runSqliteMigrations, type SqliteMigration } from "./sqlite-migrations.ts";
import { openMigratedSqliteDb } from "./sqlite-storage-core.ts";

it("keeps SUPPORTED_SQLITE_SCHEMA_VERSION aligned with SQLITE_MIGRATIONS", () => {
  const maxVersion = Math.max(...SQLITE_MIGRATIONS.map((m) => m.version));
  expect(SUPPORTED_SQLITE_SCHEMA_VERSION).toBe(maxVersion);
});

const UserVersionRowSchema = z.object({ user_version: z.number().int() });
const TableNameRowSchema = z.object({ name: z.string() });
const NoteRowSchema = z.object({ note: z.string() });
const IntegrityRowSchema = z.object({ integrity_check: z.string() });
const MIGRATION_BACKUP_NAME = /^migration-v(\d+)-.+\.sqlite$/u;
const INJECTED_FAILURE = "acceptance-825 injected migration failure";

interface DbLayout {
  readonly root: string;
  readonly dbFile: string;
  readonly backupsDir: string;
  readonly stateDir: string;
}

const roots: string[] = [];

function makeLayout(): DbLayout {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-825-sqlite-")));
  roots.push(root);
  return {
    root,
    dbFile: join(root, "data", "orca-board.sqlite"),
    backupsDir: join(root, "data", "backups"),
    stateDir: join(root, "state"),
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function readUserVersion(db: DatabaseSync): number {
  return UserVersionRowSchema.parse(db.prepare("PRAGMA user_version").get()).user_version;
}

function listTables(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => TableNameRowSchema.parse(row).name);
}

function tableMigration(version: number): SqliteMigration {
  return {
    version,
    name: `acceptance_825_v${String(version)}`,
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE t_v${String(version)} (id INTEGER PRIMARY KEY, note TEXT NOT NULL) STRICT;
        INSERT INTO t_v${String(version)} (note) VALUES ('row-${String(version)}');
      `);
    },
  };
}

function migrationsUpTo(lastVersion: number): SqliteMigration[] {
  return [...Array(lastVersion).keys()].map((index) => tableMigration(index + 1));
}

function dayClock(day: number): () => Date {
  return () => new Date(Date.UTC(2026, 0, day, 12, 0, 0));
}

/** Opens the file db through the real entry, migrating to `lastVersion`, then closes it. */
function openAndClose(layout: DbLayout, lastVersion: number, day: number, withStateDir: boolean): void {
  const options = {
    dbFile: layout.dbFile,
    backupsDir: layout.backupsDir,
    migrations: migrationsUpTo(lastVersion),
    now: dayClock(day),
    ...(withStateDir ? { stateDir: layout.stateDir } : {}),
  };
  const opened = openMigratedSqliteDb(options);
  opened.db.close();
}

function migrationBackups(backupsDir: string): { readonly name: string; readonly fromVersion: number }[] {
  return readdirSync(backupsDir).flatMap((name) => {
    const match = MIGRATION_BACKUP_NAME.exec(name);
    return match?.[1] === undefined ? [] : [{ name, fromVersion: Number(match[1]) }];
  });
}

function leftoverTmpFiles(backupsDir: string): string[] {
  return readdirSync(backupsDir).filter((name) => name.endsWith(".tmp"));
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("#825 AC1 单事务迁移：一批待执行迁移里任意一条失败，整批回滚", () => {
  it("#825 AC1 v1→v2→v3 两条待执行迁移、注入第 2 条失败：抛错后 user_version 仍是 1，第 1 条建的表和写入的数据都被回滚", () => {
    const layout = makeLayout();
    openAndClose(layout, 1, 1, false);
    const secondFails: SqliteMigration = {
      version: 3,
      name: "acceptance_825_v3_fails",
      up(): void {
        throw new Error(INJECTED_FAILURE);
      },
    };
    const firstWrites: SqliteMigration = {
      version: 2,
      name: "acceptance_825_v2_writes",
      up(db: DatabaseSync): void {
        db.exec(`
          CREATE TABLE t_v2 (id INTEGER PRIMARY KEY, note TEXT NOT NULL) STRICT;
          INSERT INTO t_v2 (note) VALUES ('row-2');
          INSERT INTO t_v1 (note) VALUES ('written-by-v2');
        `);
      },
    };
    const db = new DatabaseSync(layout.dbFile);
    try {
      expect(() =>
        runSqliteMigrations({
          db,
          dbFile: layout.dbFile,
          backupsDir: layout.backupsDir,
          migrations: [tableMigration(1), firstWrites, secondFails],
          now: dayClock(2),
        }),
      ).toThrow(INJECTED_FAILURE);
      expect(readUserVersion(db)).toBe(1);
      expect(listTables(db)).toEqual(["t_v1"]);
    } finally {
      db.close();
    }
    const reopened = new DatabaseSync(layout.dbFile, { readOnly: true });
    try {
      expect(readUserVersion(reopened)).toBe(1);
      expect(listTables(reopened)).toEqual(["t_v1"]);
      const notes = reopened.prepare("SELECT note FROM t_v1 ORDER BY id").all().map((row) => NoteRowSchema.parse(row).note);
      expect(notes).toEqual(["row-1"]);
    } finally {
      reopened.close();
    }
  });
});

describe("#825 AC2 迁移前备份原子落盘、只轮转 migration-v*.sqlite", () => {
  it("#825 AC2 文件库触发迁移：备份名 migration-v<from>-*.sqlite、权限 0600、能打开且 integrity_check 为 ok，目录里没有 .tmp", () => {
    const layout = makeLayout();
    openAndClose(layout, 1, 1, true);
    openAndClose(layout, 2, 2, true);
    const fromV1 = migrationBackups(layout.backupsDir).filter((item) => item.fromVersion === 1);
    expect(fromV1).toHaveLength(1);
    expect(leftoverTmpFiles(layout.backupsDir)).toEqual([]);
    const backupFile = join(layout.backupsDir, fromV1[0]?.name ?? "missing-backup");
    expect(statSync(backupFile).mode & 0o777).toBe(0o600);
    const backupDb = new DatabaseSync(backupFile, { readOnly: true });
    try {
      const integrity = backupDb.prepare("PRAGMA integrity_check").all().map((row) => IntegrityRowSchema.parse(row).integrity_check);
      expect(integrity).toEqual(["ok"]);
      expect(readUserVersion(backupDb)).toBe(1);
      expect(listTables(backupDb)).toEqual(["t_v1"]);
    } finally {
      backupDb.close();
    }
  });

  it("#825 AC2 连续触发 5 次迁移备份：migration-v*.sqlite 只留最新 3 份，预置的 upgrade-before-*.sqlite 一个不删，残留 .tmp 被清掉", () => {
    const layout = makeLayout();
    mkdirSync(layout.backupsDir, { recursive: true, mode: 0o700 });
    const upgradeBefore = [1, 2, 3, 4].map((day) => `upgrade-before-v1-2025-12-0${String(day)}T00-00-00-000Z.sqlite`);
    for (const name of upgradeBefore) writeFileSync(join(layout.backupsDir, name), `upgrade backup ${name}`, { mode: 0o600 });
    writeFileSync(join(layout.backupsDir, ".migration-v0-2025-12-31T00-00-00-000Z.sqlite.tmp"), "stale", { mode: 0o600 });

    openAndClose(layout, 1, 1, true);
    for (let run = 1; run <= 5; run += 1) openAndClose(layout, run + 1, run + 1, true);

    const kept = migrationBackups(layout.backupsDir).map((item) => item.fromVersion).sort((a, b) => a - b);
    expect(kept).toEqual([3, 4, 5]);
    const names = readdirSync(layout.backupsDir);
    for (const name of upgradeBefore) {
      expect(names).toContain(name);
      expect(readFileSync(join(layout.backupsDir, name), "utf8")).toBe(`upgrade backup ${name}`);
    }
    expect(leftoverTmpFiles(layout.backupsDir)).toEqual([]);
  });

  it("#825 AC2 <stateDir>/upgrade-state.json 引用的那份旧迁移备份不被轮转删掉，最新 3 份照留", () => {
    const layout = makeLayout();
    openAndClose(layout, 1, 1, true);
    openAndClose(layout, 2, 2, true);
    const referenced = migrationBackups(layout.backupsDir).find((item) => item.fromVersion === 1);
    expect(referenced).toBeDefined();
    const referencedPath = join(layout.backupsDir, referenced?.name ?? "missing-backup");
    mkdirSync(layout.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(layout.stateDir, "upgrade-state.json"), JSON.stringify({ backupPath: referencedPath }), { mode: 0o600 });

    for (let run = 2; run <= 5; run += 1) openAndClose(layout, run + 1, run + 1, true);

    const kept = migrationBackups(layout.backupsDir).map((item) => item.fromVersion);
    for (const fromVersion of [1, 3, 4, 5]) expect(kept).toContain(fromVersion);
    expect(statSync(referencedPath).isFile()).toBe(true);
  });
});

describe("#825 AC3 旧版打开新库：报明确错误、库文件一个字节都不改", () => {
  it.each(["DELETE", "WAL"])(
    "#825 AC3 user_version 高于支持上限的文件库（journal_mode=%s）：抛出说明版本的错误，库文件字节与 SHA-256 不变",
    (journalMode) => {
      const layout = makeLayout();
      mkdirSync(dirname(layout.dbFile), { recursive: true, mode: 0o700 });
      const seed = new DatabaseSync(layout.dbFile);
      seed.exec(`PRAGMA journal_mode = ${journalMode}`);
      seed.exec("CREATE TABLE future_only (id INTEGER PRIMARY KEY, note TEXT NOT NULL) STRICT; INSERT INTO future_only (note) VALUES ('from-a-newer-version'); PRAGMA user_version = 99;");
      seed.close();
      const before = readFileSync(layout.dbFile);

      expect(() =>
        openMigratedSqliteDb({ dbFile: layout.dbFile, backupsDir: layout.backupsDir, migrations: migrationsUpTo(2) }),
      ).toThrow(/99/u);

      const after = readFileSync(layout.dbFile);
      expect(sha256(after)).toBe(sha256(before));
      expect(after.equals(before)).toBe(true);
    },
  );
});
