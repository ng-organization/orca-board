// 补充测试：#944 审查返工（PR #948 第 1 轮）：验证 board-storage-rule.ts 拦住链式/别名/可选链/解构/反射/描述符/模板字面量绕过，
// 放行安全模块与测试夹具，不误报对象字面量与类型声明，且不占用 no-restricted-properties（避免覆盖网络限制规则）。
import { ESLint } from "eslint";
import { beforeAll, expect, it } from "vitest";
import {
  createSyntaxOnlyRepoEslint,
  lintRepoSnippetSyntaxOnly,
  warmRepoEslint,
} from "../../testing/fixtures/eslint-runner.ts";
import { createBoardStorageRestrictionConfig } from "./board-storage-rule.ts";

interface BypassCase {
  readonly label: string;
  readonly code: string;
}

const BOARD_SOURCE_PATH = "apps/board/src/bypass-sample.ts";
const SAFE_STORAGE_PATH = "apps/board/src/shared/shell/safe-storage.ts";
const ALLOWED_PATHS = [
  SAFE_STORAGE_PATH,
  "apps/board/src/bypass-sample.test.ts",
  "apps/board/src/testing/bypass-helper.ts",
  "apps/board/src/bypass-test-fixture.ts",
] as const;

const BYPASS_CASES: readonly BypassCase[] = [
  {
    label: "globalThis.window.localStorage",
    code: "export const read = (): unknown => globalThis.window.localStorage;\n",
  },
  {
    label: "document.defaultView?.localStorage",
    code: "export const read = (doc: Document): unknown => doc.defaultView?.localStorage;\n",
  },
  {
    label: 'Reflect.get(globalThis, "localStorage")',
    code: 'export const read = (): unknown => Reflect.get(globalThis, "localStorage");\n',
  },
  {
    label: 'Reflect.get(window, "sessionStorage")',
    code: 'export const read = (): unknown => Reflect.get(window, "sessionStorage");\n',
  },
  {
    label: "Reflect.get(window, `localStorage`)",
    code: "export const read = (): unknown => Reflect.get(window, `localStorage`);\n",
  },
  {
    label: 'Object.getOwnPropertyDescriptor(window, "localStorage")',
    code: 'export const read = (): unknown => Object.getOwnPropertyDescriptor(window, "localStorage");\n',
  },
  {
    label: "Object.getOwnPropertyDescriptor(window, `sessionStorage`)",
    code: "export const read = (): unknown => Object.getOwnPropertyDescriptor(window, `sessionStorage`);\n",
  },
  {
    label: "top?.localStorage",
    code: "export const read = (): unknown => top?.localStorage;\n",
  },
  {
    label: "const w = window; w.localStorage",
    code: [
      "export function read(): unknown {",
      "  const w = window;",
      "  return w.localStorage;",
      "}",
      "",
    ].join("\n"),
  },
  {
    label: 'window["localStorage"]',
    code: 'export const read = (): unknown => window["localStorage"];\n',
  },
  {
    label: "window[`sessionStorage`]",
    code: "export const read = (): unknown => window[`sessionStorage`];\n",
  },
  {
    label: "const { localStorage: ls } = anyObj",
    code: [
      "export function read(anyObj: Record<string, unknown>): unknown {",
      "  const { localStorage: ls } = anyObj;",
      "  return ls;",
      "}",
      "",
    ].join("\n"),
  },
  {
    label: "const { sessionStorage } = anyObj",
    code: [
      "export function read(anyObj: Record<string, unknown>): unknown {",
      "  const { sessionStorage } = anyObj;",
      "  return sessionStorage;",
      "}",
      "",
    ].join("\n"),
  },
  {
    label: 'const { "localStorage": ls } = anyObj',
    code: [
      "export function read(anyObj: Record<string, unknown>): unknown {",
      '  const { "localStorage": ls } = anyObj;',
      "  return ls;",
      "}",
      "",
    ].join("\n"),
  },
  {
    label: 'const { ["localStorage"]: ls } = anyObj',
    code: [
      "export function read(anyObj: Record<string, unknown>): unknown {",
      '  const { ["localStorage"]: ls } = anyObj;',
      "  return ls;",
      "}",
      "",
    ].join("\n"),
  },
  {
    label: "const { [`sessionStorage`]: ss } = anyObj",
    code: [
      "export function read(anyObj: Record<string, unknown>): unknown {",
      "  const { [`sessionStorage`]: ss } = anyObj;",
      "  return ss;",
      "}",
      "",
    ].join("\n"),
  },
  {
    label: "Reflect?.get(window, 'localStorage')",
    code: "export const read = (): unknown => Reflect?.get(window, 'localStorage');\n",
  },
  {
    label: 'window?.["sessionStorage"]',
    code: 'export const read = (): unknown => window?.["sessionStorage"];\n',
  },
];

