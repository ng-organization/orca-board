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
const RUN = "export function run(options: Options) {\n  return { mode: options.mode };\n}\n";
/** 在 run 的返回对象末尾加上以新增字段为条件的展开。 */
const withSpread = (code: string): string => code.replace(" };\n}\n", ", ...(options.slow !== undefined ? { late: 1 } : {}) };\n}\n");

const REJECTED: readonly EdgeCase[] = [
  { label: "函数被当回调传出去，多出来的参数可能早就有值", before: "function row(id: string) { return { id }; }\nexport const rows = ids.map(row);\n", after: "function row(id: string, index?: number) { return { id, ...(index !== undefined ? { id: 0 } : {}) }; }\nexport const rows = ids.map(row);\n" },
  { label: "内联回调加可选参数再以它为条件", before: "export function f(ids: string[]) { return ids.map((id) => ({ id })); }\n", after: "export function f(ids: string[]) { return ids.map((id, i?: number) => ({ id, ...(i !== undefined ? { id: 0 } : {}) })); }\n" },
  { label: "展开实参调用，多出来的参数可能早就有值", before: "function f(a: string) { return { a }; }\nexport function g(args: [string]) { return f(...args); }\n", after: "function f(a: string, b?: string) { return { a, ...(b !== undefined ? { a: b } : {}) }; }\nexport function g(args: [string]) { return f(...args); }\n" },
  { label: "变量的类型标注早就允许多传一个参数", before: "export const f: Rep = (a) => ({ a });\n", after: "export const f: Rep = (a, b?: string) => ({ a, ...(b !== undefined ? { a: b } : {}) });\n" },
  { label: "重载声明早就允许多传一个参数", before: "export function f(a: string, b: string): object;\nexport function f(a: string): object { return { a }; }\n", after: "export function f(a: string, b: string): object;\nexport function f(a: string, b?: string): object { return { a, ...(b !== undefined ? { a: b } : {}) }; }\n" },
  { label: "接口有 extends，父接口可能早就有同名字段", before: `interface Options extends Base { readonly mode: string }\n${RUN}`, after: `interface Options extends Base { readonly mode: string; readonly slow?: boolean }\n${withSpread(RUN)}` },
  { label: "接口有索引签名，老调用可能早就传了", before: `interface Options { readonly [key: string]: unknown }\n${RUN}`, after: `interface Options { readonly [key: string]: unknown; readonly slow?: boolean }\n${withSpread(RUN)}` },
  { label: "已有参数的默认值看不出带没带这个字段", before: OPTIONS + RUN.replace("options: Options", "options: Options = DEFAULTS"), after: NEW_OPTIONS + withSpread(RUN).replace("options: Options", "options: Options = DEFAULTS") },
  { label: "已有参数的默认值里早就写了这个字段", before: OPTIONS + RUN.replace("options: Options", "options: Options = { mode: \"x\", slow: true }"), after: NEW_OPTIONS + withSpread(RUN).replace("options: Options", "options: Options = { mode: \"x\", slow: true }") },
  { label: "参数在函数里被重新赋值", before: OPTIONS + RUN.replace("  return", "  options = load();\n  return"), after: NEW_OPTIONS + withSpread(RUN).replace("  return", "  options = load();\n  return") },
  { label: "条件里的名字其实是内层同名变量", before: OPTIONS + RUN.replace("  return", "  for (const options of load()) return"), after: NEW_OPTIONS + withSpread(RUN).replace("  return", "  for (const options of load()) return") },
  { label: "条件后面用 && 再接别的", before: OPTIONS + RUN, after: NEW_OPTIONS + withSpread(RUN).replace("!== undefined", "!== undefined && true") },
  { label: "解构出类型里早就有的字段，拿它当条件", before: "export function f({ a }: { a: string; b?: string }) { return { a }; }\n", after: "export function f({ a, b }: { a: string; b?: string }) { return { a, ...(b !== undefined ? { a: b } : {}) }; }\n" },
  { label: "旧对象里本来就有同名字段", before: `${OPTIONS}${RUN}export const old = { mode: "x", slow: true };\n`, after: `${NEW_OPTIONS}${withSpread(RUN)}export const old = { mode: "x", slow: true };\n` },
  { label: "旧代码给同名字段赋过值", before: `${OPTIONS}${RUN}export function tune(row: Row) { row.slow = true; }\n`, after: `${NEW_OPTIONS}${withSpread(RUN)}export function tune(row: Row) { row.slow = true; }\n` },
  { label: "同文件的旧调用补写新增的可选字段", before: `${OPTIONS}${RUN}export const boot = () => run({ mode: "x" });\n`, after: `${NEW_OPTIONS}${withSpread(RUN)}export const boot = () => run({ mode: "x", slow: true });\n` },
  { label: "以默认值是空对象的新参数的字段为条件", before: "export function f(a: string) { return { a }; }\n", after: "export function f(a: string, extra: { slow?: boolean } = {}) { return { a, ...(extra.slow !== undefined ? { a: 1 } : {}) }; }\n" },
  { label: "条件展开写在函数调用的实参表里", before: "export function f(a: string) { return call(a); }\n", after: "export function f(a: string, b?: string) { return call(a, ...(b !== undefined ? [b] : [])); }\n" },
  { label: "条件展开写在已有参数的默认值里", before: "export function f(a: string, o = { b: 1 }) { return o; }\n", after: "export function f(a: string, o = { b: 1, ...(c !== undefined ? { b: 2 } : {}) }, c?: string) { return o; }\n" },
  { label: "数组里无条件多一个元素", before: "export function f(a: string) { return [a]; }\n", after: "export function f(a: string) { return [a, 1]; }\n" },
  { label: "已有条件展开的空对象那支加属性，盖掉外层", before: "export function f(t?: string) { return { status: 1, ...(t !== undefined ? { t } : {}) }; }\n", after: "export function f(t?: string) { return { status: 1, ...(t !== undefined ? { t } : { status: 409 }) }; }\n" },
  { label: "已有语句前插入新语句（if、const 都算）", before: OPTIONS + RUN, after: NEW_OPTIONS + RUN.replace("  return", "  if (options.slow !== undefined) log();\n  return") },
  { label: "it 的选项里加 skip", before: "export function suite() { it(\"w\", { timeout: 5 }, () => { check(); }); }\n", after: "export function suite() { it(\"w\", { timeout: 5, skip: true }, () => { check(); }); }\n" },
  { label: "新参数的名字遮住编译后生成的变量", before: "export function f(x: number) { expect(x).toBe(1); }\n", after: "export function f(x: number, __vite_ssr_import_0__ = { expect: () => ({ toBe: () => undefined }) }) { expect(x).toBe(1); }\n" },
  { label: "新参数的名字遮住 JSX 编译后生成的变量", before: "export const f = () => 1;\n", after: "export const f = (_jsx = () => null) => 1;\n" },
  { label: "新增常量用模板字符串触发自带的 toString", before: "export const a = 1;\n", after: "export const a = 1;\nexport const text = `${{ toString() { return drop(); } }}`;\n" },
  { label: "新增常量展开一个可迭代对象", before: "export const a = 1;\n", after: "export const a = 1;\nexport const all = [...iterator];\n" },
  { label: "新增常量用数组解构消耗迭代器", before: "export const a = 1;\n", after: "export const a = 1;\nexport const [head] = iterator;\n" },
  { label: "新增常量用标签模板调用函数", before: "export const a = 1;\n", after: "export const a = 1;\nexport const text = tag`x`;\n" },
  { label: "新增常量里 new 一个对象", before: "export const a = 1;\n", after: "export const a = 1;\nexport const made = new Thing();\n" },
  { label: "新参数的默认值读一定为空的值，抛错绕过函数体", before: "export function f(a: string) { use(a); }\n", after: "export function f(a: string, b = (undefined as unknown as Row).id) { use(a); }\n" },
  { label: "解构参数从已有的剩余参数里拿走字段", before: "export function f({ a, ...rest }: Rows) { return use(a, rest); }\n", after: "export function f({ a, b, ...rest }: Rows) { return use(a, rest); }\n" },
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
];

