import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadMessagePartModules } from "./part-modules.node.ts";

let packageDir: string;

beforeEach(async () => {
  packageDir = await mkdtemp(join(tmpdir(), "orca-i18n-load-"));
  await mkdir(join(packageDir, "en"));
  await mkdir(join(packageDir, "zh-CN"));
});

afterEach(async () => {
  await rm(packageDir, { recursive: true, force: true });
});

it("小文件加载不了时报错，写明是哪一份，并带上原来的原因", async () => {
  await writeFile(join(packageDir, "en/healthy.part.ts"), "export const part = {};\n");
  await writeFile(join(packageDir, "zh-CN/broken.part.ts"), 'import "./missing.ts";\nexport const part = {};\n');
  expect(() => loadMessagePartModules(packageDir)).toThrow(/zh-CN\/broken\.part\.ts.*missing\.ts/su);
});

it("可用 require() 同步加载词典包入口与 part-modules.node.ts", () => {
  const requireModule = createRequire(import.meta.url);
  const nodeModules: unknown = requireModule("./part-modules.node.ts");
  expect(typeof nodeModules === "object" && nodeModules !== null && Array.isArray(Reflect.get(nodeModules, "messagePartModules"))).toBe(true);
  const entry: unknown = requireModule("./index.ts");
  const hasDictionaries =
    typeof entry === "object" &&
    entry !== null &&
    typeof Reflect.get(entry, "zhCnMessages") === "object" &&
    typeof Reflect.get(entry, "enMessages") === "object";
  expect(hasDictionaries).toBe(true);
});
