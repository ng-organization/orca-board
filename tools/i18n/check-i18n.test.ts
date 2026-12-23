import { expect, it } from "vitest";
import { checkI18n, formatViolationReport, type I18nCheckSource } from "./check-i18n.ts";

function createMemoryI18nSource(
  files: Readonly<Record<string, string>>,
): I18nCheckSource {
  return {
    listTrackedFiles: () => Promise.resolve(Object.keys(files)),
    readTrackedFileText: (filePath) => Promise.resolve(files[filePath] ?? null),
  };
}

const VALID_MULTI_FEATURE_FILES: Readonly<Record<string, string>> = {
  "packages/i18n/zh-CN/common.ts": [
    "export const zhCnCommon = {",
    '  "common.ok": "确定",',
    '  "common.questions": "共 {count} 个问题，来自 {project}",',
    "} as const;",
  ].join("\n"),
  "packages/i18n/zh-CN/errors.ts": [
    "export const zhCnErrors = {",
    '  "errors.message.auth_required": "需要凭证",',
    "} as const;",
  ].join("\n"),
  "packages/i18n/zh-CN/index.ts": [
    'import { zhCnCommon } from "./common.ts";',
    'import { zhCnErrors } from "./errors.ts";',
    "export const zhCnMessages = { ...zhCnCommon, ...zhCnErrors } as const;",
  ].join("\n"),
  "packages/i18n/en/common.ts": [
    'import { defineTranslation } from "../src/types.ts";',
    'import type { zhCnCommon } from "../zh-CN/common.ts";',
    "export const enCommon = defineTranslation<typeof zhCnCommon>()({",
    '  "common.ok": "OK",',
    '  "common.questions": {',
    '    one: "{project} has {count} question",',
    '    other: "{project} has {count} questions",',
    "  },",
    "});",
  ].join("\n"),
  "packages/i18n/en/errors.ts": [
    'import { defineTranslation } from "../src/types.ts";',
    'import type { zhCnErrors } from "../zh-CN/errors.ts";',
    "export const enErrors = defineTranslation<typeof zhCnErrors>()({",
    '  "errors.message.auth_required": "Authentication required",',
    "});",
  ].join("\n"),
  "packages/i18n/en/index.ts": [
    'import { defineTranslation } from "../src/types.ts";',
    'import type { zhCnMessages } from "../zh-CN/index.ts";',
    'import { enCommon } from "./common.ts";',
    'import { enErrors } from "./errors.ts";',
    "export const enMessages = defineTranslation<typeof zhCnMessages>()({ ...enCommon, ...enErrors });",
  ].join("\n"),
  "apps/board/src/App.tsx": [
    'const a = "common.ok";',
    'const b = "common.questions";',
    "export const used = [a, b];",
  ].join("\n"),
  "packages/contract/src/api-definition/errors.ts": [
    'export const ERROR_KEYS = { auth_required: "errors.message.auth_required" } as const;',
  ].join("\n"),
};

it("正常通过：多文件双语词典键对齐、占位符一致、已汇总且全部被产品源码引用", async () => {
  const result = await checkI18n(createMemoryI18nSource(VALID_MULTI_FEATURE_FILES));
  expect(result.ok).toBe(true);
  expect(result.featureFileCount).toBe(2);
  expect(result.keyCount).toBe(3);
  expect(result.scannedSourceFiles).toBe(2);
  expect(result.violations).toEqual([]);
});

it("拦下缺文件、未汇总、漏键、多键、占位符不一致、英文残留中文、空值与未用键", async () => {
  const brokenFiles: Record<string, string> = {
    ...VALID_MULTI_FEATURE_FILES,
    "packages/i18n/zh-CN/extra_only_zh.ts": 'export const zhExtra = { "extra_only_zh.a": "甲" } as const;\n',
    "packages/i18n/en/common.ts": [
      "export const enCommon = {",
      '  "common.ok": "确定",',
      '  "common.questions": "{project} has {total} questions",',
      '  "common.extra": "Extra key",',
      "} as const;",
    ].join("\n"),
    "packages/i18n/zh-CN/errors.ts": [
      "export const zhCnErrors = {",
      '  "errors.message.auth_required": "需要凭证",',
      '  "errors.message.unused_key": "未用文案",',
      '  "errors.message.empty_val": "   ",',
      "} as const;",
    ].join("\n"),
    "packages/i18n/en/errors.ts": [
      "export const enErrors = {",
      '  "errors.message.auth_required": "Auth required",',
      '  "errors.message.empty_val": "Non empty",',
      "} as const;",
    ].join("\n"),
    "packages/i18n/en/index.ts": [
      'import { enCommon } from "./common.ts";',
      "export const enMessages = { ...enCommon } as const;",
    ].join("\n"),
  };

  const result = await checkI18n(createMemoryI18nSource(brokenFiles));
  expect(result.ok).toBe(false);
  const report = result.violations.map((v) => v.message).join("\n");
  expect(report).toContain("缺少与 packages/i18n/zh-CN/extra_only_zh.ts 对应的英文词典文件");
  expect(report).toContain('未导入功能词典 "./errors.ts"');
  expect(report).toContain("含中文字符");
  expect(report).toContain("占位符不一致");
  expect(report).toContain("多出未在中文词典定义的键");
  expect(report).toContain('英文词典缺少键 "errors.message.unused_key"');
  expect(report).toContain("不能为空字符串");
  expect(report).toContain('词典键 "errors.message.unused_key" 未在 apps/ 或 packages/ 产品源码中使用');
});