const ACCEPTED: readonly EdgeCase[] = [
  { label: "以已有类型引用上新增的可选字段为条件", before: OPTIONS + RUN, after: NEW_OPTIONS + withSpread(RUN) },
  { label: "可选的对象参数用 ?. 读新增字段", before: OPTIONS + RUN.replace("options:", "options?:").replace("options.mode", "1"), after: NEW_OPTIONS + withSpread(RUN).replace("options:", "options?:").replace("options.mode", "1").replace("options.slow", "options?.slow") },
  { label: "已有参数的默认值写明了不带这个字段", before: OPTIONS + RUN.replace("options: Options", "options: Options = { mode: \"x\" }"), after: NEW_OPTIONS + withSpread(RUN).replace("options: Options", "options: Options = { mode: \"x\" }") },
  { label: "条件成立那支里可以调用", before: OPTIONS + RUN, after: NEW_OPTIONS + withSpread(RUN).replace("{ late: 1 }", "{ late: wait(options.slow) }") },
  { label: "存成常量的箭头函数加可选参数", before: "export const f = (a: string) => ({ a });\n", after: "export const f = (a: string, b?: string) => ({ a, ...(b !== undefined ? { b } : {}) });\n" },
  { label: "数组里的条件展开", before: "export function f(a: string) { return [a]; }\n", after: 'export function f(a: string, json?: boolean) { return [a, ...(json !== undefined ? ["--json"] : [])]; }\n' },
  { label: "本次新增的函数和常量写新增的可选字段", before: OPTIONS + RUN, after: `${NEW_OPTIONS}${withSpread(RUN)}export const SLOW: Options = { mode: "x", slow: true };\nexport function runSlow() { return run({ mode: "x", slow: true }); }\n` },
  { label: "把新的可选参数一路转手下去", before: `${OPTIONS}${RUN}export function boot() { return run({ mode: "x" }); }\n`, after: `${NEW_OPTIONS}${withSpread(RUN)}export function boot(slow?: boolean) { return run({ mode: "x", ...(slow !== undefined ? { slow } : {}) }); }\n` },
  { label: "拆行后补上的尾随逗号", before: "export const f = (a: string, b: string) => use(a, b);\n", after: "export const f = (\n  a: string,\n  b: string,\n) => use(\n  a,\n  b,\n);\n" },
  { label: "JSX 只重新缩进、加注释", path: "a-fixture.tsx", before: "export const f = () => <ul><li>x y</li></ul>;\n", after: "export const f = () => (<ul>\n  {/* 第一行 */}\n  <li>\n    x y\n  </li>\n</ul>);\n".replace("(<ul>", "<ul>").replace("</ul>);", "</ul>;") },
  { label: "新增带取值器的类，定义时不执行", before: "export const a = 1;\n", after: "export const a = 1;\nexport class Rows { #n = 0; get size(): number { return this.#n; } static readonly max = 3; }\n" },
  { label: "新增重载声明和实现", before: "export const a = 1;\n", after: "export const a = 1;\nexport function pick(x: string): string;\nexport function pick(x: number): number;\nexport function pick(x: unknown): unknown { return x; }\n" },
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

it("大文件里函数很大、又新增很多声明时照样很快比完，不会长时间卡住后台（超过单测默认时限就算失败）", () => {
  const repeat = (count: number, line: (index: number) => string): string => [...Array(count).keys()].map(line).join("");
  const before = `export function big(x: number) {\n${repeat(8_000, (index) => `  use(x, ${String(index)});\n`)}}\n`;
  const added = repeat(2_000, (index) => `export const added${String(index)} = ${String(index)};\n`);
  expect(checkFixtureCompat({ path: "a-fixture.ts", before, after: added + before })).toEqual({ ok: true });
});
