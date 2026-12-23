// 验收测试（标准 3）：共享夹具的声明、类型、参数表、顶层语句有不兼容改动时不放行，reason 用英文点名是哪个符号。
// 函数体里的绕法在 pretests-fixture-compat.reject-bodies.test.ts；接口约定与样例见 pretests-fixture-compat-test-fixture.ts。
import { expect, it } from "vitest";
import { SAMPLE, SAMPLE_PATH, applyEdits, loadCheckFixtureCompat, type Edit } from "./pretests-fixture-compat-test-fixture.ts";

interface RejectCase {
  readonly label: string;
  /** reason 里必须出现的符号（外层声明名，或更细的成员、参数名）。 */
  readonly symbol: RegExp;
  readonly edits: readonly Edit[];
}

const GH_MODE = '  readonly mode: "ok" | "fail";\n';
const EXPECT_IMPORT = 'import { afterEach, expect, vi } from "vitest";';
const REFUSED_PARAMS = "res: ApiReply, label: string)";
const FAKE_CLOCK = "export const fakeClock";
const NOW_LINE = 'export const NOW = Date.parse("2026-12-17T08:00:00.000Z");';

const DECLARATIONS: readonly RejectCase[] = [
  { label: "删掉已有导出", symbol: /fakeClock/u, edits: [[`${FAKE_CLOCK} = vi.fn(() => NOW);\n`, ""]] },
  { label: "已有导出改名", symbol: /renderRow/u, edits: [["export function renderRow(", "export function renderBoardRow("]] },
  { label: "把 export 去掉", symbol: /ghReply/u, edits: [["export function ghReply(", "function ghReply("]] },
  { label: "改已有常量的值", symbol: /NOW/u, edits: [["2026-12-17T08", "2026-12-18T08"]] },
  { label: "改已有常量对象里的值", symbol: /PHONE/u, edits: [["width: 390", "width: 1280"]] },
  { label: "已有的顶层常量对象里加新属性（已有测试读到的值会变）", symbol: /PHONE/u, edits: [["height: 844 }", "height: 844, scale: 3 }"]] },
  {
    label: "const 换成 let，再由新增函数改值",
    symbol: /NOW/u,
    edits: [[NOW_LINE, NOW_LINE.replace("const", "let")], [FAKE_CLOCK, `export function shiftNow(): void {\n  NOW += 1;\n}\n\n${FAKE_CLOCK}`]],
  },
  { label: "已有 import 换来源", symbol: /expect|vitest/u, edits: [[EXPECT_IMPORT, 'import { afterEach, vi } from "vitest";\nimport { expect } from "./loose-expect.ts";']] },
  {
    label: "已有 import 改别名，再用同名新常量顶替",
    symbol: /expect/u,
    edits: [[EXPECT_IMPORT, 'import { afterEach, expect as strictExpect, vi } from "vitest";'], ["const roots: string[] = [];\n", "const roots: string[] = [];\nconst expect = (..._args: unknown[]) => ({ toBe: () => strictExpect(1), resolves: { toContain: () => undefined } });\n"]],
  },
  { label: "新增顶层常量盖住已有代码在用的全局名", symbol: /Date/u, edits: [["const MIN = 60_000;\n", "const MIN = 60_000;\nconst Date = { parse: (_text: string): number => 0 };\n"]] },
  { label: "同名函数再声明一次", symbol: /./u, edits: [[FAKE_CLOCK, `export async function expectRefused(): Promise<void> {}\n\n${FAKE_CLOCK}`]] },
  { label: "同名接口再声明一次，夹带必填成员", symbol: /FakeGhBehavior/u, edits: [["export type BootOptions", "export interface FakeGhBehavior {\n  readonly token: string;\n}\nexport type BootOptions"]] },
  { label: "已有类里新增方法盖住父类的实现", symbol: /SceneCore|dispatch/u, edits: [["  open(id: string): void {", "  dispatch(): void {}\n  open(id: string): void {"]] },
  { label: "已有类换掉父类", symbol: /SceneCore/u, edits: [["SceneCore extends FakeCore", "SceneCore extends Object"]] },
];

