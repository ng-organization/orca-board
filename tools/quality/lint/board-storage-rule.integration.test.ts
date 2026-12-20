// 验收测试：#944「看板读写浏览器存储统一走安全模块」验收第 2 条：新检查能拦住故意加回的一处直接调用（埋错必须红）。
// 用仓库真实的 eslint.config.ts（语法级，见 tools/testing/fixtures/eslint-runner.ts）检查虚拟文件路径上的代码片段。
// 不绑具体规则名：同一路径上「对照片段」（把存储换成本地声明的普通对象，其余一字不差）必须零报错，
// 「埋错片段」只多了一处直接访问 localStorage / sessionStorage，就必须多报出错误——多出来的只能是这条限制。
// 测试文件、testing 目录、测试夹具里直接访问时，不报这条限制：埋错片段的报错和对照片段完全一样。
import { beforeAll, expect, it } from "vitest";
import {
  createSyntaxOnlyRepoEslint,
  lintRepoSnippetSyntaxOnly,
  warmRepoEslint,
} from "../../testing/fixtures/eslint-runner.ts";

type SnippetKind = "read" | "write";

interface AccessForm {
  readonly label: string;
  readonly kind: SnippetKind;
  readonly storage: string;
}

const CONTROL_STORAGE = "memoryStore";

const ACCESS_FORMS: readonly AccessForm[] = [
  { label: '裸名 localStorage.getItem("k")', kind: "read", storage: "localStorage" },
  { label: 'sessionStorage.setItem("k", "v")', kind: "write", storage: "sessionStorage" },
  { label: "window.localStorage", kind: "read", storage: "window.localStorage" },
  { label: "window.sessionStorage", kind: "write", storage: "window.sessionStorage" },
  { label: "globalThis.localStorage", kind: "read", storage: "globalThis.localStorage" },
  { label: "globalThis.sessionStorage", kind: "write", storage: "globalThis.sessionStorage" },
  { label: "self.localStorage", kind: "read", storage: "self.localStorage" },
  { label: "global.sessionStorage", kind: "write", storage: "global.sessionStorage" },
  { label: 'window["localStorage"]', kind: "read", storage: 'window["localStorage"]' },
  { label: 'globalThis["sessionStorage"]', kind: "write", storage: 'globalThis["sessionStorage"]' },
];

/** 看板里的普通源码文件：直接访问存储必须被拦。 */
const BOARD_SOURCE_PATHS = [
  "apps/board/src/some-widget.ts",
  "apps/board/src/BoardApp.tsx",
  "apps/board/src/gh/issues/some-storage-hook.ts",
] as const;

/** 测试与夹具：直接访问存储不报这条限制。 */
const TEST_AND_FIXTURE_PATHS = [
  "apps/board/src/some-widget.test.ts",
  "apps/board/src/testing/helper.ts",
  "apps/board/src/some-test-fixture.ts",
] as const;

function snippet(kind: SnippetKind, storage: string): string {
  if (kind === "read") {
    return [
      "interface KeyValueStore {",
      "  readonly getItem: (key: string) => string | null;",
      "}",
      `declare const ${CONTROL_STORAGE}: KeyValueStore;`,
      `export const unusedStoreType: KeyValueStore = ${CONTROL_STORAGE};`,
      "export function readSample(): string | null {",
      `  return ${storage}.getItem("k");`,
      "}",
      "",
    ].join("\n");
  }
  return [
    "interface KeyValueStore {",
    "  readonly setItem: (key: string, value: string) => void;",
    "}",
    `declare const ${CONTROL_STORAGE}: KeyValueStore;`,
    `export const unusedStoreType: KeyValueStore = ${CONTROL_STORAGE};`,
    "export function writeSample(): void {",
    `  ${storage}.setItem("k", "v");`,
    "}",
    "",
  ].join("\n");
}

const eslint = createSyntaxOnlyRepoEslint();
const controlRules = new Map<string, readonly string[]>();

function controlKey(path: string, kind: SnippetKind): string {
  return `${kind}:${path}`;
}

function controlOf(path: string, kind: SnippetKind): readonly string[] {
  const rules = controlRules.get(controlKey(path, kind));
  if (rules === undefined) throw new Error(`missing control lint for ${controlKey(path, kind)}`);
  return rules;
}

beforeAll(async () => {
  await warmRepoEslint(eslint);
  for (const path of [...BOARD_SOURCE_PATHS, ...TEST_AND_FIXTURE_PATHS]) {
    for (const kind of ["read", "write"] as const) {
      controlRules.set(controlKey(path, kind), await lintRepoSnippetSyntaxOnly(eslint, snippet(kind, CONTROL_STORAGE), path));
    }
  }
});

it("验收 2 前提：对照片段（不碰浏览器存储）在看板源码路径上零报错，埋错片段多出来的报错只能来自存储限制", () => {
  for (const path of BOARD_SOURCE_PATHS) {
    expect(controlOf(path, "read"), `${path} 读对照片段`).toEqual([]);
    expect(controlOf(path, "write"), `${path} 写对照片段`).toEqual([]);
  }
});

it.each(ACCESS_FORMS)("验收 2（埋错必须红）：看板普通源码里直接用 $label → 检查报错拦下", async (form) => {
  for (const path of BOARD_SOURCE_PATHS) {
    const rules = await lintRepoSnippetSyntaxOnly(eslint, snippet(form.kind, form.storage), path);
    const control = controlOf(path, form.kind);
    const extra = rules.filter((rule) => !control.includes(rule));
    expect(rules, `${path} 里 ${form.label} 不能是解析错误`).not.toContain("fatal");
    expect(extra.length, `${path} 里直接用 ${form.label} 必须被拦（实际报错：${JSON.stringify(rules)}）`).toBeGreaterThan(0);
  }
});

it.each(TEST_AND_FIXTURE_PATHS)("验收 2：测试与夹具（%s）里直接用 localStorage / sessionStorage 不报这条限制", async (path) => {
  for (const form of ACCESS_FORMS) {
    const rules = await lintRepoSnippetSyntaxOnly(eslint, snippet(form.kind, form.storage), path);
    expect(rules, `${path} 里 ${form.label} 的报错应与对照片段一致`).toEqual(controlOf(path, form.kind));
  }
});