const FALSE_POSITIVE_CASES: readonly BypassCase[] = [
  {
    label: "对象字面量同名属性",
    code: 'export const cfg = { localStorage: "a", sessionStorage: "b" };\n',
  },
  {
    label: "interface / type 同名属性",
    code: [
      "export interface StorageShape {",
      "  readonly localStorage?: unknown;",
      "  readonly sessionStorage?: unknown;",
      "}",
      "export const sample: StorageShape = {};",
      "",
    ].join("\n"),
  },
  {
    label: "Reflect.get / Object.getOwnPropertyDescriptor 访问非存储键",
    code: [
      'export const a = (obj: object): unknown => Reflect.get(obj, "otherKey");',
      'export const b = (obj: object): unknown => Object.getOwnPropertyDescriptor(obj, "otherKey");',
      "",
    ].join("\n"),
  },
  {
    label: "带插值的模板字面量方括号访问",
    code: "export const read = (obj: Record<string, unknown>, prefix: string): unknown => obj[`${prefix}Storage`];\n",
  },
];

const eslint = createSyntaxOnlyRepoEslint();

beforeAll(async () => {
  await warmRepoEslint(eslint);
});

it.each(BYPASS_CASES)("绕过拦截：看板普通源码里 $label 必须被拦下", async (testCase) => {
  const rules = await lintRepoSnippetSyntaxOnly(eslint, testCase.code, BOARD_SOURCE_PATH);
  expect(rules, `${testCase.label} 不能是解析错误`).not.toContain("fatal");
  expect(rules, `${testCase.label} 必须触发存储限制`).toContain("no-restricted-syntax");
});

it.each(FALSE_POSITIVE_CASES)("防误报：$label 在看板普通源码里不得报错", async (testCase) => {
  const rules = await lintRepoSnippetSyntaxOnly(eslint, testCase.code, BOARD_SOURCE_PATH);
  expect(rules).toEqual([]);
});

it.each(ALLOWED_PATHS)("放行路径：%s 内允许使用各类存储访问写法", async (allowedPath) => {
  for (const testCase of BYPASS_CASES) {
    const rules = await lintRepoSnippetSyntaxOnly(eslint, testCase.code, allowedPath);
    expect(rules, `${allowedPath} 里 ${testCase.label} 不应触发存储限制`).not.toContain("no-restricted-syntax");
    expect(rules, `${allowedPath} 里 ${testCase.label} 不应触发存储全局限制`).not.toContain("no-restricted-globals");
  }
});

it("规则键不冲突：不再占用 no-restricted-properties，可与网络规则共存", async () => {
  const storageConfig = createBoardStorageRestrictionConfig(["**/*.test.{ts,tsx}"]);
  const rules = storageConfig.rules ?? {};
  expect(Object.hasOwn(rules, "no-restricted-properties")).toBe(false);
  expect(Object.hasOwn(rules, "no-restricted-globals")).toBe(true);
  expect(Object.hasOwn(rules, "no-restricted-syntax")).toBe(true);

  const combinedEslint = new ESLint({
    overrideConfigFile: true,
    baseConfig: [
      {
        files: ["apps/board/**/*.{ts,tsx}"],
        rules: {
          "no-restricted-properties": [
            "error",
            {
              object: "globalThis",
              property: "fetch",
              message: "禁止直接调用 globalThis.fetch",
            },
          ],
        },
      },
      storageConfig,
    ],
  });
  const results = await combinedEslint.lintText(
    "export const a = globalThis.fetch;\nexport const b = document.defaultView?.localStorage;\n",
    { filePath: BOARD_SOURCE_PATH },
  );
  const triggered = results.flatMap((res) => res.messages.map((msg) => msg.ruleId));
  expect(triggered).toContain("no-restricted-properties");
  expect(triggered).toContain("no-restricted-syntax");
});
