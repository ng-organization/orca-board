import { expect, it } from "vitest";
import * as i18nEntry from "./index.ts";
import {
  SUPPORTED_LOCALES,
  createTranslator,
  defineTranslation,
  enMessages,
  extractPlaceholderNames,
  formatDate,
  formatNumber,
  formatRelativeTime,
  zhCnMessages,
  type LocalizedText,
} from "./index.ts";

const sampleZh = {
  "common.ok": "确定",
  "common.greeting": "你好，{name}",
  "common.questions": "共 {count} 个问题，来自 {project}",
  "errors.message.rate_limited": "请求过于频繁，请 {seconds} 秒后重试",
} as const;

const sampleEn = defineTranslation<typeof sampleZh>()({
  "common.ok": "OK",
  "common.greeting": "Hello, {name}",
  "common.questions": {
    zero: "No questions ({count}) in {project}",
    one: "{project} has {count} question",
    other: "{project} has {count} questions",
  },
  "errors.message.rate_limited": "Too many requests; retry in {seconds}s",
});

it("支持 zh-CN 与 en 两种语言，且默认词典汇总导出可用", () => {
  expect(SUPPORTED_LOCALES).toEqual(["zh-CN", "en"]);
  const zhKeys = Object.keys(zhCnMessages).sort();
  const enKeys = Object.keys(enMessages).sort();
  expect(zhKeys).toEqual(enKeys);
  expect(zhKeys.length).toBeGreaterThan(0);
});

it("extractPlaceholderNames 提取并排序去重占位符", () => {
  expect(extractPlaceholderNames("确定")).toEqual([]);
  expect(extractPlaceholderNames("{project} 有 {count} 个问题（{project}）")).toEqual([
    "count",
    "project",
  ]);
});

it("createTranslator 支持静态文案、插值、不同语序与原生 Intl.PluralRules 复数", () => {
  const translator = createTranslator({
    "zh-CN": sampleZh,
    en: sampleEn,
  });

  const zhOk: LocalizedText = translator.t("zh-CN", "common.ok");
  const enOk: LocalizedText = translator.t("en", "common.ok");
  expect(zhOk).toBe("确定");
  expect(enOk).toBe("OK");

  expect(translator.t("zh-CN", "common.greeting", { name: "Ada" })).toBe("你好，Ada");
  expect(translator.t("en", "common.greeting", { name: "Ada" })).toBe("Hello, Ada");

  expect(
    translator.t("zh-CN", "common.questions", { count: 1, project: "orca" }),
  ).toBe("共 1 个问题，来自 orca");
  expect(
    translator.t("en", "common.questions", { count: 0, project: "orca" }),
  ).toBe("No questions (0) in orca");
  expect(
    translator.t("en", "common.questions", { count: 1, project: "orca" }),
  ).toBe("orca has 1 question");
  expect(
    translator.t("en", "common.questions", { count: 3, project: "orca" }),
  ).toBe("orca has 3 questions");

  expect(translator.hasKey("common.ok")).toBe(true);
  expect(translator.hasKey("common.missing")).toBe(false);
});

it("Intl 辅助函数产出带 LocalizedText 类型的日期、数字与相对时间", () => {
  const utcMidnight = Date.UTC(2026, 11, 6, 0, 0, 0);
  const zhDate: LocalizedText = formatDate("zh-CN", utcMidnight, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "UTC",
  });
  const enDate: LocalizedText = formatDate("en", utcMidnight, {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  expect(zhDate).toContain("2026");
  expect(enDate).toContain("2026");

  const enNum: LocalizedText = formatNumber("en", 12345);
  expect(enNum).toBe("12,345");

  const enRel: LocalizedText = formatRelativeTime("en", -5, "minute");
  const zhRel: LocalizedText = formatRelativeTime("zh-CN", -5, "minute");
  expect(enRel).toContain("5");
  expect(zhRel).toContain("5");
});

it("按键后失败提示绝不谎称「未发送任何按键 / No keys were sent」", () => {
  for (const key of [
    "questions.mismatch_post_key_send_failed",
    "questions.mismatch_post_key_screen_read_failed",
    "questions.mismatch_unchanged_after_keys",
  ] as const) {
    expect(zhCnMessages[key]).not.toContain("未发送任何按键");
    expect(enMessages[key]).not.toContain("No keys were sent");
  }
});

it("包入口不导出 stampLocalizedText", () => {
  expect(Object.hasOwn(i18nEntry, "stampLocalizedText")).toBe(false);
});