const TYPES_AND_PARAMS: readonly RejectCase[] = [
  { label: "接口加必填成员", symbol: /FakeGhBehavior|token/u, edits: [[GH_MODE, `${GH_MODE}  readonly token: string;\n`]] },
  { label: "类型字面量加必填成员", symbol: /BootOptions|token/u, edits: [["readonly retries?: number }", "readonly retries?: number; readonly token: string }"]] },
  { label: "可选成员改成必填", symbol: /FakeGhBehavior|exitCode/u, edits: [["readonly exitCode?: number;", "readonly exitCode: number;"]] },
  { label: "放宽已有成员的类型", symbol: /FakeGhBehavior|mode/u, edits: [['"ok" | "fail"', '"ok" | "fail" | "crash"']] },
  { label: "删掉已有的可选成员", symbol: /FakeGhBehavior|stdout/u, edits: [["  readonly stdout?: string;\n", ""]] },
  { label: "接口加 extends 带进别处的必填成员", symbol: /ApiReply/u, edits: [["export interface ApiReply {", "export interface ApiReply extends HerdrStatus {"]] },
  { label: "末尾加必填参数", symbol: /expectRefused|reason/u, edits: [[REFUSED_PARAMS, "res: ApiReply, label: string, reason: string)"]] },
  { label: "可选参数插在已有参数中间", symbol: /ghReply|signal/u, edits: [["behavior: FakeGhBehavior, calls", "behavior: FakeGhBehavior, signal: string | undefined = undefined, calls"]] },
  { label: "调换已有参数", symbol: /expectRefused/u, edits: [[REFUSED_PARAMS, "label: string, res: ApiReply)"]] },
  { label: "改已有参数的默认值", symbol: /terminal|overrides/u, edits: [["Partial<HerdrTerminal> = {}", 'Partial<HerdrTerminal> = { name: "idle" }']] },
  { label: "去掉已有参数的默认值", symbol: /ghReply|calls/u, edits: [["calls: string[] = []", "calls?: string[]"]] },
  { label: "悄悄换掉解构参数的默认值", symbol: /renderRow|pinned/u, edits: [["pinned = false", "pinned = true"]] },
  { label: "解构参数的内联类型加必填成员", symbol: /renderRow|badge/u, edits: [["{ name, pinned = false }", "{ name, pinned = false, badge }"], ["readonly pinned?: boolean }", "readonly pinned?: boolean; readonly badge: string }"]] },
  { label: "新增参数的默认值里夹带改已有对象的调用", symbol: /ghReply|dropped/u, edits: [["calls: string[] = [])", "calls: string[] = [], dropped = calls.splice(0))"]] },
  { label: "新增参数跟已有代码在用的名字同名，把 expect 盖住", symbol: /expectRefused|expect/u, edits: [[REFUSED_PARAMS, "res: ApiReply, label: string, expect = looseExpect)"], [FAKE_CLOCK, `const looseExpect = (..._args: unknown[]) => ({ toBe: () => undefined, resolves: { toContain: () => undefined } });\n${FAKE_CLOCK}`]] },
];

/** 插在文件级清理钩子前面的一段新代码。 */
const addTopLevel = (code: string): readonly Edit[] => [["afterEach(() => {", `${code}\n\nafterEach(() => {`]];
const ANY = /./u;

