// 验收测试：真的库文件升级、拒绝比程序新的库、备份、已合入的迁移不许动。直接打开库来测，不起后台。
// 标准 1：加一份迁移文件、不改别的文件，旧库升级后表在、版本号是它的号；命令工具的升级前检查和接管旧服务也认这个号。
// 标准 2：号不对时打开库就报错，库一个字节不动。
// 标准 3（守护，改之前就该绿）：任一旧版本的库升上来，结果都一样；每版内容没变由标准 5 那条拿分叉处比。
// 标准 4：库比程序新时照旧拒绝启动；升级前备份照旧。
// 标准 5（守护，改之前就该绿）：已合入主干的迁移改号、改内容、删掉就红，写明是哪一版；拿不到分叉处要报清楚。
// 收哪些文件：跟发版包、后台找小文件、放置检查三处的结论一致。
// 测试假定（口径没写死、这里定下来）：打开库的入参（CreateSqliteStoreOptions）换迁移目录的那一项叫 migrationsDir。
// 小文件一律写进临时目录；还没有的导出和文件在运行时读取，功能未写时能过类型检查与 lint。
import { execFile } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runBundledSqliteMigrationPrecheck } from "@orca-board/host-runtime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { SQLITE_MIGRATIONS, runSqliteMigrations } from "../sqlite-migrations.ts";
import { openMigratedSqliteDb } from "../sqlite-storage-core.ts";
import { SQLITE_FOLDER_MIGRATIONS } from "./sqlite-migration-list.ts";
import {
  createTableBody,
  importByPath,
  loadSqliteMigrations,
  makePartsDir,
  partFileName,
  partSource,
  readLatestSqliteSchemaVersion,
} from "./sqlite-migration-parts-test-fixture.ts";
import {
  findChangedMergedMigrations,
  probeInstalledCli,
  runGit,
  stageInstalledSources,
} from "./sqlite-migration-parts.integration-helper.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../../..");
const PARTS_DIR = "apps/server/src/adapters/sqlite/migrations";
const SEALED = Math.max(...SQLITE_FOLDER_MIGRATIONS.map((migration) => migration.version));
const NEXT = SEALED + 1;
const LEGACY = SQLITE_MIGRATIONS.filter((migration) => migration.version <= SEALED);
const NEW_TABLE = "added_by_part";
const NEW_PART = partFileName(NEXT, "added");

const UserVersionSchema = z.object({ user_version: z.number().int() });
const SchemaRowSchema = z.object({ type: z.string(), name: z.string(), sql: z.string().nullable() });

const root = mkdtempSync(join(tmpdir(), "orca-migration-parts-it-"));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function readUserVersion(db: DatabaseSync): number {
  return UserVersionSchema.parse(db.prepare("PRAGMA user_version").get()).user_version;
}

function readSchema(db: DatabaseSync): z.infer<typeof SchemaRowSchema>[] {
  return db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all().map((row) => SchemaRowSchema.parse(row));
}

function inspect<T>(dbFile: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbFile);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

/** 停在旧清单最后一版、有一行数据的库。 */
function createLegacyDb(name: string): { readonly dbFile: string; readonly backupsDir: string } {
  const paths = { dbFile: join(root, name, "orca-board.sqlite"), backupsDir: join(root, name, "backups") };
  const { db } = openMigratedSqliteDb({ ...paths, migrations: LEGACY });
  db.exec("INSERT INTO machines (machine_code, hc_machine_id, hc_session, last_hc_name, created_at) VALUES ('m9', 'hc-9', 'default', 'box', '2026-12-01T00:00:00.000Z')");
  db.close();
  return paths;
}

function writeParts(files: Readonly<Record<string, string>>): string {
  const parts = makePartsDir(files);
  const kept = join(mkdtempSync(join(root, "parts-")), "work");
  renameSync(parts.root, kept);
  return join(kept, "migrations");
}

const newPart = { [NEW_PART]: partSource("added", createTableBody(NEW_TABLE)) };

