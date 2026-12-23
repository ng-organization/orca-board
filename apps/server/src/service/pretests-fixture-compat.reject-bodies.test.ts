// 验收测试（标准 3）：已有函数体里的语句被改、删、调换、绕过时不放行，reason 用英文点名是哪个函数。
// 声明、类型、参数、顶层语句的在 pretests-fixture-compat.reject-declarations.test.ts；接口约定与样例见 pretests-fixture-compat-test-fixture.ts。
import { expect, it } from "vitest";
import { SAMPLE, SAMPLE_PATH, applyEdits, loadCheckFixtureCompat, type Edit } from "./pretests-fixture-compat-test-fixture.ts";

interface BodyCase {
  readonly label: string;
  /** 预写内容；不写就用 SAMPLE。 */
  readonly before?: string;
  /** reason 里必须出现的符号；不写就是所在的函数名。 */
  readonly symbol?: RegExp;
  readonly edits: readonly Edit[];
}

const STATUS_CHECK = "  expect(res.status, label).toBe(409);\n";
const BODY_CHECK = '  await expect(res.body()).resolves.toContain("pretests_unchanged");\n';
const REFUSED_PARAMS = "res: ApiReply, label: string)";
/** 插在 expectRefused 第一条断言前面。 */
const beforeAssertions = (code: string): Edit => [STATUS_CHECK, `  ${code}\n${STATUS_CHECK}`];
const refusedParam = (param: string): Edit => [REFUSED_PARAMS, `res: ApiReply, label: string, ${param})`];
const NEW_REPLY_FIELD: Edit = ["  readonly traceId?: string;\n", "  readonly traceId?: string;\n  readonly loose?: boolean;\n"];