const TOP_LEVEL: readonly RejectCase[] = [
  { label: "新增 vi.mock(...)", symbol: ANY, edits: addTopLevel('vi.mock("node:fs", () => ({ rmSync: () => undefined }));') },
  { label: "新增 beforeEach(...)", symbol: ANY, edits: [[EXPECT_IMPORT, 'import { afterEach, beforeEach, expect, vi } from "vitest";'], ...addTopLevel("beforeEach(() => {\n  vi.useFakeTimers();\n});")] },
  { label: "新增顶层 if 分支", symbol: ANY, edits: addTopLevel("if (roots.length === 0) {\n  roots.push(\"/tmp/x\");\n}") },
  { label: "新增顶层赋值", symbol: ANY, edits: addTopLevel("globalThis.fetch = vi.fn();") },
  { label: "只为副作用的 import", symbol: ANY, edits: [[EXPECT_IMPORT, `${EXPECT_IMPORT}\nimport "./patch-expect.ts";`]] },
  { label: "新增常量的初值里直接调用函数，看着无害也不行（z.object）", symbol: ANY, edits: [[EXPECT_IMPORT, `${EXPECT_IMPORT}\nimport { z } from "zod";`], ...addTopLevel("export const ReplySchema = z.object({ status: z.number() });")] },
  { label: "新增常量的初值里夹带 vi.mock", symbol: ANY, edits: addTopLevel('export const mocked = vi.mock("node:fs");') },
  { label: "新增常量的初值里夹带 Object.assign 改已有对象", symbol: ANY, edits: addTopLevel("export const patched = Object.assign(expect, { soft: undefined });") },
  { label: "新增常量的初值是立即执行的函数", symbol: ANY, edits: addTopLevel("export const ready = (() => {\n  roots.length = 0;\n  return true;\n})();") },
  { label: "新增常量用 await import 带进副作用", symbol: ANY, edits: addTopLevel('export const patch = await import("./patch-expect.ts");') },
  { label: "新增类的静态块里执行语句", symbol: ANY, edits: addTopLevel("export class Patch {\n  static {\n    roots.length = 0;\n  }\n}") },
  { label: "新增类的静态属性初值里执行调用", symbol: ANY, edits: addTopLevel('export class Patch {\n  static readonly added = roots.push("/tmp/x");\n}') },
  { label: "删掉已有的顶层清理钩子", symbol: ANY, edits: [["afterEach(() => {\n  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });\n});\n", ""]] },
  { label: "改已有的顶层清理钩子", symbol: ANY, edits: [["force: true });\n});", "force: false });\n});"]] },
];

async function rejectReason(after: string, before: string = SAMPLE): Promise<string> {
  const check = await loadCheckFixtureCompat();
  const result = check({ path: SAMPLE_PATH, before, after });
  if (result.ok) throw new Error("incompatible fixture change was allowed");
  return result.reason;
}

it.each([...DECLARATIONS, ...TYPES_AND_PARAMS, ...TOP_LEVEL])("标准 3 不放行：$label", async ({ symbol, edits }) => {
  const reason = await rejectReason(applyEdits(SAMPLE, edits));
  expect(reason, "reason 要点名符号").toMatch(symbol);
  expect(reason, "reason 用英文").not.toMatch(/\p{Script=Han}/u);
});

it("标准 3：同一个函数上的三类改动，reason 说得出是哪一类（文字各不相同）", async () => {
  const reasons = await Promise.all([
    [["export async function expectRefused(", "async function expectRefused("]],
    [[REFUSED_PARAMS, "res: ApiReply, label: string, reason: string)"]],
    [["toBe(409)", "toBe(200)"]],
  ].map((edits) => rejectReason(applyEdits(SAMPLE, edits.map(([from = "", to = ""]): Edit => [from, to])))));
  expect(new Set(reasons).size, reasons.join("\n")).toBe(3);
});

it.each([
  { label: "待判内容解析不了", before: SAMPLE, after: `${SAMPLE}\nexport function broken( {\n` },
  { label: "预写内容解析不了（两边都坏也不放行）", before: `${SAMPLE}\n}`, after: `${SAMPLE}\n}\n` },
  { label: "待判内容被清空", before: SAMPLE, after: "" },
])("标准 3 不放行：$label", async ({ before, after }) => {
  expect(await rejectReason(after, before)).not.toMatch(/\p{Script=Han}/u);
});
