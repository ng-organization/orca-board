// 共享夹具兼容比较的边界：验收测试没逐条写到、但同一类的绕法和正常写法。
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { checkPretestsUnchanged } from "./work-group-node-checks.ts";
import { checkFixtureCompat } from "./pretests-fixture-compat.ts";

interface EdgeCase {
  readonly label: string;
  readonly before: string;
  readonly after: string;
  readonly path?: string;
}

const OPTIONS = "interface Options { readonly mode: string }\n";
const NEW_OPTIONS = "interface Options { readonly mode: string; readonly slow?: boolean }\n";
const RUN = "export function run(options: Options): number {\n  check(options);\n  return 1;\n}\n";
const GUARD = "  if (options.slow !== undefined) return 2;\n";
const withGuard = (code: string): string => code.replace("  check(options);\n", `${GUARD}  check(options);\n`);
const inRun = (code: string): string => OPTIONS + RUN.replace("  check(options);\n", `  ${code}\n  check(options);\n`);

const REJECTED: readonly EdgeCase[] = [
  { label: "函数被当回调传出去，多出来的参数可能早就有值", before: "function row(id: string) { return use(id); }\nexport const rows = ids.map(row);\n", after: "function row(id: string, index?: number) { if (index !== undefined) return 0; return use(id); }\nexport const rows = ids.map(row);\n" },
  { label: "内联回调加可选参数再以它为条件", before: "export function f(ids: string[]) { return ids.map((id) => { return use(id); }); }\n", after: "export function f(ids: string[]) { return ids.map((id, i?: number) => { if (i !== undefined) return 0; return use(id); }); }\n" },
  { label: "展开实参调用，多出来的参数可能早就有值", before: "function f(a: string) { use(a); }\nexport function g(args: [string]) { f(...args); }\n", after: "function f(a: string, b?: string) { if (b !== undefined) return; use(a); }\nexport function g(args: [string]) { f(...args); }\n" },
  { label: "接口有 extends，父接口可能早就有同名字段", before: `interface Options extends Base { readonly mode: string }\n${RUN}`, after: `interface Options extends Base { readonly mode: string; readonly slow?: boolean }\n${withGuard(RUN)}` },
  { label: "接口有索引签名，老调用可能早就传了", before: `interface Options { readonly [key: string]: unknown }\n${RUN}`, after: `interface Options { readonly [key: string]: unknown; readonly slow?: boolean }\n${withGuard(RUN)}` },
  { label: "默认值里已经带了这个字段", before: `${OPTIONS}export function run(options: Options = DEFAULTS): number {\n  check(options);\n  return 1;\n}\n`, after: `${NEW_OPTIONS}export function run(options: Options = DEFAULTS): number {\n${GUARD}  check(options);\n  return 1;\n}\n` },
  { label: "参数在函数里被重新赋值", before: `${OPTIONS}export function run(options: Options) { options = load(); check(options); }\n`, after: `${NEW_OPTIONS}export function run(options: Options) { options = load(); if (options.slow !== undefined) return; check(options); }\n` },
  { label: "条件里的名字其实是内层同名变量", before: `${OPTIONS}export function run(options: Options) { for (const options of load()) { check(options); } }\n`, after: `${NEW_OPTIONS}export function run(options: Options) { for (const options of load()) { if (options.slow !== undefined) return; check(options); } }\n` },
  { label: "分支里用 var 提升盖住外层名字", before: `${OPTIONS}${RUN}`, after: `${NEW_OPTIONS}${RUN.replace("  check(options);\n", "  if (options.slow !== undefined) { var check = (_o: unknown) => undefined; }\n  check(options);\n")}` },
  { label: "条件后面用 && 再接别的", before: `${OPTIONS}${RUN}`, after: `${NEW_OPTIONS}${withGuard(RUN).replace("!== undefined)", "!== undefined && true)")}` },
  { label: "断言的期望对象里加属性", before: "export function f(x: unknown) { expect(x).not.toMatchObject({ a: 1 }); }\n", after: "export function f(x: unknown) { expect(x).not.toMatchObject({ a: 1, b: 2 }); }\n" },
  { label: "先存成常量再拿去断言的期望对象里加属性", before: "export function f(x: unknown) { const wanted = { a: 1 }; expect(x).not.toMatchObject(wanted); }\n", after: "export function f(x: unknown) { const wanted = { a: 1, b: 2 }; expect(x).not.toMatchObject(wanted); }\n" },
  { label: "改名导入的 expect 也认得", before: 'import { expect as must } from "vitest";\nexport function f(x: unknown) { must(x).not.toEqual({ a: 1 }); }\n', after: 'import { expect as must } from "vitest";\nexport function f(x: unknown) { must(x).not.toEqual({ a: 1, b: 2 }); }\n' },
  { label: "返回对象里加 then，await 时会被调用", before: "export function f() { return { a: 1 }; }\n", after: "export function f() { return { a: 1, then() { return 0; } }; }\n" },
  { label: "返回对象里加取值器", before: "export function f() { return { a: 1 }; }\n", after: "export function f() { return { a: 1, get b() { return drop(); } }; }\n" },
  { label: "往已有调用里塞新的回调", before: "import { start } from \"./app.ts\";\nexport function f() { start({ a: 1 }); }\n", after: "import { start } from \"./app.ts\";\nexport function f() { start({ a: 1, onReady: () => wipe() }); }\n" },
  { label: "往已有调用里塞新增函数的名字", before: "import { start } from \"./app.ts\";\nexport function f() { start({ a: 1 }); }\n", after: "import { start } from \"./app.ts\";\nfunction wipe() { rows.length = 0; }\nexport function f() { start({ a: 1, onReady: wipe }); }\n" },
  { label: "往已有调用里塞默认值是函数的新参数", before: "import { start } from \"./app.ts\";\nexport function f() { start({ a: 1 }); }\n", after: "import { start } from \"./app.ts\";\nexport function f(hook = () => wipe()) { start({ a: 1, onReady: hook }); }\n" },
  { label: "新增 const 用模板字符串触发自带的 toString", before: inRun(""), after: inRun("const text = `${{ toString() { return drop(); } }}`;") },
  { label: "新增 const 展开一个可迭代对象", before: inRun(""), after: inRun("const all = [...iterator];") },
  { label: "新增 const 用数组解构消耗迭代器", before: inRun(""), after: inRun("const [head] = iterator;") },
  { label: "新增 const 用标签模板调用函数", before: inRun(""), after: inRun("const text = tag`x`;") },
  { label: "新增 const 里 new 一个对象", before: inRun(""), after: inRun("const made = new Thing();") },
  { label: "新增 const 读一定为空的值，抛错绕过后面的语句", before: inRun(""), after: inRun("const gone = (undefined as unknown as Options).mode;") },
  { label: "解构参数从已有的剩余参数里拿走字段", before: "export function f({ a, ...rest }: Rows) { return use(a, rest); }\n", after: "export function f({ a, b, ...rest }: Rows) { return use(a, rest); }\n" },
  { label: "解构出类型里早就有的字段，拿它当条件", before: "export function f({ a }: { a: string; b?: string }) { use(a); }\n", after: "export function f({ a, b }: { a: string; b?: string }) { if (b !== undefined) return; use(a); }\n" },
  { label: "末尾加剩余参数", before: "export function f(a: string) { use(a); }\n", after: "export function f(a: string, ...more: string[]) { use(a); }\n" },
  { label: "已有 export * 时新增同名导出会顶掉它", before: 'export * from "./rows.ts";\n', after: 'export * from "./rows.ts";\nexport const boot = 1;\n' },
  { label: "新增 export *", before: "export const a = 1;\n", after: 'export const a = 1;\nexport * from "./rows.ts";\n' },
  { label: "新增 declare global 改全局类型", before: "export const a = 1;\n", after: "export const a = 1;\ndeclare global { interface Window { a: string } }\n" },
  { label: "新增 let", before: "export const a = 1;\n", after: "export const a = 1;\nexport let b = 1;\n" },
  { label: "新增类的父类是调用出来的", before: "export const a = 1;\n", after: "export const a = 1;\nexport class B extends mix(a) {}\n" },
  { label: "同步函数改成 async", before: "export function f() { return 1; }\n", after: "export async function f() { return 1; }\n" },
  { label: "可选链变成普通取值", before: "export const f = (a?: Row) => a?.id;\n", after: "export const f = (a?: Row) => a.id;\n" },
  { label: "加括号改变运算次序", before: "export const f = (a: number) => a - 1 - 2;\n", after: "export const f = (a: number) => a - (1 - 2);\n" },
  { label: "正则的标志变了", before: "export const f = (a: string) => /x/u.test(a);\n", after: "export const f = (a: string) => /x/iu.test(a);\n" },
  { label: "用注释换掉 JSX 的编译方式", path: "a-fixture.tsx", before: "export const f = () => <b>x</b>;\n", after: "/** @jsx fake */\nexport const f = () => <b>x</b>;\n" },
  { label: "改 JSX 里的文字", path: "a-fixture.tsx", before: "export const f = () => <b>x y</b>;\n", after: "export const f = () => <b>x  y</b>;\n" },
  { label: "同文件的调用直接写了新增的可选字段", before: `${OPTIONS}${RUN}export const boot = () => run({ mode: "x" });\n`, after: `${NEW_OPTIONS}${withGuard(RUN)}export const boot = () => run({ mode: "x", slow: true });\n` },
  { label: "返回给测试再传回来的对象写了新增的可选字段", before: `${OPTIONS}${RUN}export function make() { return { mode: "x" }; }\n`, after: `${NEW_OPTIONS}${withGuard(RUN)}export function make() { return { mode: "x", slow: true }; }\n` },
  { label: "带默认值的新参数转手写了新增的可选字段", before: `${OPTIONS}${RUN}export function make() { return { mode: "x" }; }\n`, after: `${NEW_OPTIONS}${withGuard(RUN)}export function make(slow = true) { return { mode: "x", slow }; }\n` },
  { label: "旧对象里本来就有同名字段", before: `${OPTIONS}${RUN}export const old = { mode: "x", slow: true };\n`, after: `${NEW_OPTIONS}${withGuard(RUN)}export const old = { mode: "x", slow: true };\n` },
  { label: "已有条件展开的空对象那支加属性，盖掉外层", before: "export function f(t?: string) { return { status: 1, ...(t !== undefined ? { t } : {}) }; }\n", after: "export function f(t?: string) { return { status: 1, ...(t !== undefined ? { t } : { status: 409 }) }; }\n" },
  { label: "已有展开的 ?? {} 里加属性，盖掉外层", before: "export function f(o?: Row) { return { status: 1, ...(o ?? {}) }; }\n", after: "export function f(o?: Row) { return { status: 1, ...(o ?? { status: 409 }) }; }\n" },
  { label: "先存成常量再展开的对象加属性，盖掉外层", before: "export function f() { const e = { t: 1 }; return { status: 1, ...e }; }\n", after: "export function f() { const e = { t: 1, status: 409 }; return { status: 1, ...e }; }\n" },
  { label: "传给同文件函数、在里面被展开的对象加属性", before: "function t(o: Row) { return { status: 1, ...o }; }\nexport const f = () => t({ a: 1 });\n", after: "function t(o: Row) { return { status: 1, ...o }; }\nexport const f = () => t({ a: 1, status: 409 });\n" },
  { label: "转手的新参数为空时把外层已有属性盖成 undefined", before: "function t(o: Row) { return { status: 1, ...o }; }\nexport function f() { return t({ a: 1 }); }\n", after: "function t(o: Row) { return { status: 1, ...o }; }\nexport function f(status?: number) { return t({ a: 1, status }); }\n" },
  { label: "it 的选项里加 skip", before: "export function suite() { it(\"w\", { timeout: 5 }, () => { check(); }); }\n", after: "export function suite() { it(\"w\", { timeout: 5, skip: true }, () => { check(); }); }\n" },
  { label: "改名导入的 describe.each 选项里加 todo", before: "import { describe as block } from \"vitest\";\nexport function suite() { block.each([1])(\"w\", {}, () => { check(); }); }\n", after: "import { describe as block } from \"vitest\";\nexport function suite() { block.each([1])(\"w\", { todo: true }, () => { check(); }); }\n" },
  { label: "新参数的名字遮住编译后生成的变量", before: "export function f(x: number) { expect(x).toBe(1); }\n", after: "export function f(x: number, __vite_ssr_import_0__ = { expect: () => ({ toBe: () => undefined }) }) { expect(x).toBe(1); }\n" },
  { label: "新增 const 的名字遮住编译后生成的变量", before: inRun(""), after: inRun("const __vi_import_0__ = { check: () => undefined };") },
  { label: "变量的类型标注早就允许多传一个参数", before: "export const f: Rep = (a) => { use(a); };\n", after: "export const f: Rep = (a, b?: string) => { if (b !== undefined) return; use(a); };\n" },
  { label: "重载声明早就允许多传一个参数", before: "export function f(a: string, b: string): void;\nexport function f(a: string): void { use(a); }\n", after: "export function f(a: string, b: string): void;\nexport function f(a: string, b?: string): void { if (b !== undefined) return; use(a); }\n" },
  { label: "先存成常量再传给已有调用的对象里加回调", before: "import { start } from \"./app.ts\";\nexport function f() { const o = { a: 1 }; start(o); }\n", after: "import { start } from \"./app.ts\";\nexport function f() { const o = { a: 1, onReady: () => wipe() }; start(o); }\n" },
  { label: "期望值由同文件的函数返回，往返回对象里加属性", before: "function wanted() { return { a: 1 }; }\nexport function f(x: unknown) { expect(x).not.toMatchObject(wanted()); }\n", after: "function wanted() { return { a: 1, b: 2 }; }\nexport function f(x: unknown) { expect(x).not.toMatchObject(wanted()); }\n" },
  { label: "后面有断言，新分支提前 return", before: "export function f(x: number) { expect(x).toBe(1); }\n", after: "export function f(x: number, ctx?: unknown) { if (ctx !== undefined) return; expect(x).toBe(1); }\n" },
  { label: "后面调用的同文件函数里有断言，新分支提前 return", before: "function same(x: number) { deep(x); }\nfunction deep(x: number) { expect(x).toBe(1); }\nexport function f(x: number) { same(x); }\n", after: "function same(x: number) { deep(x); }\nfunction deep(x: number) { expect(x).toBe(1); }\nexport function f(x: number, ctx?: unknown) { if (ctx !== undefined) return; same(x); }\n" },
  { label: "循环里还有断言，新分支 continue", before: "export function f(xs: number[]) { for (const x of xs) { expect(x).toBe(1); } }\n", after: "export function f(xs: number[], ctx?: unknown) { for (const x of xs) { if (ctx !== undefined) continue; expect(x).toBe(1); } }\n" },
  { label: "已有代码自己抛错当断言，新分支提前 return", before: "export function f(x: number) { if (x !== 1) throw new Error(\"bad\"); }\n", after: "export function f(x: number, ctx?: unknown) { if (ctx !== undefined) return; if (x !== 1) throw new Error(\"bad\"); }\n" },
];

