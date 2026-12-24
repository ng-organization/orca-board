// 旧库升级只守一件事：升上来能启动，还在用的表和数据都在。
// 样本 sqlite-old-db-upgrade.v14.test.sql 是当年用 v1..v14 的迁移造的库导出的 SQL 文本，全是假数据，不要手改。
// 只断言「这些都在」：给旧表加列不用改这里。以后加表，「只在升级路上丢了」靠跟新建的库比就能抓住；
// 新建库和旧库两边都丢，要靠下面的清单，所以新表也要记进清单。真要删掉某张表或某一列时改这里。
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AUTHORIZATION_HEADER, CONTRACT_VERSION, CONTRACT_VERSION_HEADER } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { startFakeHerdrServer } from "../../testing/fake-herdr-server.ts";
import { loadServerConfig } from "../config.ts";
import { SQLITE_MIGRATIONS, runSqliteMigrations } from "../sqlite-migrations.ts";

const SERVER_ENTRY = join(import.meta.dirname, "../../index.ts");
const OLD_DB_SQL = readFileSync(join(import.meta.dirname, "sqlite-old-db-upgrade.v14.test.sql"), "utf8");
const OLD_DB_VERSION = 14;
const OWNER_TOKEN = "orca_old_db_upgrade_owner_token_0123456789abcdef";

/** 样本里有数据、现在还在用的表。 */
const TABLES_WITH_ROWS = [
  "agent_records", "board_events", "conversation_sessions", "credentials", "machines", "one_time_codes", "staged_hook_assets",
] as const;
/** 样本之后才加的表，升上来要有。 */
const TABLES_ADDED_LATER = ["artifacts", "devices", "push_subscriptions", "watchdog_feedback"] as const;
const TABLES_IN_USE = [...TABLES_WITH_ROWS, ...TABLES_ADDED_LATER];

const NameRowSchema = z.object({ name: z.string() });

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-old-db-upgrade-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

function withDb<T>(dbFile: string, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbFile);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

function writeOldDb(dbFile: string): void {
  mkdirSync(dirname(dbFile), { recursive: true, mode: 0o700 });
  withDb(dbFile, (db) => { db.exec(OLD_DB_SQL); });
}

function names(db: DatabaseSync, sql: string): string[] {
  return db.prepare(sql).all().map((row) => NameRowSchema.parse(row).name);
}

const listTables = (db: DatabaseSync): string[] => names(db, "SELECT name FROM sqlite_master WHERE type = 'table'");

interface TableContent {
  readonly columns: readonly string[];
  readonly rows: readonly unknown[];
}

/** 只读给定的列；不给就读这张表现有的全部列。 */
function readTable(db: DatabaseSync, table: string, columns = names(db, `PRAGMA table_info("${table}")`)): TableContent {
  const picked = columns.map((column) => `"${column}"`).join(", ");
  return { columns, rows: db.prepare(`SELECT ${picked} FROM "${table}" ORDER BY rowid`).all().map((row) => ({ ...row })) };
}

/** 空库跑完全部迁移后的表。 */
function freshDbTables(): string[] {
  return withDb(":memory:", (db) => {
    runSqliteMigrations({ db, dbFile: ":memory:", backupsDir: "" });
    return listTables(db);
  });
}

it("旧库升到最新：还在用的表一张不少，原有的每一行、每个字段都原样", () => {
  const root = makeTempDir();
  const dbFile = join(root, "old.sqlite");
  writeOldDb(dbFile);

  withDb(dbFile, (db) => {
    const before = new Map(TABLES_WITH_ROWS.map((table) => [table, readTable(db, table)]));
    for (const [table, { rows }] of before) expect(rows.length, `样本里 ${table} 要有数据，不然是空比空`).toBeGreaterThan(0);

    const result = runSqliteMigrations({ db, dbFile, backupsDir: join(root, "backups") });

    expect(result).toMatchObject({ fromVersion: OLD_DB_VERSION, toVersion: SQLITE_MIGRATIONS.at(-1)?.version });
    expect(listTables(db)).toEqual(expect.arrayContaining(TABLES_IN_USE));
    expect(listTables(db), "新建的库有的表，升级后的旧库也要有").toEqual(expect.arrayContaining(freshDbTables()));
    // 按升级前有的列比，以后新加的列不比。
    for (const [table, old] of before) expect(readTable(db, table, [...old.columns]), table).toEqual(old);
  });
});

it("旧库上真起后台：起得来、答得了请求、正常停下，还在用的表都在", async () => {
  const root = makeTempDir();
  const herdr = await startFakeHerdrServer({ coreInfo: { id: "local-core", name: "local-host" }, terminals: [] });
  cleanups.push(() => herdr.close());
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "xdg/config"),
    XDG_DATA_HOME: join(root, "xdg/data"),
    XDG_STATE_HOME: join(root, "xdg/state"),
    ORCA_HOME: join(root, "orca-home"),
    ORCA_PORT: "0",
    ORCA_HC_BIN: herdr.hcBin,
    ORCA_OWNER_TOKEN: OWNER_TOKEN,
    HC_SESSION: "orca-old-db-upgrade-isolated",
  };
  delete env["ORCA_SERVICE_MODE"];
  const { dbFile } = loadServerConfig({ env, homeDir: join(root, "home") }).paths;
  writeOldDb(dbFile);

  const child = spawn(process.execPath, [SERVER_ENTRY], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<number | null>((done) => { child.once("exit", done); });
  cleanups.push(async () => { child.kill("SIGKILL"); await exited; });
  let output = "";
  child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  const baseUrl = await new Promise<string | null>((done) => {
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const url = /listening on (http:\/\/127\.0\.0\.1:\d+)\//u.exec(output)?.[1];
      if (url !== undefined) done(url);
    });
    child.once("exit", () => { done(null); });
  });
  expect(baseUrl, `后台没起来就退出了：\n${output}`).not.toBeNull();

  const headers = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, [AUTHORIZATION_HEADER]: `Bearer ${OWNER_TOKEN}` };
  for (const path of ["/health", "/api/agents"]) {
    const response = await fetch(`${String(baseUrl)}${path}`, { headers });
    await response.text();
    expect(response.status, `${path}\n${output}`).toBe(200);
  }

  child.kill("SIGTERM");
  expect(await exited, output).toBe(0);
  expect(withDb(dbFile, listTables)).toEqual(expect.arrayContaining(TABLES_IN_USE));
});