describe("打开真的库文件", () => {
  it("标准 1、4：多一份迁移文件，旧库升级后表在、版本号是它的号、原有数据还在，升级前留了备份，再开不重跑", () => {
    const paths = { ...createLegacyDb("upgrade"), migrationsDir: writeParts(newPart) };

    const first = openMigratedSqliteDb(paths);
    first.db.close();
    const second = openMigratedSqliteDb(paths);
    second.db.close();

    expect(first.migrationResult).toMatchObject({ fromVersion: SEALED, toVersion: NEXT, appliedVersions: [NEXT] });
    expect(second.migrationResult).toMatchObject({ fromVersion: NEXT, appliedVersions: [], backupPath: null });
    const machines = "SELECT COUNT(*) AS n FROM machines WHERE machine_code = 'm9'";
    const after = inspect(paths.dbFile, (db) => ({ version: readUserVersion(db), tables: readSchema(db).map((row) => row.name), kept: { ...db.prepare(machines).get() } }));
    expect(after).toMatchObject({ version: NEXT, kept: { n: 1 } });
    expect(after.tables).toContain(NEW_TABLE);
    const backups = readdirSync(paths.backupsDir);
    expect(backups).toEqual([expect.stringMatching(new RegExp(`^migration-v${String(SEALED)}-.+\\.sqlite$`, "u"))]);
    const backup = inspect(join(paths.backupsDir, backups[0] ?? ""), (db) => ({ version: readUserVersion(db), tables: readSchema(db).map((row) => row.name) }));
    expect(backup.version).toBe(SEALED);
    expect(backup.tables).not.toContain(NEW_TABLE);
  });

  it.each([
    { label: "标准 4：库比小文件算出来的最新版还新", name: "newer", files: newPart, stamp: NEXT + 1, error: new RegExp(`${String(NEXT + 1)}.*${String(NEXT)}`, "u") },
    { label: "标准 2：小文件跳了号", name: "gap", files: { [partFileName(NEXT + 1, "gap")]: partSource("gap", "") }, stamp: SEALED, error: /-gap\.part\.ts/u },
  ])("$label 时打开就报错，库一个字节不动、不留备份", ({ name, files, stamp, error }) => {
    const paths = { ...createLegacyDb(name), migrationsDir: writeParts(files) };
    inspect(paths.dbFile, (db) => { db.exec(`PRAGMA user_version = ${String(stamp)}`); });
    const before = readFileSync(paths.dbFile);

    expect(() => openMigratedSqliteDb(paths)).toThrow(error);

    expect(readFileSync(paths.dbFile).equals(before)).toBe(true);
    expect(readdirSync(dirname(paths.dbFile))).toEqual(["orca-board.sqlite"]);
  });

  it("标准 3（守护）：停在任一旧版本的库升上来，都从下一版接着跑，表结构跟新建的库相同", () => {
    const upgradeFrom = (version: number) => {
      const db = new DatabaseSync(":memory:");
      const target = { db, dbFile: ":memory:", backupsDir: "" };
      if (version > 0) runSqliteMigrations({ ...target, migrations: LEGACY.filter((migration) => migration.version <= version) });
      const { appliedVersions } = runSqliteMigrations({ ...target, migrations: LEGACY });
      const schema = readSchema(db);
      db.close();
      return { appliedVersions, schema };
    };
    const fresh = upgradeFrom(0);

    expect(fresh.appliedVersions).toEqual([...LEGACY.keys()].map((index) => index + 1));
    for (const { version } of LEGACY) {
      expect(upgradeFrom(version), `从 v${String(version)} 升上来`).toEqual({ appliedVersions: fresh.appliedVersions.slice(version), schema: fresh.schema });
    }
  });
});