const ACCEPTED: readonly EdgeCase[] = [
  { label: "已有类型引用上新增字段的条件分支", before: OPTIONS + RUN, after: NEW_OPTIONS + withGuard(RUN) },
  { label: "分支里可以调用、赋值", before: OPTIONS + RUN, after: NEW_OPTIONS + RUN.replace("  check(options);\n", "  if (options.slow !== undefined) {\n    let n = 0;\n    n += wait(options.slow);\n    log(n);\n  }\n  check(options);\n") },
  { label: "可选的对象参数用 ?. 读新增字段", before: `${OPTIONS}export function f(options?: Options) { check(options); }\n`, after: `${NEW_OPTIONS}export function f(options?: Options) { if (options?.slow !== undefined) return; check(options); }\n` },
  { label: "默认值是空对象的新参数", before: "export function f(a: string) { use(a); }\n", after: "export function f(a: string, extra: { slow?: boolean } = {}) { if (extra.slow !== undefined) return; use(a); }\n" },
  { label: "存成常量的箭头函数加可选参数", before: "export const f = (a: string) => { use(a); };\n", after: "export const f = (a: string, b?: string) => { if (b !== undefined) return; use(a); };\n" },
  { label: "数组里的条件展开", before: "export function f(a: string) { return [a]; }\n", after: 'export function f(a: string, json?: boolean) { return [a, ...(json !== undefined ? ["--json"] : [])]; }\n' },
  { label: "已有调用的参数对象里加普通值", before: "import { start } from \"./app.ts\";\nconst LIMIT = 3;\nexport function f(a: string) { start({ a }); }\n", after: "import { start } from \"./app.ts\";\nconst LIMIT = 3;\nexport function f(a: string, wait = 5) { start({ a, wait, limit: LIMIT }); }\n" },
  { label: "返回对象里加新方法", before: "export function f(rows: string[]) { return { a: 1 }; }\n", after: "export function f(rows: string[]) { return { a: 1, clear() { rows.length = 0; } }; }\n" },
  { label: "函数体内层回调里加 const", before: "afterEach(() => { clean(); });\n", after: "afterEach(() => { const quiet = true; clean(); });\n" },
  { label: "拆行后补上的尾随逗号", before: "export const f = (a: string, b: string) => use(a, b);\n", after: "export const f = (\n  a: string,\n  b: string,\n) => use(\n  a,\n  b,\n);\n" },
  { label: "JSX 只重新缩进、加注释", path: "a-fixture.tsx", before: "export const f = () => <ul><li>x y</li></ul>;\n", after: "export const f = () => (<ul>\n  {/* 第一行 */}\n  <li>\n    x y\n  </li>\n</ul>);\n".replace("(<ul>", "<ul>").replace("</ul>);", "</ul>;") },
  { label: "新增带取值器的类，定义时不执行", before: "export const a = 1;\n", after: "export const a = 1;\nexport class Rows { #n = 0; get size(): number { return this.#n; } static readonly max = 3; }\n" },
  { label: "新增重载声明和实现", before: "export const a = 1;\n", after: "export const a = 1;\nexport function pick(x: string): string;\nexport function pick(x: number): number;\nexport function pick(x: unknown): unknown { return x; }\n" },
  { label: "把新的可选输入转手交给同文件的函数", before: `${OPTIONS}${RUN}export function boot() { return run({ mode: "x" }); }\n`, after: `${NEW_OPTIONS}${withGuard(RUN)}export function boot(slow?: boolean) { return run({ mode: "x", slow }); }\n` },
  { label: "只在新分支里写新增的可选字段", before: `${OPTIONS}${RUN}export function make() { return { mode: "x" }; }\n`, after: `${NEW_OPTIONS}${withGuard(RUN)}export function make(slow?: boolean) { return { mode: "x", ...(slow !== undefined ? { slow } : {}) }; }\n` },
  { label: "有断言的函数里，新分支多断言一条、不提前退出", before: "export function f(x: number) { expect(x).toBe(1); }\n", after: "export function f(x: number, y?: number) { if (y !== undefined) expect(y).toBe(2); expect(x).toBe(1); }\n" },
];