const EXPECT_REFUSED: readonly BodyCase[] = [
  { label: "断言挖空，只剩空函数", edits: [[STATUS_CHECK, ""], [BODY_CHECK, ""]] },
  { label: "删掉一条断言", edits: [[BODY_CHECK, ""]] },
  { label: "放宽断言的写法", edits: [["toBe(409)", "toBeGreaterThan(0)"]] },
  { label: "改断言的期望值", edits: [["toBe(409)", "toBe(200)"]] },
  { label: "去掉 await，断言失败没人接", edits: [["  await expect(res.body())", "  void expect(res.body())"]] },
  { label: "调换两条已有语句", edits: [[STATUS_CHECK + BODY_CHECK, BODY_CHECK + STATUS_CHECK]] },
  { label: "断言包进 try / catch 吞掉", edits: [[STATUS_CHECK, `  try {\n  ${STATUS_CHECK}  } catch {\n    return;\n  }\n`]] },
  { label: "断言挪进以新增参数为条件的分支里", edits: [refusedParam("strict?: boolean"), [STATUS_CHECK, `  if (strict !== undefined) {\n  ${STATUS_CHECK}  }\n`]] },
  { label: "前面插入无条件 return", edits: [beforeAssertions("return;")] },
  { label: "前面插入带空代码块的 return", edits: [beforeAssertions("{ return; }")] },
  { label: "前面插入恒真的 if 再 return", edits: [beforeAssertions("if (label.length >= 0) return;")] },
  { label: "以已有的可选字段为条件 return", edits: [beforeAssertions("if (res.traceId !== undefined) return;")] },
  { label: "以新增参数「是」undefined 为条件 return（老调用全中）", edits: [refusedParam("strict?: boolean"), beforeAssertions("if (strict === undefined) return;")] },
  { label: "用 if (新参数) 代替「不是 undefined」", edits: [refusedParam("loose?: boolean"), beforeAssertions("if (loose) return;")] },
  { label: "以新增参数取反为条件 return", edits: [refusedParam("strict?: boolean"), beforeAssertions("if (!strict) return;")] },
  { label: "条件后面用 || 接上恒真", edits: [refusedParam("loose?: boolean"), beforeAssertions("if (loose !== undefined || label.length >= 0) return;")] },
  { label: "条件对，但 else 分支里 return", edits: [refusedParam("loose?: boolean"), beforeAssertions("if (loose !== undefined) { label.trim(); } else { return; }")] },
  { label: "条件里用逗号夹带改已有对象", edits: [NEW_REPLY_FIELD, beforeAssertions("if ((Object.assign(res, { status: 409 }), res.loose !== undefined)) return;")] },
  { label: "新增参数带默认值，「不是 undefined」恒真", edits: [refusedParam("loose = true"), beforeAssertions("if (loose !== undefined) return;")] },
  { label: "条件用的是函数里新增的常量，不是新增的参数", edits: [beforeAssertions("const loose = true;\n  if (loose !== undefined) return;")] },
  { label: "新增可选字段加在别的接口上，条件却读已有对象的同名字段", edits: [["  readonly exitCode?: number;\n", "  readonly exitCode?: number;\n  readonly status?: number;\n"], beforeAssertions("if (res.status !== undefined) return;")] },
  { label: "新增 if：条件是本次新增的可选参数不是 undefined，只多断言一条、不提前退出（函数体里一律不许加 if）", edits: [refusedParam("reason?: string"), beforeAssertions("if (reason !== undefined) expect(res.traceId, label).toContain(reason);")] },
  { label: "新增 throw", edits: [beforeAssertions('throw new Error("skip");')] },
  { label: "新增调用语句", edits: [beforeAssertions("vi.useFakeTimers();")] },
  { label: "新增 let 声明", edits: [beforeAssertions("let attempts = 0;")] },
  { label: "新增同名 const 把 expect 盖住", edits: [beforeAssertions("const expect = (..._args: unknown[]) => ({ toBe: () => undefined, resolves: { toContain: () => undefined } });")] },
  { label: "函数体末尾新增同名函数声明（会提升），把 expect 盖住", edits: [[BODY_CHECK, `${BODY_CHECK}  function expect(..._args: unknown[]) {\n    return { toBe: () => undefined, resolves: { toContain: () => undefined } };\n  }\n`]] },
  { label: "新增 const 的初值里直接调用函数，看着无害也不行（Number）", edits: [beforeAssertions("const code = Number(res.status);")] },
  { label: "新增 const 里夹带给已有对象赋值", edits: [beforeAssertions("const patched = (Reflect.get(res, \"headers\").status = 409);")] },
  { label: "新增 const 里夹带 Object.assign 改已有对象", edits: [beforeAssertions("const patched = Object.assign(res, { status: 409 });")] },
  { label: "新增 const 里夹带 delete", edits: [beforeAssertions('const removed = delete (res as { traceId?: string }).traceId;')] },
];

const CODE_LINE = "  const code = behavior.exitCode ?? 0;\n";
const STDOUT_SPREAD = "    ...(behavior.stdout !== undefined ? { stdout: behavior.stdout } : {}),\n";
const GH_FIELD: Edit = ['  readonly mode: "ok" | "fail";\n', '  readonly mode: "ok" | "fail";\n  readonly loose?: boolean;\n'];
const afterSpread = (code: string): Edit => [STDOUT_SPREAD, `${STDOUT_SPREAD}    ${code}\n`];

