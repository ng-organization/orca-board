// #240 验收预写：B③。往 adapters/sqlite/ 加一条迁移，
// runSqliteMigrations 建新库时排在旧迁移之后按顺序跑到；旧库升级时这条只跑一次，已有表的行数不变。
// 加迁移的做法（#1328 起一版一个文件）：夹具写成一份迁移小文件，放进临时的迁移文件夹，由 loadSqliteMigrations 接在旧清单后面。
// 旧清单已封住：版本号接着它往后排，从程序取，不写死；以后真加的迁移不影响这里。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { SQLITE_MIGRATIONS, runSqliteMigrations } from "../sqlite-migrations.ts";
import { SQLITE_FOLDER_MIGRATIONS, type SqliteMigration } from "./sqlite-migration-list.ts";
import { loadSqliteMigrations, makePartsDir, partFileName, partSource } from "./sqlite-migration-parts-test-fixture.ts";

const FIXTURE_NAME = "acceptance_240_fixture";
const FIXTURE_TABLE = "acceptance_240_fixture";

const UserVersionRowSchema = z.object({ user_version: z.number().int() });
const TableNameRowSchema = z.object({ name: z.string() });
const CountRowSchema = z.object({ n: z.number().int() });

function readUserVersion(db: DatabaseSync): number {
  return UserVersionRowSchema.parse(db.prepare("PRAGMA user_version").get()).user_version;
}

function listTables(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => TableNameRowSchema.parse(row).name);
}

function countRowsPerTable(db: DatabaseSync): Record<string, number> {
  return Object.fromEntries(
    listTables(db).map((name) => [name, CountRowSchema.parse(db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get()).n]),
  );
}

function seedSampleRows(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO machines (machine_code, hc_machine_id, hc_session, last_hc_name, created_at) VALUES
      ('m1', 'hc-machine-1', 'default', 'box-a', '2026-12-01T00:00:00.000Z'),
      ('m2', 'hc-machine-2', 'default', 'box-b', '2026-12-01T00:00:00.000Z');
    INSERT INTO board_events (kind, server_time, payload_json) VALUES
      ('fixture', '2026-12-01T00:00:01.000Z', '{}'),
      ('fixture', '2026-12-01T00:00:02.000Z', '{}'),
      ('fixture', '2026-12-01T00:00:03.000Z', '{}');
    INSERT INTO one_time_codes (code_hash, created_at, expires_at) VALUES
      ('code-hash-1', '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z');
    INSERT INTO staged_hook_assets (agent_id, location, dir_path, created_at) VALUES
      ('agent-1', 'local', '/fixture/hooks/agent-1', '2026-12-01T00:00:00.000Z');
  `);
}

function versionsUpTo(last: number): number[] {
  const versions: number[] = [];
  for (let v = 1; v <= last; v += 1) versions.push(v);
  return versions;
}

// 每跑一次夹具迁移，记下它开跑那一刻库的 user_version（证明它排在哪条之后）。
// 小文件是单独加载的模块，跟这里只能经全局变量共用这份记录。
const fixtureRuns: number[] = [];
const RUNS_GLOBAL = "acceptanceFixtureRuns";
const fixtureVersion = Math.max(...SQLITE_FOLDER_MIGRATIONS.map((m) => m.version)) + 1;
const legacyMigrations = SQLITE_MIGRATIONS.filter((m) => m.version < fixtureVersion);
const FIXTURE_UP_BODY = `
    globalThis.${RUNS_GLOBAL}.push(db.prepare("PRAGMA user_version").get().user_version);
    db.exec("CREATE TABLE ${FIXTURE_TABLE} (id INTEGER PRIMARY KEY) STRICT");
  `;

let migrations: readonly SqliteMigration[] = [];
let partsRoot = "";
let workDir = "";

beforeAll(async () => {
  Reflect.set(globalThis, RUNS_GLOBAL, fixtureRuns);
  const parts = makePartsDir({ [partFileName(fixtureVersion, "acceptance-fixture")]: partSource(FIXTURE_NAME, FIXTURE_UP_BODY) });
  partsRoot = parts.root;
  workDir = mkdtempSync(join(tmpdir(), "orca-240-b3-"));
  migrations = await loadSqliteMigrations({ legacy: legacyMigrations, dir: parts.dir });
});

beforeEach(() => {
  fixtureRuns.length = 0;
});

afterAll(() => {
  Reflect.deleteProperty(globalThis, RUNS_GLOBAL);
  for (const dir of [workDir, partsRoot]) if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

it("#240 B③ 新库：多一份小文件加的一条迁移，runSqliteMigrations 建新库时排在旧迁移之后、按版本顺序跑到", () => {
  const db = new DatabaseSync(":memory:");
  const result = runSqliteMigrations({ db, dbFile: ":memory:", backupsDir: join(workDir, "backups-new"), migrations });

  expect(result.fromVersion).toBe(0);
  expect(result.appliedVersions, "建新库应从 1 起按顺序一条不落跑到小文件里的这条").toEqual(
    versionsUpTo(fixtureVersion),
  );
  expect(result.toVersion).toBe(fixtureVersion);
  expect(fixtureRuns, "小文件里的这条应恰好跑一次，且在前面所有迁移跑完之后").toEqual([fixtureVersion - 1]);
  expect(readUserVersion(db)).toBe(fixtureVersion);
  expect(listTables(db)).toContain(FIXTURE_TABLE);
  db.close();
});

it("#240 B③ 旧库升级：小文件里的迁移只跑一次，已有表的行数不变", () => {
  const dbFile = join(workDir, "old.sqlite");
  const backupsDir = join(workDir, "backups-old");

  const oldDb = new DatabaseSync(dbFile);
  runSqliteMigrations({
    db: oldDb,
    dbFile,
    backupsDir,
    migrations: migrations.filter((m) => m.name !== FIXTURE_NAME),
  });
  expect(readUserVersion(oldDb), "旧库应停在小文件这条之前").toBe(fixtureVersion - 1);
  seedSampleRows(oldDb);
  const before = countRowsPerTable(oldDb);
  expect(before).toMatchObject({ machines: 2, board_events: 3, one_time_codes: 1, staged_hook_assets: 1 });
  oldDb.close();

  const upgradedDb = new DatabaseSync(dbFile);
  const first = runSqliteMigrations({ db: upgradedDb, dbFile, backupsDir, migrations });
  expect(first.fromVersion).toBe(fixtureVersion - 1);
  expect(first.appliedVersions).toEqual([fixtureVersion]);
  expect(countRowsPerTable(upgradedDb), "已有表行数不变，只多出夹具建的空表").toEqual({ ...before, [FIXTURE_TABLE]: 0 });
  upgradedDb.close();

  const reopenedDb = new DatabaseSync(dbFile);
  const second = runSqliteMigrations({ db: reopenedDb, dbFile, backupsDir, migrations });
  expect(second.appliedVersions, "再次启动不应重跑").toEqual([]);
  expect(fixtureRuns, "整个升级过程中新迁移只跑一次").toEqual([fixtureVersion - 1]);
  expect(countRowsPerTable(reopenedDb)).toEqual({ ...before, [FIXTURE_TABLE]: 0 });
  reopenedDb.close();
});