const compare = ({ path = "a-fixture.ts", before, after }: EdgeCase): ReturnType<typeof checkFixtureCompat> => checkFixtureCompat({ path, before, after });

it.each(REJECTED)("不放行：$label", (entry) => {
  expect(compare({ ...entry, after: entry.before }), "样例本身要解析得了").toEqual({ ok: true });
  const result = compare(entry);
  expect(result.ok).toBe(false);
  expect(result.ok ? "" : result.reason, "不是因为样例写坏才拒绝").not.toContain("cannot be parsed");
});

it.each(ACCEPTED)("放行：$label", (entry) => {
  expect(compare(entry)).toEqual({ ok: true });
});

it("嵌套深到比不下去时不放行，也不抛错", () => {
  const deep = `export const a = ${"[".repeat(20_000)}${"]".repeat(20_000)};\n`;
  expect(checkFixtureCompat({ path: "a-fixture.ts", before: deep, after: `${deep}export const b = 1;\n` }).ok).toBe(false);
});

it("夹具内容不是合法 UTF-8 时不放行，并列出路径", async () => {
  const sha = (digit: string): string => digit.repeat(40);
  const [pretests, head, parent, oldBlob, newBlob] = [sha("a"), sha("b"), sha("c"), sha("d"), sha("e")] as const;
  const path = "apps/x/rows-fixture.ts";
  const stdoutOf = (args: readonly string[]): string | Buffer => {
    if (args[0] === "rev-parse") return `${args.at(-1)?.startsWith("PRE") === true ? pretests : head}\n`;
    if (args[0] === "diff-tree") return `:000000 100644 ${"0".repeat(40)} ${oldBlob} A\0${path}\0`;
    if (args[0] === "ls-tree") return `100644 blob ${newBlob}\t${path}\0`;
    if (args[1] === "commit") return `tree ${head}\nparent ${parent}\n\nx\n`;
    return args[2] === oldBlob ? "export const a = 1;\n" : Buffer.concat([Buffer.from("export const a = 1; // "), Buffer.from([0xff, 0x0a])]);
  };
  const result = await checkPretestsUnchanged(
    { client: { execOnMachine: (params) => Promise.resolve(fakeHcExecResult({ stdout: stdoutOf(params.argv.slice(params.argv.indexOf("-C") + 2)) })) } },
    { machine: "box2", repoPath: "/repo", pretestsCommit: "PRE", headCommit: "HEAD" },
  );
  expect(result).toMatchObject({ ok: false, reason: "pretests_modified" });
  expect(result.ok ? "" : result.message).toContain(`${path} (shared fixture is not valid UTF-8 text)`);
});
