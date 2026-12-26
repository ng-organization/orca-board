// 预写用例之外的同类写法：路径和 readFileSync 绕了弯也要认得，能证明不是仓库源码的要放过。
import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";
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

/** 列 SRC 目录、用 callback 挑出文件，再逐个读。 */
function readPicked(callback: string): readonly string[] {
  return [`for (const file of readdirSync(SRC).filter(${callback})) readFileSync(join(SRC, file), "utf8");`];
}

runOrcaRuleTest({
  ruleName: "no-source-text-read-in-test",
  rule: noSourceTextReadInTestRule,
  origin: "#1191：那张单的验收标准之一就是它",
  taught: {
    noSourceTextReadInTest: [
      { inMessage: "导入被测模块调用它，断言返回值", inValid: 'import { runQueue } from "./queue.ts"; expect(runQueue()).toBe("ok");' },
      { inMessage: "把带扩展名的文件名直接写进路径", inValid: 'read("package.json"); read("a.css");' },
      { inMessage: 'endsWith(".md")', inValid: 'endsWith(".md")' },
      { inMessage: "路径从 mkdtemp、tmpdir 拼起", inValid: 'mkdtempSync(join(tmpdir(), "q-"))' },
    ],
  },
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
    bad("空数组交给别的函数去填", 'import { walk } from "./walk.ts";', "const out: string[] = [];", "walk(SRC, out);", 'for (const f of out) readFileSync(join(SRC, f), "utf8");'),
    bad("列目录后没写扩展名", 'const name = readdirSync(SRC).find((f) => f.startsWith("0017-"));', 'readFileSync(join(SRC, name ?? ""), "utf8");'),
    bad("挑的就是源码", ...readPicked('(f) => f.endsWith(".ts")')),
    bad("根目录常量是导入的，条件里写明了源码", 'import { ROOT } from "./repo-paths.ts";', 'for (const f of readdirSync(ROOT).filter((name) => name.endsWith(".ts"))) readFileSync(join(ROOT, f), "utf8");'),
    bad("根目录常量是导入的，条件是 .css 或 .tsx", 'import { ROOT } from "./repo-paths.ts";', 'const file = readdirSync(ROOT).find((name) => name.endsWith(".css") || name.endsWith(".tsx"));', 'readFileSync(join(ROOT, file ?? ""), "utf8");'),
    bad("|| 里混着源码", ...readPicked('(f) => f.endsWith(".md") || f.endsWith(".ts")')),
    bad("|| 的一边没限定扩展名", ...readPicked('(f) => f.endsWith(".md") || f.startsWith("queue")')),
    bad("取反的不算", ...readPicked('(f) => !f.endsWith(".md")')),
    bad("取反的 && 整体不算", ...readPicked('(f) => !(f.startsWith("a") && f.endsWith(".md"))')),
    bad("源码和别的扩展名并存", ...readPicked('(f) => f.endsWith(".md") && !f.endsWith(".ts")')),
    bad("只写了半截扩展名", ...readPicked('(f) => f.endsWith("s")')),
    bad("查的是别的变量", 'const other = "a.md";', ...readPicked('(f) => f !== "" && other.endsWith(".md")')),
    bad("查的是另一个成员", 'for (const e of readdirSync(SRC, { withFileTypes: true }).filter((e) => e.parentPath.endsWith(".md"))) readFileSync(join(SRC, e.name), "utf8");'),
    bad("回调里不止一个条件语句", ...readPicked('(f) => { if (f === "queue.ts") return true; return f.endsWith(".md"); }')),
    bad("some 不挑元素", 'const names = readdirSync(SRC);', 'names.some((f) => f.endsWith(".md"));', 'for (const f of names) readFileSync(join(SRC, f), "utf8");'),
    bad("挑完又换了扩展名", 'for (const f of readdirSync(SRC).filter((n) => n.endsWith(".js")).map((n) => n.replace(".js", ".ts"))) readFileSync(join(SRC, f), "utf8");'),
    bad("具名导入 default 读源码", 'import { default as fsp } from "node:fs/promises";', 'await fsp.readFile(join(SRC, "queue.ts"), "utf8");'),
    bad("withFileTypes 用 parentPath 拼路径", 'for (const e of readdirSync(SRC, { withFileTypes: true })) readFileSync(join(e.parentPath, e.name), "utf8");'),
    bad("非源码路径 replace 成源码", 'readFileSync(join(SRC, "foo.md").replace(".md", ".ts"), "utf8");'),
    bad("同时排除半截源码扩展名与限定非源码", ...readPicked('(f) => f.endsWith(".md") && !f.endsWith("s")')),
    bad("导出函数参数可能从别处传入源码", 'export function readConfig(file: string) { return readFileSync(join(SRC, file), "utf8"); }', 'readConfig("a.json");'),
  ],
  valid: [
    sample("按编号找 ADR", 'const name = readdirSync(SRC).find((f) => f.startsWith("0017-") && f.endsWith(".md"));', 'if (name !== undefined) readFileSync(join(SRC, name), "utf8");'),
    sample("filter 只留 .css，再排序、逐个读", 'const files = readdirSync(SRC).map((f) => f.trim()).filter((f) => f.endsWith(".css")).sort();', 'files.map((f) => readFileSync(join(SRC, f), "utf8"));'),
    sample("目录不在时返回空数组", 'const list = (dir: string) => { if (dir === "") return []; return readdirSync(dir).filter((f) => f.endsWith(".css")); };', 'for (const f of list(SRC)) readFileSync(join(SRC, f), "utf8");'),
    sample("临时目录里挑 .ts", 'const dir = mkdtempSync(join(tmpdir(), "q-"));', 'for (const f of readdirSync(dir).filter((name) => name.endsWith(".ts"))) readFileSync(join(dir, f), "utf8");'),
    sample("根目录常量是导入的，条件排除了源码", 'import { ROOT } from "./repo-paths.ts";', 'for (const f of readdirSync(ROOT).filter((name) => !name.endsWith(".ts"))) readFileSync(join(ROOT, f), "utf8");'),
    sample("回调写成一句 return", ...readPicked('function (f) { return f.endsWith(".md"); }')),
    sample("查的是目录项的名字", 'for (const e of readdirSync(SRC, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".md"))) readFileSync(join(SRC, e.name), "utf8");'),
    sample("|| 在旁边，扩展名仍必须成立", ...readPicked('(f) => (f.startsWith("a") || f.startsWith("b")) && f.endsWith(".md")')),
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
    sample("导入被测模块调用并断言返回值", 'import { runQueue } from "./queue.ts"; expect(runQueue()).toBe("ok");'),
    sample("不认识的函数传入临时目录路径", 'import { customPath } from "./custom-path.ts";', 'const dir = mkdtempSync(join(tmpdir(), "q-"));', 'readFileSync(join(customPath(dir), "made.ts"), "utf8");'),
    sample("it.each 全部传非源码", 'it.each([["a", "a.json"], ["b", "b.md"]])("%s", (_label, file) => { readFileSync(join(SRC, file), "utf8"); });'),
    sample("new Set 里全部是非源码", 'for (const file of new Set(["a.json", "b.md"])) readFileSync(join(SRC, file), "utf8");'),
    sample("Object.values 里全部是非源码", 'for (const file of Object.values({ a: "a.json", b: "b.md" })) readFileSync(join(SRC, file), "utf8");'),
  ],
});
