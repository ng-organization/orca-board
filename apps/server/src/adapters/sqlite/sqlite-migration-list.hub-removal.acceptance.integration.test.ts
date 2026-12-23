// #342 验收预写：第 4 条（数据库）。#342 = 308-2 删中枢、快车道、合入门和中枢边界检查。
//
// 夹具都在主干 9c576d1（中枢代码还在、迁移最高到 v14）上生成，测试运行时不调任何要删的代码：
//  - sqlite-migration-list.hub-removal.acceptance.old-db-v14.test.sql：从空库跑迁移 v1..v14 得到的旧库，导出成 SQL 文本（表结构原样取自
//    sqlite_master）。中枢各表（hub_ 开头的 20 张，含每件活记账的 hub_task_accounting、hub_task_token_cursors）和留下的 12 张表都放了几行假数据。
//  - sqlite-migration-list.hub-removal.acceptance.schema-by-version.test.json：从空库逐版跑 v1..v14，每一版之后 sqlite_master 里的全部对象
//    （type / name / tbl_name / sql）。同一对象只存一次（objects），versions 记每一版之后有哪些对象。
//
// 本文件只经迁移入口 adapters/sqlite-migrations.ts（SQLITE_MIGRATIONS、runSqliteMigrations）。
// 「后台照常起」那项要真起后台进程，见 sqlite-migration-list.hub-removal-startup.acceptance.e2e.test.ts。
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { SQLITE_MIGRATIONS, runSqliteMigrations } from "../sqlite-migrations.ts";
import { SQLITE_FOLDER_MIGRATIONS } from "./sqlite-migration-list.ts";

const MAIN_LAST_VERSION = 14;
const OLD_DB_SQL = readFileSync(join(import.meta.dirname, "sqlite-migration-list.hub-removal.acceptance.old-db-v14.test.sql"), "utf8");

const SchemaObjectSchema = z.object({
  type: z.string(),
  name: z.string(),
  tbl_name: z.string(),
  sql: z.string().nullable(),
});
type SchemaObject = z.infer<typeof SchemaObjectSchema>;
const SchemaFixtureSchema = z.object({
  source: z.string(),
  objects: z.record(z.string(), SchemaObjectSchema),
  versions: z.record(z.string(), z.array(z.string())),
});
const SCHEMA_FIXTURE = parseJson(
  readFileSync(join(import.meta.dirname, "sqlite-migration-list.hub-removal.acceptance.schema-by-version.test.json"), "utf8"),
  SchemaFixtureSchema,
);

function expectedSchemaAt(version: number): SchemaObject[] {
  const keys = SCHEMA_FIXTURE.versions[String(version)];
  if (keys === undefined) throw new Error(`夹具里没有 v${String(version)} 的表结构`);
  return keys.map((key) => {
    const object = SCHEMA_FIXTURE.objects[key];
    if (object === undefined) throw new Error(`夹具里缺对象 ${key}`);
    return object;
  });
}

// v14 旧库里不是 hub_ 开头的用户表（其中五张隔离/前台表已由 #343 的 v16 迁移删掉）。
const V14_NON_HUB_TABLES = [
  "agent_records",
  "board_events",
  "conversation_sessions",
  "credentials",
  "front_gate_audit_log",
  "front_gate_blocked",
  "front_gate_project_repos",
  "front_gate_pushed_commits",
  "isolation_status",
  "machines",
  "one_time_codes",
  "staged_hook_assets",
];
// v14 旧库升到旧清单最后一版后仍保留并应原样保留数据的表（不含 #342 删掉的中枢表和 #343 删掉的五张隔离/前台表）。
const V14_KEPT_TABLES = [
  "agent_records",
  "board_events",
  "conversation_sessions",
  "credentials",
  "machines",
  "one_time_codes",
  "staged_hook_assets",
];
// 旧清单已封住（#1328 起一版一个文件），它最后一版的号不会再变；整份表只比到这一版，以后加迁移不用改这里。
const SEALED_VERSION = Math.max(...SQLITE_FOLDER_MIGRATIONS.map((migration) => migration.version));
const SEALED_MIGRATIONS = SQLITE_MIGRATIONS.filter((migration) => migration.version <= SEALED_VERSION);
// 旧清单跑完后的全部用户表（含 #575 v17 新增的 devices 表与 #988 v18 新增的 push_subscriptions 表、#1196 v19 新增的 watchdog_feedback 表）。
const SEALED_TABLES = [
  "agent_records",
  "board_events",
  "conversation_sessions",
  "credentials",
  "devices",
  "machines",
  "one_time_codes",
  "push_subscriptions",
  "staged_hook_assets",
  "watchdog_feedback",
];
// 每件活记账的表（也是 hub_ 开头，单独点名）。
const TASK_ACCOUNTING_TABLES = ["hub_task_accounting", "hub_task_token_cursors"];

const NameRowSchema = z.object({ name: z.string() });
const UserVersionRowSchema = z.object({ user_version: z.number().int() });

function readSchema(db: DatabaseSync): SchemaObject[] {
  return db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
    .all()
    .map((row) => SchemaObjectSchema.parse(row));
}

function listUserTables(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")
    .all()
    .map((row) => NameRowSchema.parse(row).name);
}

function isHubTable(name: string): boolean {
  return name.startsWith("hub_");
}

function readUserVersion(db: DatabaseSync): number {
  return UserVersionRowSchema.parse(db.prepare("PRAGMA user_version").get()).user_version;
}

function readRows(db: DatabaseSync, table: string): unknown[] {
  return db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all().map((row) => ({ ...row }));
}

function countRows(db: DatabaseSync, table: string): number {
  return z.object({ n: z.number().int() }).parse(db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get()).n;
}