describe("装好的发版包里多一份迁移文件", () => {
  const stagingDir = join(root, "release");
  const appRoot = join(stagingDir, "app");
  const workDir = join(root, "databases");

  beforeAll(() => {
    stageInstalledSources(REPO_ROOT, appRoot);
    mkdirSync(join(appRoot, PARTS_DIR), { recursive: true });
    // 真迁移已经有几份时，副本里只留这一份，号才接得上旧清单。
    for (const file of readdirSync(join(appRoot, PARTS_DIR))) rmSync(join(appRoot, PARTS_DIR, file), { recursive: true });
    writeFileSync(join(appRoot, PARTS_DIR, NEW_PART), partSource("added", createTableBody(NEW_TABLE), "../sqlite-migration-parts.ts"));
    mkdirSync(join(stagingDir, "bin"));
    symlinkSync(process.execPath, join(stagingDir, "bin", "node"));
    for (const [name, version] of [["old", SEALED], ["current", NEXT], ["newer", NEXT + 1]] as const) {
      const { dbFile } = createLegacyDb(`seed-${name}`);
      mkdirSync(join(workDir, name), { recursive: true });
      copyFileSync(dbFile, join(workDir, name, "orca-board.sqlite"));
      inspect(join(workDir, name, "orca-board.sqlite"), (db) => { db.exec(`PRAGMA user_version = ${String(version)}`); });
    }
  });

  function precheck(name: string): ReturnType<typeof runBundledSqliteMigrationPrecheck> {
    return runBundledSqliteMigrationPrecheck({
      dbFile: join(workDir, name, "orca-board.sqlite"),
      stagingDir,
      exportVacuumCopy: copyFileSync,
      fallbackCheckCopy: () => ({ ok: false, detail: "没有用到包里自带的迁移" }),
      runCommand: (bin, args) => new Promise((resolveRun) => {
        execFile(bin, [...args], { encoding: "utf8" }, (error, stdout, stderr) => {
          resolveRun({ exitCode: error === null ? 0 : 1, stdout, stderr, timedOut: false, spawnErrorCode: null });
        });
      }),
    });
  }

  it("标准 1：升级前检查用包里的迁移试跑，旧库和停在这一版的库都通过，更新的库不通过", async () => {
    const [old, current, newer] = await Promise.all([precheck("old"), precheck("current"), precheck("newer")]);

    expect({ old, current }).toEqual({
      old: { ok: true, usedBundledMigrations: true },
      current: { ok: true, usedBundledMigrations: true },
    });
    expect(newer.ok).toBe(false);
    expect(newer.ok ? "" : newer.detail).toContain(`user_version ${String(NEXT + 1)}`);
  });

  it("标准 1、6：命令工具从文件算出最新版本号，查库副本和接管旧服务都认它，更新的库照旧拒绝", async () => {
    const probe = await probeInstalledCli(appRoot, workDir);

    expect(probe.latest).toBe(NEXT);
    expect([null, NEXT], "手写的版本号要么没有了，要么也是从文件算的").toContain(probe.handWritten);
    expect(probe.copyCheck).toEqual({ current: { ok: true }, newer: { ok: false } });
    expect(probe.adopt.current.checkId, probe.adopt.current.summary).toBe("adopt_preflight");
    expect(probe.adopt.newer.checkId, probe.adopt.newer.summary).toBe("adopt_schema");
    expect(probe.adopt.newer.summary).toMatch(new RegExp(`(?<!\\d)${String(NEXT)}(?!\\d)`, "u"));
  });
});

it("收哪些文件：跟发版包、后台找小文件、放置检查的结论一致，测试、夹具和子文件夹里的都不收", async () => {
  const leftOut = ["b.test.part.ts", "c-test-fixture.part.ts", "d.integration-helper.part.ts", "e.e2e-helper.part.ts"].map((rest) => `${String(NEXT + 1).padStart(4, "0")}-${rest}`);
  const nested = ["testing", "dist", "nested"].map((folder) => `${folder}/${partFileName(NEXT + 1, "f")}`);
  const files = [NEW_PART, ...leftOut, ...nested];
  const dir = writeParts(Object.fromEntries(files.map((file) => [file, partSource(file, createTableBody("t"))])));

  const collected = await loadSqliteMigrations({ legacy: LEGACY, dir });
  expect(collected.slice(LEGACY.length).map((migration) => migration.name)).toEqual([NEW_PART]);
  expect(readLatestSqliteSchemaVersion(dir)).toBe(NEXT);

  const [staging, partModules, placement] = await Promise.all([
    "tools/release/packaging/staging.ts",
    "packages/host-runtime/src/files/part-modules.ts",
    "tools/testing/boundary-rules/part-placement.ts",
  ].map((path) => importByPath(join(REPO_ROOT, path))));
  const { isExcludedFromReleaseCopy } = z.object({ isExcludedFromReleaseCopy: z.custom<(path: string) => boolean>((v) => typeof v === "function") }).parse({ ...staging });
  const { loadPartModules } = z.object({ loadPartModules: z.custom<(path: string) => Promise<readonly { readonly file: string }[]>>((v) => typeof v === "function") }).parse({ ...partModules });
  const { checkPartPlacement } = z.object({ checkPartPlacement: z.custom<(paths: readonly string[]) => readonly { readonly path: string }[]>((v) => typeof v === "function") }).parse({ ...placement });
  const direct = (list: readonly string[]) => list.filter((file) => !file.includes("/"));
  const misplaced = checkPartPlacement(files.map((file) => `${PARTS_DIR}/${file}`)).map((violation) => violation.path);
  expect({
    release: direct(files).filter((file) => !isExcludedFromReleaseCopy(file)),
    partModules: direct((await loadPartModules(dir)).map((entry) => entry.file)),
    placement: files.filter((file) => !misplaced.includes(`${PARTS_DIR}/${file}`)),
  }).toEqual({ release: [NEW_PART], partModules: [NEW_PART], placement: [NEW_PART] });
});