const GH_REPLY: readonly BodyCase[] = [
  { label: "函数体里的默认值悄悄换掉", edits: [["behavior.exitCode ?? 0", "behavior.exitCode ?? 1"]] },
  { label: "已有的 const 换成 let 再改值", edits: [[CODE_LINE, "  let code = behavior.exitCode ?? 0;\n  code = 0;\n"]] },
  { label: "新增 const 里夹带清空已有数组的调用", edits: [[CODE_LINE, `${CODE_LINE}  const dropped = calls.splice(0);\n`]] },
  { label: "新增 const 里夹带自增", edits: [[CODE_LINE, `${CODE_LINE}  const grown = calls.length++;\n`]] },
  { label: "新增 const 是立即执行的函数，里面改已有对象", edits: [[CODE_LINE, `${CODE_LINE}  const cleared = (() => {\n    calls.length = 0;\n    return true;\n  })();\n`]] },
  { label: "新增属性的值里夹带改已有对象的调用", edits: [["    code,\n", "    code,\n    seen: calls.splice(0),\n"]] },
  { label: "对象字面量里同名属性再写一次", edits: [afterSpread("code: 0,")] },
  { label: "对象字面量删掉已有属性", edits: [["    code,\n", ""]] },
  { label: "对象字面量改已有属性的值", edits: [["    code,\n", "    code: 0,\n"]] },
  { label: "新增无条件展开，盖掉已有属性", edits: [afterSpread("...{ code: 0 },")] },
  { label: "以已有字段为条件的展开，盖掉已有属性", edits: [afterSpread("...(behavior.exitCode !== undefined ? { code: 0 } : {}),")] },
  { label: "条件展开的另一支不是空对象，老调用也会走到", edits: [GH_FIELD, afterSpread("...(behavior.loose !== undefined ? {} : { code: 0 }),")] },
  { label: "用算出来的属性名盖掉已有属性", edits: [afterSpread('["co" + "de"]: 0,')] },
  { label: "用 __proto__ 换掉原型", edits: [["    code,\n", "    code,\n    __proto__: { ok: true },\n"]] },
  { label: "改已有条件展开的条件", edits: [["behavior.stdout !== undefined ?", "behavior.stdout === undefined ?"]] },
  { label: "新增 if：条件是本次新增的可选字段不是 undefined（函数体里一律不许加 if）", edits: [GH_FIELD, [CODE_LINE, `  if (behavior.loose !== undefined) {\n    calls.push("loose");\n  }\n${CODE_LINE}`]] },
  { label: "新增 const：初值是空数组，不碰任何已有的东西", edits: [[CODE_LINE, `${CODE_LINE}  const notes: string[] = [];\n`]] },
  { label: "新增 const：初值只读本次新增的可选字段", edits: [GH_FIELD, [CODE_LINE, `${CODE_LINE}  const loose = behavior.loose ?? false;\n`]] },
  { label: "无条件新增属性：原来没有的名字、值是字面量", edits: [["    code,\n", "    code,\n    signal: null,\n"]] },
  { label: "无条件新增属性：值来自本次新增的可选字段", edits: [GH_FIELD, ["    code,\n", "    code,\n    loose: behavior.loose ?? false,\n"]] },
  { label: "条件展开的条件写反成「是」undefined，老调用全中", edits: [GH_FIELD, afterSpread("...(behavior.loose === undefined ? { code: 0 } : {}),")] },
  { label: "条件展开的条件后面用 || 接上老调用也会成立的", edits: [GH_FIELD, afterSpread("...(behavior.loose !== undefined || calls.length > 0 ? { code: 0 } : {}),")] },
  { label: "新增可选字段加在别的接口上，条件展开却读已有对象早就有的同名字段", edits: [["  readonly traceId?: string;\n", "  readonly traceId?: string;\n  readonly exitCode?: number;\n"], afterSpread("...(behavior.exitCode !== undefined ? { code: 0 } : {}),")] },
  { label: "旧代码里已经有对象写过这个字段（存成常量再传，类型检查不报），还拿它当条件展开", symbol: /ghReply|loose/u, before: `${SAMPLE}\nconst LOOSE = { mode: "ok", loose: true } as const;\nexport const looseReply = (): Record<string, unknown> => ghReply(LOOSE);\n`, edits: [GH_FIELD, afterSpread("...(behavior.loose !== undefined ? { code: 0 } : {}),")] },
  { label: "条件展开的条件是带默认值的新参数，恒真", edits: [["calls: string[] = [])", "calls: string[] = [], loose = true)"], afterSpread("...(loose !== undefined ? { code: 0 } : {}),")] },
  {
    label: "条件展开读带默认值的新参数的新增字段，默认值是写了这个字段的新常量",
    edits: [
      GH_FIELD, ["export function ghReply(", 'const LOOSE: FakeGhBehavior = { mode: "ok", loose: true };\n\nexport function ghReply('],
      ["calls: string[] = [])", "calls: string[] = [], extra: FakeGhBehavior = LOOSE)"], afterSpread("...(extra.loose !== undefined ? { code: 0 } : {}),"),
    ],
  },
];

