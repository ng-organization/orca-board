// 验收测试：readLatestSqliteSchemaVersion(migrationsDir?) 只看迁移文件夹里的文件名取最大号。
// 标准 6：最新版本号不再手写，从文件算；一份都没有时是旧清单封住时的号。
// 新函数经运行时属性读取：功能未写时测试跑不过，但能过类型检查与 lint，补齐后无需改动。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import * as hostRuntime from "../index.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function isReader(value: unknown): value is (migrationsDir: string) => unknown {
  return typeof value === "function";
}

function readLatest(migrationsDir: string): number {
  const read: unknown = Reflect.get(hostRuntime, "readLatestSqliteSchemaVersion");
  if (!isReader(read)) throw new Error("@orca-board/host-runtime 没有导出 readLatestSqliteSchemaVersion");
  return z.number().int().positive().parse(read(migrationsDir));
}

/** 内容故意写成不能执行的：只该看文件名。 */
function makeDir(files: readonly string[]): string {
  const root = mkdtempSync(join(tmpdir(), "orca-latest-schema-"));
  roots.push(root);
  const dir = join(root, "migrations");
  mkdirSync(dir);
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), "这不是能执行的代码\n", "utf8");
  }
  return dir;
}

function named(version: number, rest: string): string {
  return `${String(version).padStart(4, "0")}-${rest}`;
}

it("标准 6：目录里一份都没有，或目录不存在，都返回旧清单封住时的号", () => {
  const empty = makeDir([]);

  expect(readLatest(empty)).toBe(19);
  expect(readLatest(join(empty, "missing"))).toBe(19);
});

it("标准 6：看文件名取最大号，不加载内容", () => {
  const sealed = readLatest(makeDir([]));

  expect(readLatest(makeDir([named(sealed + 1, "a.part.ts"), named(sealed + 3, "c.part.ts"), named(sealed + 2, "b.part.ts")]))).toBe(sealed + 3);
});

it("标准 6：测试、夹具、子文件夹和别的文件不算数", () => {
  const sealed = readLatest(makeDir([]));
  const ignored = [
    "a.part.test.ts", "b.test.part.ts", "c-test-fixture.part.ts", "d.integration-helper.part.ts", "e.e2e-helper.part.ts", "notes.md", "f.ts",
  ].map((rest) => named(sealed + 50, rest));
  const malformed = ["99-short.part.ts", "bad-9999.part.ts"];
  const nested = ["testing", "nested"].map((folder) => `${folder}/${named(sealed + 60, "g.part.ts")}`);

  expect(readLatest(makeDir([named(sealed + 1, "real.part.ts"), ...ignored, ...malformed, ...nested]))).toBe(sealed + 1);
});