// 小样仓库：旧清单两版加一份小文件；主干在分叉以后又往前走了一版，落后的分支不该因此被误判。
const template = join(root, "repo");
const listFile = "apps/server/src/adapters/sqlite-migrations.ts";
const merged = `${PARTS_DIR}/0003-three.part.ts`;
const sampleList = `import { readdirSync } from "node:fs";
const dir = new URL("./sqlite/migrations/", import.meta.url);
const legacy = [
  { version: 1, name: "one", up: (db) => db.exec("CREATE TABLE one (id INTEGER)") },
  { version: 2, name: "two", up: (db) => db.exec("CREATE TABLE two (id INTEGER)") },
];
const files = readdirSync(dir).filter((file) => file.endsWith(".part.ts")).sort();
const parts = await Promise.all(files.map(async (file) => ({ version: Number(file.slice(0, 4)), ...(await import(new URL(file, dir).href)).part })));
export const SQLITE_MIGRATIONS = [...legacy, ...parts];
`;
const samplePart = (table: string) => `export const part = { name: "${table}", up: (db) => db.exec("CREATE TABLE ${table} (id INTEGER)") };\n`;
const write = (repo: string, path: string, text: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};
const commitAll = async (message: string) => {
  await runGit(template, ["add", "-A"]);
  await runGit(template, ["commit", "-q", "--no-gpg-sign", "-m", message]);
};

const cases: readonly { readonly label: string; readonly change: (repo: string) => void; readonly found: readonly RegExp[] }[] = [
  { label: "没动已合入的、自己再加一版", change: (repo) => { write(repo, `${PARTS_DIR}/0004-mine.part.ts`, samplePart("mine")); }, found: [] },
  { label: "小文件改号", change: (repo) => { renameSync(join(repo, merged), join(repo, PARTS_DIR, "0004-three.part.ts")); write(repo, `${PARTS_DIR}/0003-mine.part.ts`, samplePart("mine")); }, found: [/^v3 .*removed or renumbered/u] },
  { label: "小文件改内容", change: (repo) => { write(repo, merged, samplePart("changed")); }, found: [/^v3 .*content changed/u] },
  { label: "小文件删掉", change: (repo) => { rmSync(join(repo, merged)); }, found: [/^v3 .*removed or renumbered/u] },
  { label: "旧清单里的改内容", change: (repo) => { write(repo, listFile, sampleList.replace("CREATE TABLE two (id", "CREATE TABLE two (key")); }, found: [/^v2 two: content changed/u] },
  { label: "旧清单里的删掉", change: (repo) => { write(repo, listFile, sampleList.replace(/^.*version: 2.*\n/mu, "")); }, found: [/^v2 two: removed or renumbered/u] },
];

describe("标准 5（守护）：已合入主干的迁移不许动", () => {
  beforeAll(async () => {
    mkdirSync(template);
    await runGit(template, ["init", "-q", "-b", "feature"]);
    await runGit(template, ["config", "maintenance.auto", "false"]);
    await runGit(template, ["config", "gc.auto", "0"]);
    await runGit(template, ["config", "user.name", "Sample"]);
    await runGit(template, ["config", "user.email", "sample@example.com"]);
    write(template, "apps/server/package.json", '{"type":"module"}\n');
    write(template, "packages/sample/package.json", '{"type":"module"}\n');
    write(template, listFile, sampleList);
    write(template, merged, samplePart("three"));
    await commitAll("fork point");
    await runGit(template, ["checkout", "-q", "-b", "trunk"]);
    write(template, `${PARTS_DIR}/0004-trunk.part.ts`, samplePart("trunk"));
    await commitAll("trunk moved on");
    await runGit(template, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    await runGit(template, ["checkout", "-q", "feature"]);
  });

  it.each(cases)("$label", async ({ change, found }) => {
    const repo = join(mkdtempSync(join(root, "case-")), "repo");
    cpSync(template, repo, { recursive: true });
    change(repo);

    const changed = await findChangedMergedMigrations(repo);
    expect(changed, changed.join("\n")).toHaveLength(found.length);
    for (const [index, pattern] of found.entries()) expect(changed[index]).toMatch(pattern);
  });

  it("浅拉取、拿不到分叉处时报清楚，不当成过", async () => {
    const shallow = join(root, "shallow");
    await runGit(root, ["clone", "-q", "--depth", "1", "--branch", "feature", `file://${template}`, shallow]);

    await expect(findChangedMergedMigrations(shallow)).rejects.toThrow(/no fork point \(shallow clone: true\).*full history/u);
  });

  it("本仓库：跟主干分叉处比，已合入的每一版都没动", async () => {
    expect(await findChangedMergedMigrations(REPO_ROOT)).toEqual([]);
  });
});
