// 验收测试（标准 2）：共享夹具只做「纯新增、向后兼容」的改动时放行，放行范围里每一类至少一条正例。
// 接口约定与样例见 pretests-fixture-compat-test-fixture.ts。
import { expect, it } from "vitest";
import { SAMPLE, SAMPLE_PATH, applyEdits, loadCheckFixtureCompat, type Edit } from "./pretests-fixture-compat-test-fixture.ts";

interface AllowCase {
  readonly label: string;
  readonly edits: readonly Edit[];
}

const GH_MODE = '  readonly mode: "ok" | "fail";\n';
const GH_SLEEP_FIELD: Edit = [GH_MODE, `${GH_MODE}  /** 回包前先等多久（毫秒）。 */\n  readonly sleepMs?: number;\n`];
const SCENE_CLASS = "export class SceneCore";
const CODE_LINE = "  const code = behavior.exitCode ?? 0;\n";
const STDOUT_SPREAD = "    ...(behavior.stdout !== undefined ? { stdout: behavior.stdout } : {}),\n";

const GH_SLEEP_SPREAD: Edit = [STDOUT_SPREAD, `${STDOUT_SPREAD}    ...(behavior.sleepMs !== undefined ? { ms: behavior.sleepMs } : {}),\n`];

const ALLOWED: readonly AllowCase[] = [
  { label: "一字未改", edits: [] },
  {
    label: "注释：改写、删掉、新增（中文**加粗。**后文、全角标点、中英混排）",
    edits: [
      ["// Shared fixture: scripted gh replies and board rows.", "// 共用夹具：假 gh 的回包和看板的行。**先看这里。**后面的用例都靠它，见 `terminal()`。"],
      ["/** One scripted gh reply. */\n", ""],
      [CODE_LINE, `  // 没写 exitCode 就当 0；\n${CODE_LINE}`],
    ],
  },
  {
    label: "空白与换行：缩进、空行、长行拆开",
    edits: [
      ["const MIN = 60_000;\n", "\n\nconst   MIN = 60_000;\n\n"],
      ["  return { id, name", "  return {\n    id,\n    name"],
      ["  calls.push(behavior.mode);\n", "      calls\n        .push(behavior.mode);\n"],
    ],
  },
  {
    label: "新增顶层函数（体内想做什么都行，没人调用就不影响已有测试）",
    edits: [[SCENE_CLASS, `export function pushCall(calls: string[], text: string): void {\n  calls.push(text);\n}\n\n${SCENE_CLASS}`]],
  },
  { label: "新增顶层类", edits: [[SCENE_CLASS, `export class SlowCore extends FakeCore {\n  delayMs = 20;\n  wait(): number {\n    return this.delayMs;\n  }\n}\n\n${SCENE_CLASS}`]] },
  { label: "新增顶层类型", edits: [["export type BootOptions", 'export type BoardView = "desktop" | "phone";\nexport type BootOptions']] },
  { label: "新增顶层接口（自己的必填成员不影响旧代码）", edits: [["export type BootOptions", "export interface Viewport {\n  readonly width: number;\n}\nexport type BootOptions"]] },
  {
    label: "新增顶层常量：字面量、对象、数组、箭头函数",
    edits: [["const roots: string[] = [];\n", 'const roots: string[] = [];\nconst HOUR = 60 * MIN;\nexport const DESKTOP = { width: 1280, height: HOUR } as const;\nexport const LOCALES: readonly string[] = ["zh-CN", "en"];\nexport const minutes = (n: number): number => n * MIN;\n']],
  },
  { label: "新增带绑定的 import（值与类型各一条）", edits: [['import { rmSync } from "node:fs";\n', 'import { rmSync } from "node:fs";\nimport { join } from "node:path";\nimport type { Page } from "playwright-core";\n']] },
  { label: "在已有 import 里多取一个绑定", edits: [["import { rmSync } from", "import { mkdirSync, rmSync } from"]] },
  { label: "新增导出：给原来没导出的函数单写一条 export", edits: [[SCENE_CLASS, `export { working };\n\n${SCENE_CLASS}`]] },
  { label: "新增导出：给原来没导出的函数加 export", edits: [["function working(", "export function working("]] },
  { label: "已有接口新增可选成员", edits: [GH_SLEEP_FIELD] },
  { label: "已有类型字面量新增可选成员", edits: [["readonly retries?: number }", "readonly retries?: number; readonly timeoutMs?: number }"]] },
  { label: "参数表末尾新增可选参数", edits: [["calls: string[] = []): Record", "calls: string[] = [], signal?: string): Record"]] },
  { label: "参数表末尾新增带默认值的参数", edits: [["res: ApiReply, label: string)", 'res: ApiReply, label: string, prefix = "")']] },
  {
    label: "解构参数新增字段：可选的与带默认值的",
    edits: [["{ name, pinned = false }: { readonly name: string; readonly pinned?: boolean }", '{ name, pinned = false, badge, suffix = "" }: { readonly name: string; readonly pinned?: boolean; readonly badge?: string; readonly suffix?: string }']],
  },
  {
    label: "以本次新增的可选字段不是 undefined 为条件的条件展开",
    edits: [GH_SLEEP_FIELD, GH_SLEEP_SPREAD],
  },
  {
    label: "以本次新增的可选参数不是 undefined 为条件的条件展开，写在 ...overrides 后面",
    edits: [["overrides: Partial<HerdrTerminal> = {})", "overrides: Partial<HerdrTerminal> = {}, seenTurn?: number)"], ["...overrides };", '...overrides, ...(seenTurn !== undefined ? { labels: { "herdr.seen": String(seenTurn) } } : {}) };']],
  },
  {
    label: "以本次新增的解构字段不是 undefined 为条件的条件展开",
    edits: [
      ["{ id, compact = false }: { readonly id: string; readonly compact?: boolean }", "{ id, compact = false, badge }: { readonly id: string; readonly compact?: boolean; readonly badge?: string }"],
      ["  return { id, compact };", "  return { id, compact, ...(badge !== undefined ? { badge } : {}) };"],
    ],
  },
  {
    label: "已有函数的选项加可选字段，同一个文件里新增的函数调用它时写这个字段（旧代码调不到新函数）",
    edits: [GH_SLEEP_FIELD, GH_SLEEP_SPREAD, [SCENE_CLASS, `export function slowReply(sleepMs: number): Record<string, unknown> {\n  return ghReply({ mode: "ok", sleepMs });\n}\n\n${SCENE_CLASS}`]],
  },
  {
    label: "已有函数的选项加可选字段，同一个文件里新增的常量写这个字段（旧代码用不到新常量）",
    edits: [GH_SLEEP_FIELD, GH_SLEEP_SPREAD, [SCENE_CLASS, `export const SLOW_REPLY: FakeGhBehavior = { mode: "ok", sleepMs: 50 };\n\n${SCENE_CLASS}`]],
  },
];

