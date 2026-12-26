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

const BOARD_SOURCE_PATHS = [
  "apps/board/src/some-widget.ts",
  "apps/board/src/BoardApp.tsx",
  "apps/board/src/gh/issues/some-storage-hook.ts",
] as const;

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