it("测试文件里的引用不算产品源码使用，未用键照样被拦", async () => {
  const files: Record<string, string> = {
    ...VALID_MULTI_FEATURE_FILES,
    "apps/board/src/App.tsx": 'export const onlyOk = "common.ok";\n',
    "apps/board/src/App.test.tsx": 'export const fakeUse = "common.questions";\n',
  };
  const result = await checkI18n(createMemoryI18nSource(files));
  expect(result.ok).toBe(false);
  expect(result.violations.map((v) => v.message).join("\n")).toContain(
    '词典键 "common.questions" 未在 apps/ 或 packages/ 产品源码中使用',
  );
});

it("拦下 packages/i18n/ 下未登记文件或子目录、index.ts 直接声明词条以及 *.spec.* 未登记测试后缀", async () => {
  const result = await checkI18n(
    createMemoryI18nSource({
      ...VALID_MULTI_FEATURE_FILES,
      "packages/i18n/stray.ts": "export const x = 1;\n",
      "packages/i18n/extra/foo.ts": "export const y = 2;\n",
      "packages/i18n/src/never-runs.spec.ts": 'throw new Error("never runs");\n',
      "packages/i18n/zh-CN/index.ts": [
        'import { zhCnCommon } from "./common.ts";',
        'import { zhCnErrors } from "./errors.ts";',
        "export const zhCnMessages = {",
        "  ...zhCnCommon,",
        "  ...zhCnErrors,",
        '  BadKeyInIndex: "直接塞进 index.ts 的词条",',
        "} as const;",
      ].join("\n"),
      "packages/i18n/en/index.ts": [
        'import { enCommon } from "./common.ts";',
        'import { enErrors } from "./errors.ts";',
        'const localSneak = { "common.sneak": "Sneak" } as const;',
        "export const enMessages = { ...enCommon, ...enErrors, ...localSneak } as const;",
      ].join("\n"),
    }),
  );
  expect(result.ok).toBe(false);
  const report = result.violations.map((v) => v.message).join("\n");
  expect(report).toContain("packages/i18n/stray.ts");
  expect(report).toContain("packages/i18n/extra/foo.ts");
  expect(report).toContain("*.test.");
  expect(report).toContain("只允许展开已导入的功能词典模块");
  expect(report).toContain("非功能模块标识符");
});

it("含 Unicode 转义的键引用不被快筛漏认，且多文件并发读取统计与结果稳定", async () => {
  const result = await checkI18n(
    createMemoryI18nSource({
      "packages/i18n/zh-CN/common.ts": 'export const zhCnCommon = { "common.ok": "确定", "common.unused": "闲置" } as const;\n',
      "packages/i18n/en/common.ts": 'export const enCommon = { "common.ok": "OK", "common.unused": "Unused" } as const;\n',
      "packages/i18n/zh-CN/index.ts": 'import { zhCnCommon } from "./common.ts";\nexport const zhCnMessages = { ...zhCnCommon } as const;\n',
      "packages/i18n/en/index.ts": 'import { enCommon } from "./common.ts";\nexport const enMessages = { ...enCommon } as const;\n',
      "apps/board/src/clean.ts": 'export const label = "no-keys-here";\n',
      "apps/board/src/escaped.ts": 'export const k = "\\u0063ommon.ok";\n',
    }),
  );
  expect(result.ok).toBe(false);
  expect(result.scannedSourceFiles).toBe(2);
  expect(result.violations.map((v) => v.message)).toEqual([
    expect.stringContaining('"common.unused"'),
  ]);
});

