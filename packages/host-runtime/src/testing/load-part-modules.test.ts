// 验收测试：按文件名约定找小文件（`*.part.ts`）的 loadPartModules(dir)。
// 标准 2：按相对路径（用 `/`）排序，依次加载。
// 标准 6：测试文件、夹具不会被当成小文件加载；筛选跟发版包 tools/release/packaging/staging.ts 一致。
// loadPartModules 一律经运行时属性读取：功能未写时测试跑不过，但能过类型检查与 lint，补齐后无需改动。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import * as hostRuntime from "../index.ts";

const LoadedPartsSchema = z.array(z.object({ file: z.string(), module: z.unknown() }));
type LoadedParts = z.infer<typeof LoadedPartsSchema>;

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function isLoader(value: unknown): value is (dir: string) => Promise<unknown> {
  return typeof value === "function";
}

async function loadPartModules(dir: string): Promise<LoadedParts> {
  const loader: unknown = Reflect.get(hostRuntime, "loadPartModules");
  if (!isLoader(loader)) throw new Error("@orca-board/host-runtime 没有导出 loadPartModules");
  return LoadedPartsSchema.parse(await loader(dir));
}

async function makePartsDir(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orca-hr-parts-"));
  tempDirs.push(root);
  // 上级目录故意叫 testing：只看相对路径，仓库或安装目录放在哪不该影响结果。
  const dir = join(root, "testing", "parts");
  await mkdir(dir, { recursive: true });
  for (const [file, source] of Object.entries(files)) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), source, "utf8");
  }
  return dir;
}

function partSource(name: string): string {
  return `const name: string = ${JSON.stringify(name)};\nexport const part = { name };\n`;
}

it("标准 2：找出各层的 *.part.ts，按相对路径排序，连同加载好的模块一起返回", async () => {
  const dir = await makePartsDir({
    "c/deep/x.part.ts": partSource("x"),
    "b.part.ts": partSource("b"),
    "a/z.part.ts": partSource("z"),
    "a-b.part.ts": partSource("a-b"),
  });

  const loaded = await loadPartModules(dir);

  expect(loaded.map((entry) => entry.file)).toEqual(["a-b.part.ts", "a/z.part.ts", "b.part.ts", "c/deep/x.part.ts"]);
  expect(loaded.map((entry) => entry.module)).toEqual([
    expect.objectContaining({ part: { name: "a-b" } }),
    expect.objectContaining({ part: { name: "z" } }),
    expect.objectContaining({ part: { name: "b" } }),
    expect.objectContaining({ part: { name: "x" } }),
  ]);
});

it("标准 6：测试文件、夹具、测试辅助文件和发版包不带的目录都不加载，普通源码也不算小文件", async () => {
  // 每份都是一加载就报错：混进来的不光会多出一条，还会让整次加载失败。
  const mustNotLoad = `throw new Error("不该被加载：" + import.meta.url);\n`;
  const ignored = [
    "real.part.test.ts", "real.test.part.ts", "real.part.integration.test.ts",
    "real-test-fixture.part.ts", "real.part-test-fixture.ts",
    "real.integration-helper.part.ts", "real.e2e-helper.part.ts",
    "testing/fake.part.ts", "group/testing/deep/fake.part.ts",
    "node_modules/some-package/fake.part.ts", "dist/fake.part.ts", "coverage/fake.part.ts",
    "plain-service.ts", "notes.part.md",
  ];
  const dir = await makePartsDir({
    "real.part.ts": partSource("real"),
    ...Object.fromEntries(ignored.map((file) => [file, mustNotLoad])),
  });

  expect((await loadPartModules(dir)).map((entry) => entry.file)).toEqual(["real.part.ts"]);
});

it("标准 7：目录在、一份小文件都没有时返回空列表；目录不存在就报错，写明是哪个目录", async () => {
  const dir = await makePartsDir({ "plain-service.ts": "export {};\n" });
  expect(await loadPartModules(dir)).toEqual([]);

  const missing = join(dir, "no-such-dir");
  await expect(loadPartModules(missing)).rejects.toThrow("no-such-dir");
});
