import { expect, it } from "vitest";
import { enMessages, zhCnMessages } from "./index.ts";

// #943 验收测试第 5 条（词典部分）：对话页头新增的 conversation.* 词条中英都有、思考强度五档用定好的字；
// 额度相关的字直接复用 quota.*，不另造同义键；新词条照 docs/ui-copy.md 中英文与数字之间留半角空格、短标签不加句号。
// 只按键名读词典（新键还没写时这里照样能过类型检查）。

const ZH: Readonly<Record<string, unknown>> = zhCnMessages;
const EN: Readonly<Record<string, unknown>> = enMessages;

const EFFORT_AND_TITLE: Readonly<Record<string, readonly [string, string]>> = {
  "conversation.effort_low": ["低", "Low"],
  "conversation.effort_medium": ["中", "Medium"],
  "conversation.effort_high": ["高", "High"],
  "conversation.effort_xhigh": ["超高", "XHigh"],
  "conversation.effort_max": ["最高", "Max"],
  "conversation.context_sheet_title": ["模型与用量", "Model & usage"],
};

const SHORT_LABEL_KEYS = [
  "conversation.effort_label", ...Object.keys(EFFORT_AND_TITLE), "conversation.context_sheet_close", "conversation.detail_model",
  "conversation.detail_context", "conversation.detail_account_quota",
];

const NEW_KEYS = [
  ...SHORT_LABEL_KEYS, "conversation.detail_context_ratio", "conversation.detail_context_unreported_by_provider",
  "conversation.detail_context_unreported", "conversation.context_trigger_label", "conversation.context_trigger_alert_label",
  "conversation.context_trigger_unreported_label", "conversation.context_trigger_unreported_alert_label",
];

/** 页头详情里复用的额度文案：quota.* 以外的键不许跟它们一字不差（那就是另造的同义键）。 */
const REUSED_QUOTA_KEYS = [
  "quota.account_label_named", "quota.account_label_slot", "quota.account_label_default", "quota.extra_pool_third_party",
  "quota.window_five_hour", "quota.window_seven_day", "quota.window_pct", "quota.window_unlimited", "quota.window_not_reported",
  "quota.window_reset_at", "quota.window_reset_date_at", "quota.provider_not_configured", "quota.account_unavailable",
  "quota.account_unavailable_with_reason",
];

const placeholders = (text: unknown): readonly string[] =>
  typeof text === "string" ? [...text.matchAll(/\{(\w+)\}/gu)].map((m) => m[1] ?? "").sort() : [];

it("#943 第 5 条：思考强度五档与详情标题中英文都是定好的字（低/中/高/超高/最高 ↔ Low/Medium/High/XHigh/Max，模型与用量 ↔ Model & usage）", () => {
  const actual = Object.fromEntries(Object.keys(EFFORT_AND_TITLE).map((key) => [key, [ZH[key], EN[key]]]));
  expect(actual).toEqual(EFFORT_AND_TITLE);
});

it("#943 第 5 条：页头新增的 conversation.* 词条中英都有、都是非空字符串，占位符两边一致", () => {
  const broken = NEW_KEYS.filter((key) => {
    const [zh, en] = [ZH[key], EN[key]];
    return typeof zh !== "string" || typeof en !== "string" || zh.trim() === "" || en.trim() === "" || placeholders(zh).join() !== placeholders(en).join();
  });
  expect(broken, "缺失、为空或中英占位符不一致的键").toEqual([]);
});

it("#943 第 5 条：额度文字复用 quota.*，quota.* 以外没有跟它们一字不差的键（不造重复同义键）", () => {
  const duplicates = [ZH, EN].flatMap((dict) => REUSED_QUOTA_KEYS.flatMap((quotaKey) => {
    const value = dict[quotaKey];
    if (typeof value !== "string") return [`${quotaKey} 不在词典里了`];
    return Object.entries(dict).filter(([key, text]) => !key.startsWith("quota.") && text === value).map(([key]) => `${key} = ${quotaKey}（${value}）`);
  }));
  expect(duplicates).toEqual([]);
});

it("#943 第 5 条：新词条照 docs/ui-copy.md——中文与英文 / 数字之间留半角空格，短标签不以句号结尾", () => {
  const cramped = NEW_KEYS.flatMap((key) => {
    const zh = ZH[key];
    if (typeof zh !== "string") return [`${key} 缺失`];
    const flat = zh.replace(/\{\w+\}/gu, "X");
    return /\p{Script=Han}[A-Za-z0-9]|[A-Za-z0-9]\p{Script=Han}/u.test(flat) ? [`${key}: ${zh}`] : [];
  });
  expect(cramped, "中英文或数字之间没留空格的中文词条").toEqual([]);
  const dotted = SHORT_LABEL_KEYS.flatMap((key) => [ZH[key], EN[key]].filter((text) => typeof text === "string" && /[。.]$/u.test(text)).map((text) => `${key}: ${String(text)}`));
  expect(dotted, "以句号结尾的短标签").toEqual([]);
});
