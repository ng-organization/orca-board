// 预写用例之外的同类写法：路径和 readFileSync 绕了弯也要认得，能证明不是仓库源码的要放过。
import { createRuleTester } from "../../testing/fixtures/rule-tester.ts";
import { noSourceTextReadInTestRule } from "./no-source-text-read-in-test.ts";

const HEAD = [
  'import * as fs from "node:fs";',
  'import { readFileSync, readdirSync, mkdtempSync } from "node:fs";',
  'import { tmpdir } from "node:os";',
  'import { basename, dirname, join, resolve } from "node:path";',
  'const SRC = resolve(import.meta.dirname, "..");',
].join("\n");

function sample(name: string, ...lines: readonly string[]) {
  return { name, filename: "apps/server/src/queue.wiring.test.ts", code: `${HEAD}\n${lines.join("\n")}\n` };
}

function bad(name: string, ...lines: readonly string[]) {
  return { ...sample(name, ...lines), errors: [{ messageId: "noSourceTextReadInTest" as const }] };
}

createRuleTester().run("no-source-text-read-in-test（绕弯的写法）", noSourceTextReadInTestRule, {
  invalid: [
    bad("路径从函数参数传进来", "const read = (file: string) => readFileSync(join(SRC, file), \"utf8\");", 'read("package.json"); read("queue.ts");'),
    bad("整条路径从函数参数传进来", "function read(file: string) { return readFileSync(file, \"utf8\"); }", 'read(join(SRC, "queue.ts"));'),
    bad("for-of 逐个读常量数组", 'for (const file of [join(SRC, "a.css"), join(SRC, "b.ts")]) { readFileSync(file, "utf8"); }'),
    bad("数组 map 逐个读", 'const FILES = ["a.ts", "b.ts"].map((name) => join(SRC, name));', 'FILES.forEach((file) => { readFileSync(file, "utf8"); });'),
    bad("it.each 逐个读", 'it.each([["a", "queue.ts"]])("%s", (_label, file) => { readFileSync(join(SRC, file), "utf8"); });'),
    bad("递归列目录，push 攒出列表再读",
      "function list(dir: string): string[] {",
      "  const out: string[] = [];",
      "  for (const entry of readdirSync(dir, { withFileTypes: true })) {",
      "    const full = join(dir, entry.name);",
      "    if (entry.isDirectory()) out.push(...list(full)); else out.push(full);",
      "  }",
      "  return out.sort();",
      "}",
      'for (const file of list(SRC)) readFileSync(file, "utf8");'),
    bad("别处导入的列文件函数，传的是仓库目录", 'import { listFiles } from "./list-files.ts";', 'for (const file of listFiles(SRC)) readFileSync(file, "utf8");'),
    bad("路径放在对象里", 'const PATHS = { queue: join(SRC, "queue.ts"), css: join(SRC, "a.css") };', 'readFileSync(PATHS.queue, "utf8");'),
    bad("解构出来的路径", 'const { queue } = { queue: join(SRC, "queue.ts") };', 'readFileSync(queue, "utf8");'),
    bad("先声明后赋值", 'let file = "";', 'beforeAll(() => { file = join(SRC, "queue.ts"); });', 'it("reads", () => { readFileSync(file, "utf8"); });'),
    bad("字符串相加", 'readFileSync(SRC + "/queue" + ".ts", "utf8");'),
    bad("扩展名看不出来", 'import { ext } from "./ext.ts";', "readFileSync(join(SRC, `queue.${ext}`), \"utf8\");"),
    bad("两种可能里有一种是源码", 'readFileSync(join(SRC, process.env.CI === "1" ? "a.json" : "queue.ts"), "utf8");'),
    bad("由自己的文件名换出来", 'readFileSync(import.meta.filename.replace(".test.ts", ".ts"), "utf8");'),
    bad("import.meta.resolve 给出的地址", 'readFileSync(new URL(import.meta.resolve("./queue.ts")), "utf8");'),
    bad("readFileSync 换名字存起来", "const slurp = fs.readFileSync;", 'slurp(join(SRC, "queue.ts"), "utf8");'),
    bad("从 fs 里解构", "const { readFileSync: slurp } = fs;", 'slurp(join(SRC, "queue.ts"), "utf8");'),
    bad("动态导入 fs", 'const disk = await import("node:fs/promises");', 'await disk.readFile(join(SRC, "queue.ts"), "utf8");'),
    bad("promisify 包一层", 'import { promisify } from "node:util";', "const load = promisify(fs.readFile);", 'await load(join(SRC, "queue.ts"), "utf8");'),
    bad("看不出从哪来的 readFileSync 方法", 'import { bridge } from "./bridge.ts";', 'bridge.readFileSync(join(SRC, "queue.ts"), "utf8");'),
    bad("resolve 后一段是绝对路径，前面的临时目录不算数", 'readFileSync(resolve(tmpdir(), SRC, "queue.ts"), "utf8");'),
    bad("可能的组合很多也不漏",
      `const NAMES = [${[...Array(80).keys()].map((index) => `"n${String(index)}.json"`).join(", ")}, "queue.ts"];`,
      'for (const name of NAMES) readFileSync(join(SRC, name), "utf8");'),
  ],
  valid: [
    sample("函数每次传进来的都不是源码", "const read = (file: string) => readFileSync(join(SRC, file), \"utf8\");", 'read("package.json"); read("a.css");'),
    sample("数组里都不是源码", 'for (const file of ["a.json", "b.md"]) readFileSync(join(SRC, file), "utf8");'),
    sample("临时目录由本文件的函数建好再返回",
      "function setup() { const dir = mkdtempSync(join(tmpdir(), \"q-\")); return { dir, out: join(dir, \"out.ts\") }; }",
      "const { dir, out } = setup();",
      'readFileSync(join(dir, "made.ts"), "utf8");',
      'readFileSync(out, "utf8");'),
    sample("临时目录存在对象的成员上", 'const world = { dir: "" };', 'beforeEach(() => { world.dir = mkdtempSync(join(tmpdir(), "q-")); });', 'it("reads", () => { readFileSync(join(world.dir, "made.ts"), "utf8"); });'),
    sample("列临时目录里的文件", 'const dir = mkdtempSync(join(tmpdir(), "q-"));', 'for (const name of readdirSync(dir)) readFileSync(join(dir, name), "utf8");'),
    sample("路径自己套自己也不会卡死", 'let file = mkdtempSync(join(tmpdir(), "q-"));', 'for (const part of ["a", "b"]) file = `${file}/${part}`;', 'readFileSync(`${file}.log`, "utf8");'),
    sample("只用到源码的文件名，没读它", 'export const names = [basename(join(SRC, "queue.ts")), dirname(join(SRC, "queue.ts"))];'),
  ],
});