it.each(ALLOWED)("标准 2 放行：$label", async ({ edits }) => {
  const check = await loadCheckFixtureCompat();
  expect(check({ path: SAMPLE_PATH, before: SAMPLE, after: applyEdits(SAMPLE, edits) })).toEqual({ ok: true });
});

it("标准 2 放行：.tsx 夹具里的 JSX 认得，同时加可选字段与新组件", async () => {
  const check = await loadCheckFixtureCompat();
  const before = [
    'import { render } from "@testing-library/react";',
    "export function renderList(options: { readonly locale?: string } = {}): void {",
    '  const extra = options.locale === "en" ? {} : { dir: "ltr" };',
    '  render(<ul lang={options.locale ?? "zh-CN"} {...extra}><li>负责：合并队列排查（v2）</li></ul>);',
    "}",
    "",
  ].join("\n");
  const after = applyEdits(before, [
    ["readonly locale?: string }", "readonly locale?: string; readonly dense?: boolean }"],
    ["export function renderList", "export const Badge = ({ text }: { readonly text: string }) => <b>{text}</b>;\n\nexport function renderList"],
  ]);
  expect(check({ path: "apps/board/src/testing/list-test-fixture.tsx", before, after })).toEqual({ ok: true });
});

it("标准 2 放行：.ts 夹具里只有非 JSX 语法才认得的写法（尖括号断言、单参数泛型箭头函数）", async () => {
  const check = await loadCheckFixtureCompat();
  const before = "export const first = <T>(items: readonly T[]): T | undefined => items[0];\nexport const raw = <unknown>null;\n";
  expect(check({ path: "tools/testing/fixtures/fixture.ts", before, after: `${before}export const LIMIT = 3 satisfies number;\n` })).toEqual({ ok: true });
});