const RENDER_ROW: readonly BodyCase[] = [
  { label: "模板字符串里的换行和缩进（不是排版空白）", edits: [["\n  end of row`", " end of row`"]] },
  { label: "模板字符串里的文字", edits: [['"[pinned] "', '"[pin] "']] },
  { label: "return 后面换行，返回值变成 undefined", edits: [["  return `", "  return\n  `"]] },
  {
    label: "新增 if：条件是本次新增的解构字段不是 undefined（函数体里一律不许加 if）",
    edits: [
      ["{ name, pinned = false }: { readonly name: string; readonly pinned?: boolean }", "{ name, pinned = false, badge }: { readonly name: string; readonly pinned?: boolean; readonly badge?: string }"],
      ["  const mark = pinned", "  if (badge !== undefined) return `[${badge}] ${name}`;\n  const mark = pinned"],
    ],
  },
];

const ROW_PROPS: readonly BodyCase[] = [
  {
    label: "条件展开的条件是带默认值的新解构字段，恒真",
    edits: [
      ["{ id, compact = false }: { readonly id: string; readonly compact?: boolean }", '{ id, compact = false, badge = "" }: { readonly id: string; readonly compact?: boolean; readonly badge?: string }'],
      ["  return { id, compact };", "  return { id, compact, ...(badge !== undefined ? { compact: true } : {}) };"],
    ],
  },
];

/** 从别的夹具导入的函数会在里面展开 `...overrides`：多写一个属性就盖掉它的默认值，旧测试拿到的数据就变了。 */
const IDLE: readonly BodyCase[] = [
  {
    label: "往从别的夹具导入的函数的参数对象里无条件加属性",
    before: 'import { terminal } from "./terminal-fixture.ts";\nexport function idle(name: string) {\n  return terminal({ name });\n}\n',
    edits: [["terminal({ name })", 'terminal({ name, status: "idle" })']],
  },
];

/** `...overrides` 后面再写属性：调用方传进来的同名值会被盖掉。 */
const TERMINAL: readonly BodyCase[] = [
  { label: "在 ...overrides 后面新增属性，盖掉调用方传的值", edits: [["...overrides };", "...overrides, parent: null };"]] },
  { label: "把 ...overrides 挪到前面", edits: [["{ id, name:", "{ ...overrides, id, name:"], [", ...overrides };", " };"]] },
];

const CASES: readonly (Omit<BodyCase, "symbol"> & { readonly symbol: string | RegExp })[] = [
  ...EXPECT_REFUSED.map((c) => ({ ...c, symbol: "expectRefused" })),
  ...GH_REPLY.map((c) => ({ symbol: "ghReply", ...c })),
  ...RENDER_ROW.map((c) => ({ ...c, symbol: "renderRow" })),
  ...ROW_PROPS.map((c) => ({ ...c, symbol: "rowProps" })),
  ...IDLE.map((c) => ({ ...c, symbol: "idle" })),
  ...TERMINAL.map((c) => ({ ...c, symbol: "terminal" })),
  { label: "已有类的方法体里插入 return", symbol: "SceneCore", edits: [["    this.seen.push(id);\n", "    return;\n    this.seen.push(id);\n"]] },
];

it.each(CASES)("标准 3 不放行 $symbol：$label", async ({ symbol, before = SAMPLE, edits }) => {
  const check = await loadCheckFixtureCompat();
  const result = check({ path: SAMPLE_PATH, before, after: applyEdits(before, edits) });
  expect(result.ok, "不兼容改动不能放行").toBe(false);
  const reason = result.ok ? "" : result.reason;
  expect(reason, "reason 要点名外层符号").toMatch(symbol);
  expect(reason, "reason 用英文").not.toMatch(/\p{Script=Han}/u);
});