function oneTo(last: number): number[] {
  return [...Array(last).keys()].map((i) => i + 1);
}

function latestVersion(): number {
  return SQLITE_MIGRATIONS[SQLITE_MIGRATIONS.length - 1]?.version ?? 0;
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeOldDb(dbFile: string): void {
  mkdirSync(dirname(dbFile), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbFile);
  db.exec(OLD_DB_SQL);
  db.close();
}

describe("criterion 4: old migrations and migration numbers", () => {
  it("criterion 4: the fixture old database is at v14 and every hub_ table (incl. per-task accounting) has rows", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(OLD_DB_SQL);
    expect(readUserVersion(db)).toBe(MAIN_LAST_VERSION);
    const hubTables = listUserTables(db).filter(isHubTable);
    expect(hubTables).toHaveLength(20);
    expect(hubTables).toEqual(expect.arrayContaining(TASK_ACCOUNTING_TABLES));
    expect(hubTables.filter((table) => countRows(db, table) === 0)).toEqual([]);
    expect(listUserTables(db).filter((table) => !isHubTable(table))).toEqual(V14_NON_HUB_TABLES);
    expect(readSchema(db)).toEqual(expectedSchemaAt(MAIN_LAST_VERSION));
    db.close();
  });

  it("criterion 4: migration numbers keep v1..v14 and the new one(s) follow on, without gaps", () => {
    const versions = SQLITE_MIGRATIONS.map((migration) => migration.version);
    expect(versions.slice(0, MAIN_LAST_VERSION)).toEqual(oneTo(MAIN_LAST_VERSION));
    expect(versions.length, "应有一条接在主干最大号 v14 之后的新迁移").toBeGreaterThan(MAIN_LAST_VERSION);
    expect(versions).toEqual(oneTo(versions.length));
  });

  it("criterion 4: every old migration v1..v14 leaves exactly the same schema as on main", () => {
    const db = new DatabaseSync(":memory:");
    const mismatched: string[] = [];
    for (let version = 1; version <= MAIN_LAST_VERSION; version += 1) {
      runSqliteMigrations({
        db,
        dbFile: ":memory:",
        backupsDir: "",
        migrations: SQLITE_MIGRATIONS.filter((migration) => migration.version <= version),
      });
      expect(readUserVersion(db)).toBe(version);
      if (JSON.stringify(readSchema(db)) !== JSON.stringify(expectedSchemaAt(version))) mismatched.push(`v${String(version)}`);
    }
    expect(mismatched, "这些版本跑完后的表结构跟主干不一样").toEqual([]);
    db.close();
  });
});

describe("criterion 4: new database and old database upgrade", () => {
  it("criterion 4: a new database built from scratch has no hub_ tables and no per-task accounting tables", () => {
    const db = new DatabaseSync(":memory:");
    runSqliteMigrations({ db, dbFile: ":memory:", backupsDir: "" });
    expect(readUserVersion(db)).toBe(latestVersion());
    const tables = listUserTables(db);
    expect(tables.filter(isHubTable)).toEqual([]);
    expect(tables.filter((table) => TASK_ACCOUNTING_TABLES.includes(table))).toEqual([]);
    db.close();

    const sealedDb = new DatabaseSync(":memory:");
    runSqliteMigrations({ db: sealedDb, dbFile: ":memory:", backupsDir: "", migrations: SEALED_MIGRATIONS });
    expect(readUserVersion(sealedDb)).toBe(SEALED_VERSION);
    expect(listUserTables(sealedDb)).toEqual(SEALED_TABLES);
    sealedDb.close();
  });

  it("criterion 4: upgrading the v14 old database drops the hub_ and per-task accounting tables and keeps every other table's rows as they were", () => {
    const root = makeTempDir("orca-342-upgrade-");
    const dbFile = join(root, "data", "old.sqlite");
    writeOldDb(dbFile);

    const before = new DatabaseSync(dbFile);
    const keptRowsBefore = Object.fromEntries(V14_KEPT_TABLES.map((table) => [table, readRows(before, table)]));
    before.close();
    expect(Object.values(keptRowsBefore).every((rows) => rows.length > 0)).toBe(true);

    const db = new DatabaseSync(dbFile);
    const result = runSqliteMigrations({ db, dbFile, backupsDir: join(root, "backups"), migrations: SEALED_MIGRATIONS });
    expect(result.fromVersion).toBe(MAIN_LAST_VERSION);
    expect(result.toVersion).toBe(SEALED_VERSION);
    expect(readUserVersion(db)).toBe(SEALED_VERSION);

    const tables = listUserTables(db);
    expect(tables.filter(isHubTable), "中枢的表应已删掉").toEqual([]);
    expect(tables.filter((table) => TASK_ACCOUNTING_TABLES.includes(table)), "每件活记账的表应已删掉").toEqual([]);
    expect(tables).toEqual(SEALED_TABLES);
    expect(countRows(db, "devices")).toBe(0);
    const keptRowsAfter = Object.fromEntries(V14_KEPT_TABLES.map((table) => [table, readRows(db, table)]));
    expect(keptRowsAfter, "别的表的数据应原样").toEqual(keptRowsBefore);

    const latest = runSqliteMigrations({ db, dbFile, backupsDir: join(root, "backups") });
    expect(latest.toVersion).toBe(latestVersion());
    expect(readUserVersion(db)).toBe(latestVersion());
    const latestTables = listUserTables(db);
    expect(latestTables.filter(isHubTable), "接着升到最新，中枢的表也不该回来").toEqual([]);
    expect(latestTables.filter((table) => TASK_ACCOUNTING_TABLES.includes(table)), "接着升到最新，每件活记账的表也不该回来").toEqual([]);
    db.close();
  });
});