const ZH_PART = "packages/i18n/zh-CN/watchdog.part.ts";
const EN_PART = "packages/i18n/en/watchdog.part.ts";

const FILES_WITH_PART_PAIR: Readonly<Record<string, string>> = {
  ...VALID_MULTI_FEATURE_FILES,
  [ZH_PART]: [
    "export const part = {",
    '  "watchdog.title": "**看门狗。**盯着没动静的 AI",',
    '  "watchdog.idle": "{name}（{minutes} 分钟没动静）",',
    "} as const;",
  ].join("\n"),
  [EN_PART]: [
    'import { defineTranslation } from "../src/types.ts";',
    'import type { part as zhCnPart } from "../zh-CN/watchdog.part.ts";',
    "export const part = defineTranslation<typeof zhCnPart>()({",
    '  "watchdog.title": "**Watchdog.** Watches idle agents",',
    '  "watchdog.idle": "{name} (idle for {minutes} min)",',
    "});",
  ].join("\n"),
  "apps/board/src/watchdog.ts": 'export const used = ["watchdog.title", "watchdog.idle"];\n',
};

async function reportLines(
  overrides: Readonly<Record<string, string>>,
  removed: readonly string[] = [],
): Promise<readonly string[]> {
  const files = Object.fromEntries(
    Object.entries({ ...FILES_WITH_PART_PAIR, ...overrides }).filter(([path]) => !removed.includes(path)),
  );
  const { ok, violations } = await checkI18n(createMemoryI18nSource(files));
  expect(ok).toBe(violations.length === 0);
  return violations.map((violation) => formatViolationReport([violation]));
}

function linesWith(lines: readonly string[], ...needles: readonly string[]): readonly string[] {
  return lines.filter((line) => needles.every((needle) => line.includes(needle)));
}

it("第 5 条：成对的词典小文件不登记进 index.ts 也通过，键照样计入总数", async () => {
  expect(await reportLines({})).toEqual([]);
  const result = await checkI18n(createMemoryI18nSource(FILES_WITH_PART_PAIR));
  expect(result.keyCount).toBe(5);
});

it("第 5 条：词典小文件只有一种语言时拦下，写明缺的是哪份文件", async () => {
  expect(linesWith(await reportLines({}, [EN_PART]), EN_PART)).not.toEqual([]);
  expect(linesWith(await reportLines({}, [ZH_PART]), ZH_PART)).not.toEqual([]);
});

it("第 5 条：词典小文件两种语言的键或占位符不一样时拦下，写明文件和键", async () => {
  const lines = await reportLines({
    [EN_PART]: [
      "export const part = {",
      '  "watchdog.idle": "{name} (idle for {hours} h)",',
      '  "watchdog.extra": "Extra",',
      "} as const;",
    ].join("\n"),
  });
  expect(linesWith(lines, EN_PART, '"watchdog.title"')).not.toEqual([]);
  expect(linesWith(lines, EN_PART, '"watchdog.extra"')).not.toEqual([]);
  expect(linesWith(lines, EN_PART, '"watchdog.idle"', "{minutes}", "{hours}")).not.toEqual([]);
});

it("第 5 条：词典小文件的键跟普通词典文件重复时拦下，两份文件都写明", async () => {
  const lines = await reportLines({
    "packages/i18n/zh-CN/common.part.ts": 'export const part = { "common.ok": "好的" } as const;\n',
    "packages/i18n/en/common.part.ts": 'export const part = { "common.ok": "Fine" } as const;\n',
  });
  expect(
    linesWith(lines, '"common.ok"', "packages/i18n/zh-CN/common.part.ts", "packages/i18n/zh-CN/common.ts"),
  ).not.toEqual([]);
});

it("第 5 条：有词典小文件时，普通词典文件没登记进 index.ts 照旧拦下，且只报它", async () => {
  const lines = await reportLines({
    "packages/i18n/zh-CN/extra.ts": 'export const zhCnExtra = { "extra.title": "多出来的" } as const;\n',
    "packages/i18n/en/extra.ts": 'export const enExtra = { "extra.title": "Extra" } as const;\n',
    "apps/board/src/extra.ts": 'export const used = "extra.title";\n',
  });
  expect(lines).toEqual([
    expect.stringMatching(/^packages\/i18n\/en\/index\.ts:.*"\.\/extra\.ts"/u),
    expect.stringMatching(/^packages\/i18n\/zh-CN\/index\.ts:.*"\.\/extra\.ts"/u),
  ]);
});
