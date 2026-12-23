// 验收测试：数据库迁移一版一个文件，加载时怎么排、怎么报错。
// 标准 2：号重复、跳号、没接着旧清单往上连、文件名里没有四位号，加载时当场报错，写明文件和该用的号。
// 标准 6：最新版本号从文件算，跟程序实际会跑的清单一致。
// 测试里的号都从旧清单算。新函数经夹具在运行时读取：功能未写时跑不过，但能过类型检查与 lint，补齐后无需改动。
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SQLITE_MIGRATIONS } from "../sqlite-migrations.ts";
import { SQLITE_FOLDER_MIGRATIONS, type SqliteMigration } from "./sqlite-migration-list.ts";
import {
  createTableBody,
  loadSqliteMigrations,
  makePartsDir,
  partFileName,
  partSource,
  readLatestSqliteSchemaVersion,
} from "./sqlite-migration-parts-test-fixture.ts";

const LEGACY: readonly SqliteMigration[] = ["one", "two", "three"].map((name, index) => ({
  version: index + 1,
  name,
  up: () => undefined,
}));
const LAST = LEGACY.length;
const NEXT = LAST + 1;

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeParts(files: Readonly<Record<string, string>>): string {
  const { root, dir } = makePartsDir(files);
  roots.push(root);
  return dir;
}

function partFiles(fileNames: readonly string[]): Readonly<Record<string, string>> {
  return Object.fromEntries(fileNames.map((file, index) => [file, partSource(`p${String(index)}`, createTableBody("t"))]));
}

async function loadFailure(dir: string): Promise<string> {
  return loadSqliteMigrations({ legacy: LEGACY, dir }).then(
    () => "没有报错",
    (err: unknown) => (err instanceof Error ? err.message : String(err)),
  );
}

/** 去掉目录和现有文件名再找号，免得把文件名里的数字当成「该用的号」。 */
function suggestsVersion(message: string, version: number, dir: string, fileNames: readonly string[]): boolean {
  const rest = [dir, ...fileNames].reduce((text, noise) => text.replaceAll(noise, ""), message);
  return new RegExp(`(?<!\\d)0*${String(version)}(?!\\d)`, "u").test(rest);
}

it("标准 1：旧清单接上小文件、按号排好，版本号从文件名取", async () => {
  const dir = writeParts({
    [partFileName(NEXT + 1, "later")]: partSource("later", createTableBody("later")),
    [partFileName(NEXT, "first")]: partSource("first", createTableBody("first")),
  });

  const migrations = await loadSqliteMigrations({ legacy: LEGACY, dir });

  expect(migrations.map(({ version, name }) => ({ version, name }))).toEqual([
    ...LEGACY.map(({ version, name }) => ({ version, name })),
    { version: NEXT, name: "first" },
    { version: NEXT + 1, name: "later" },
  ]);
});

it("标准 1：目录不存在或一份都没有时，只有旧清单", async () => {
  const dir = writeParts({});
  const versions = LEGACY.map((migration) => migration.version);

  for (const candidate of [dir, join(dir, "missing")]) {
    const migrations = await loadSqliteMigrations({ legacy: LEGACY, dir: candidate });
    expect(migrations.map((migration) => migration.version), candidate).toEqual(versions);
  }
});

it.each([
  { label: "号重复", files: [partFileName(NEXT, "alpha"), partFileName(NEXT, "beta")], wrong: /-(?:alpha|beta)\.part\.ts/u, use: NEXT + 1 },
  { label: "跳号", files: [partFileName(NEXT, "alpha"), partFileName(NEXT + 2, "beta")], wrong: /-beta\.part\.ts/u, use: NEXT + 1 },
  { label: "跟旧清单之间空了一号", files: [partFileName(NEXT + 1, "alpha")], wrong: /-alpha\.part\.ts/u, use: NEXT },
  { label: "用了旧清单最后一号", files: [partFileName(LAST, "alpha")], wrong: /-alpha\.part\.ts/u, use: NEXT },
  { label: "用了旧清单中间的号", files: [partFileName(1, "alpha")], wrong: /-alpha\.part\.ts/u, use: NEXT },
  { label: "文件名没有号", files: ["alpha.part.ts"], wrong: /alpha\.part\.ts/u, use: NEXT },
  { label: "号不足四位", files: ["12-alpha.part.ts"], wrong: /12-alpha\.part\.ts/u, use: NEXT },
  { label: "号多于四位", files: ["00012-alpha.part.ts"], wrong: /00012-alpha\.part\.ts/u, use: NEXT },
])("标准 2：$label 时加载就报错，写明文件和该用的号", async ({ files, wrong, use }) => {
  const dir = writeParts(partFiles(files));

  const message = await loadFailure(dir);

  expect(message).toMatch(wrong);
  expect(suggestsVersion(message, use, dir, files), `该写明用 ${String(use)}：${message}`).toBe(true);
});

it.each([
  { label: "没导出 part", source: "export const other = 1;\n" },
  { label: "part 不是对象", source: 'export const part = "text";\n' },
  { label: "part 没有 up", source: 'export const part = { name: "alpha" };\n' },
  { label: "part 没有 name", source: "export const part = { up() {} };\n" },
])("标准 2：$label 时加载就报错，写明是哪个文件", async ({ source }) => {
  const file = partFileName(NEXT, "alpha");

  expect(await loadFailure(writeParts({ [file]: source }))).toContain(file);
});

it("标准 6：没有小文件时的最新版本号，就是旧清单最后一版的号", () => {
  const sealed = Math.max(...SQLITE_FOLDER_MIGRATIONS.map((migration) => migration.version));

  expect(readLatestSqliteSchemaVersion(writeParts({}))).toBe(sealed);
});

it("标准 6：不指定目录时，算出来的最新版本号跟后台实际会跑的最后一版一致", () => {
  expect(readLatestSqliteSchemaVersion()).toBe(SQLITE_MIGRATIONS.at(-1)?.version);
});
