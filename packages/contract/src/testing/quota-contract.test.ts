// 验收测试：#769（#738 额度页 3/5）标准 1、2、3、4、6——共享额度契约、阈值与认号纯函数、出口邮箱兜底、双语原因词条。
// 新符号用命名空间读取并在运行时判型：功能未写时测试跑不过但能过类型检查与 lint，补齐导出后无需改动。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import * as contractNamespace from "../index.ts";

type UnknownFn = (...args: readonly unknown[]) => unknown;
type UnknownRecord = Readonly<Record<string, unknown>>;

const RESET_AT = "2026-12-18T10:00:00Z";
const UPDATED_AT = "2026-12-18T08:00:00Z";
const FAKE_EMAIL = "sample@example.test";
const OTHER_FAKE_EMAIL = "Other.Person+tag@sub.example.test";
const QUOTA_REASONS = [
  "not_configured", "command_not_found", "not_logged_in", "login_expired", "rate_limited",
  "free_plan", "timeout", "parse_error", "command_failed", "no_data",
] as const;
const SCHEMA_EXPORTS = [
  "QuotaWindowSchema", "QuotaUnavailableReasonSchema", "QuotaExtraPoolSchema", "QuotaAccountSchema",
  "QuotaProviderGroupSchema", "ListQuotaInputSchema", "ListQuotaOutputSchema",
] as const;
const FUNCTION_EXPORTS = [
  "classifyQuotaUsageLevel", "selectAccountQuotaWindowsForModel", "containsEmailLikeText", "scrubEmailFromQuotaOutput",
] as const;
const OBJECT_EXPORTS = ["contract", "listQuotaProcedure", "QUOTA_UNAVAILABLE_REASON_I18N_KEYS"] as const;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null;
}

function isUnknownFn(value: unknown): value is UnknownFn {
  return typeof value === "function";
}

function isContractRouter(value: unknown): value is contractNamespace.AnyContractRouter {
  return isRecord(value);
}

function exported(name: string): unknown {
  return Reflect.get(contractNamespace, name);
}

function requireSchema(name: string): z.ZodType {
  const value = exported(name);
  if (!(value instanceof z.ZodType)) {
    throw new Error(`@orca-board/contract 没有导出 Schema ${name}`);
  }
  return value;
}

function requireFunction(name: string): UnknownFn {
  const value = exported(name);
  if (!isUnknownFn(value)) {
    throw new Error(`@orca-board/contract 没有导出函数 ${name}`);
  }
  return value;
}

function requireRouter(name: string): contractNamespace.AnyContractRouter {
  const value = exported(name);
  if (!isContractRouter(value)) {
    throw new Error(`@orca-board/contract 没有导出契约 ${name}`);
  }
  return value;
}

function readPath(value: unknown, keys: readonly string[]): unknown {
  return keys.reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), value);
}

function serialize(value: unknown): string {
  return JSON.stringify([value]);
}

function measured(usedPct: number): UnknownRecord {
  return { status: "measured", usedPct, resetsAt: RESET_AT };
}

function sampleAccount(overrides: UnknownRecord = {}): UnknownRecord {
  return {
    accountId: "1", slotNumber: 1, shortName: "agy-lead", active: true, disabled: false, planLabel: "Pro",
    fiveHour: measured(12.5), sevenDay: { status: "not_reported" }, extraPools: [],
    status: "ok", unavailableReason: null, dataUpdatedAt: UPDATED_AT, lastKnownAt: null, retryAt: null,
    ...overrides,
  };
}

it("#769 标准 1：@orca-board/contract 导出唯一 contract、listQuotaProcedure、额度核心 Schema 与四个纯函数", () => {
  const missing = {
    schemas: SCHEMA_EXPORTS.filter((name) => !(exported(name) instanceof z.ZodType)),
    functions: FUNCTION_EXPORTS.filter((name) => !isUnknownFn(exported(name))),
    objects: OBJECT_EXPORTS.filter((name) => !isRecord(exported(name))),
  };
  expect(missing).toEqual({ schemas: [], functions: [], objects: [] });
});

it("#769 标准 1：validateContractMetadata(contract) 无违规，quota.list 为 GET /quota、仅交办人 bearer、exposeToAiCli: false", () => {
  const router = requireRouter("contract");
  expect(contractNamespace.validateContractMetadata(router)).toEqual([]);
  expect(contractNamespace.listContractProcedures(router).map((entry) => entry.keyPath)).toContain("quota.list");
  const procedure = exported("listQuotaProcedure");
  expect(readPath(procedure, ["~orpc", "route"])).toMatchObject({ method: "GET", path: "/quota" });
  expect(readPath(procedure, ["~orpc", "meta"])).toMatchObject({
    access: { auth: "bearer", allowedIdentities: ["owner"] },
    cli: { exposeToAiCli: false },
  });
});

it.each([
  { status: "measured", usedPct: 0, resetsAt: null },
  { status: "measured", usedPct: 42.5, resetsAt: RESET_AT },
  { status: "measured", usedPct: 100, resetsAt: RESET_AT },
  { status: "unlimited" },
  { status: "not_reported" },
  { status: "unavailable", reason: "rate_limited" },
])("#769 标准 2：QuotaWindowSchema 接受合法的 $status 窗口并原样保留状态", (window) => {
  const parsed = requireSchema("QuotaWindowSchema").safeParse(window);
  expect(parsed.success).toBe(true);
  expect(parsed.data).toEqual(window);
});

it.each([
  { label: "usedPct < 0", window: measured(-0.1) },
  { label: "usedPct > 100", window: measured(100.1) },
  { label: "usedPct 为 NaN", window: measured(Number.NaN) },
  { label: "measured 缺 usedPct", window: { status: "measured", resetsAt: RESET_AT } },
  { label: "unavailable 缺 reason", window: { status: "unavailable" } },
  { label: "unavailable 的 reason 不在固定枚举里", window: { status: "unavailable", reason: "quota_low" } },
  { label: "四态以外的 status", window: { status: "partial" } },
])("#769 标准 2：QuotaWindowSchema 拒绝非法窗口（$label）", ({ window }) => {
  expect(requireSchema("QuotaWindowSchema").safeParse(window).success).toBe(false);
});

it.each([
  ["email", FAKE_EMAIL],
  ["alias", "sample-alias"],
  ["organizationName", "Example Org"],
])("#769 标准 2：QuotaAccountSchema 严格模式拒绝未知字段 %s", (field, value) => {
  const schema = requireSchema("QuotaAccountSchema");
  expect(schema.safeParse(sampleAccount()).success).toBe(true);
  const parsed = schema.safeParse({ ...sampleAccount(), [field]: value });
  expect(parsed.success).toBe(false);
  expect(parsed.error?.issues.some((issue) => issue.code === "unrecognized_keys")).toBe(true);
});

it.each([
  { usedPct: 0, level: "normal" },
  { usedPct: 79.9, level: "normal" },
  { usedPct: 80, level: "high" },
  { usedPct: 99.9, level: "high" },
  { usedPct: 100, level: "exhausted" },
])("#769 标准 3：classifyQuotaUsageLevel 实测 usedPct=$usedPct 判为 $level", ({ usedPct, level }) => {
  expect(requireFunction("classifyQuotaUsageLevel")(measured(usedPct))).toBe(level);
});

const MAIN_MARKERS = ["11.25", "22.5"] as const;
const POOL_MARKERS = ["63.75", "87.5"] as const;

function agyAccount(withThirdPartyPool: boolean): UnknownRecord {
  const pool = { poolKey: "third_party", fiveHour: measured(63.75), sevenDay: measured(87.5) };
  return sampleAccount({
    fiveHour: measured(11.25),
    sevenDay: measured(22.5),
    extraPools: withThirdPartyPool ? [pool] : [],
  });
}

// 不绑返回值形状：只看选出来的结果里带的是哪一组窗口的用量。
function pickedWindows(account: UnknownRecord, modelName: string): { readonly main: string; readonly thirdParty: string } {
  const text = serialize(requireFunction("selectAccountQuotaWindowsForModel")(account, modelName));
  const coverage = (markers: readonly string[]): string => {
    const found = markers.filter((marker) => text.includes(marker)).length;
    return found === markers.length ? "all" : found === 0 ? "none" : "partial";
  };
  return { main: coverage(MAIN_MARKERS), thirdParty: coverage(POOL_MARKERS) };
}

it.each(["claude-sonnet-4-5", "gpt-oss-120b"])(
  "#769 标准 3：selectAccountQuotaWindowsForModel 在 agy 用第三方模型 %s 时选中 third_party 附加池",
  (modelName) => {
    expect(pickedWindows(agyAccount(true), modelName)).toEqual({ main: "none", thirdParty: "all" });
  },
);

it.each([
  { label: "agy 跑 Gemini 模型", withPool: true, modelName: "gemini-3-pro-high" },
  { label: "含第一方关键词的混合名称", withPool: true, modelName: "gemini-claude-bridge" },
  { label: "账号没有 third_party 附加池", withPool: false, modelName: "claude-sonnet-4-5" },
])("#769 标准 3：selectAccountQuotaWindowsForModel 无匹配时回落主窗口（$label）", ({ withPool, modelName }) => {
  expect(pickedWindows(agyAccount(withPool), modelName)).toEqual({ main: "all", thirdParty: "none" });
});

it.each([
  [FAKE_EMAIL, true],
  [`owner: ${OTHER_FAKE_EMAIL} (fake)`, true],
  ["agy-lead", false],
  ["Pro", false],
  [UPDATED_AT, false],
  ["", false],
])("#769 标准 4：containsEmailLikeText(%j) 返回 %s", (text, expected) => {
  expect(requireFunction("containsEmailLikeText")(text)).toBe(expected);
});

function sampleOutput(firstShortName: string, secondPlanLabel: string): UnknownRecord {
  const group = {
    provider: "agy", status: "ok", unavailableReason: null, dataUpdatedAt: UPDATED_AT,
    accounts: [
      sampleAccount({ shortName: firstShortName }),
      sampleAccount({ accountId: "2", slotNumber: 2, shortName: "agy-worker", planLabel: secondPlanLabel }),
    ],
  };
  return { providers: [group], fetchedAt: UPDATED_AT, cacheTtlSeconds: 180, nextManualRefreshAt: null };
}

function splitScrubResult(result: unknown): { readonly output: unknown; readonly report: readonly unknown[] } {
  if (!isRecord(result) || "providers" in result) {
    return { output: result, report: [] };
  }
  const entries = Object.entries(result);
  const outputEntry = entries.find(([, value]) => isRecord(value) && "providers" in value);
  return {
    output: outputEntry?.[1],
    report: entries.filter(([key]) => key !== outputEntry?.[0]).map(([, value]) => value),
  };
}

function reportsHit(report: readonly unknown[]): boolean {
  return report.some(
    (value) => value === true || (typeof value === "number" && value > 0) || (Array.isArray(value) && value.length > 0),
  );
}

it("#769 标准 4：scrubEmailFromQuotaOutput 发现任意字符串字段含邮箱形态时自动清除并报告命中", () => {
  const input = sampleOutput(FAKE_EMAIL, `Pro ${OTHER_FAKE_EMAIL}`);
  const result = requireFunction("scrubEmailFromQuotaOutput")(input);
  const { output, report } = splitScrubResult(result);
  expect(serialize(result)).not.toMatch(/@(?:sub\.)?example\.test/u);
  expect(reportsHit(report)).toBe(true);
  expect(output).toMatchObject({
    fetchedAt: UPDATED_AT,
    cacheTtlSeconds: 180,
    providers: [{ provider: "agy", accounts: [{ accountId: "1", fiveHour: measured(12.5) }, { accountId: "2" }] }],
  });
});

it("#769 标准 4：scrubEmailFromQuotaOutput 不含邮箱时原样通过且不报告命中", () => {
  const input = sampleOutput("agy-lead", "Pro");
  const { output, report } = splitScrubResult(requireFunction("scrubEmailFromQuotaOutput")(input));
  expect(output).toEqual(sampleOutput("agy-lead", "Pro"));
  expect(reportsHit(report)).toBe(false);
});

const I18N_ROOT = resolve(import.meta.dirname, "../../../i18n");
const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

function readQuotaEntries(locale: "zh-CN" | "en"): ReadonlyMap<string, string> {
  const source = readFileSync(resolve(I18N_ROOT, locale, "errors.ts"), "utf8");
  const pattern = /"(errors\.quota\.[a-z0-9_]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/gu;
  return new Map([...source.matchAll(pattern)].map((match) => [match[1] ?? "", match[2] ?? ""]));
}

it("#769 标准 6：QuotaUnavailableReasonSchema 收下 10 项原因码，QUOTA_UNAVAILABLE_REASON_I18N_KEYS 一一映射到 errors.quota.<reason>", () => {
  const schema = requireSchema("QuotaUnavailableReasonSchema");
  expect(QUOTA_REASONS.filter((reason) => !schema.safeParse(reason).success)).toEqual([]);
  expect(schema.safeParse("quota_low").success).toBe(false);
  const keys = exported("QUOTA_UNAVAILABLE_REASON_I18N_KEYS");
  expect(isRecord(keys) ? Object.keys(keys).sort() : []).toEqual([...QUOTA_REASONS].sort());
  expect(QUOTA_REASONS.filter((reason) => readPath(keys, [reason]) !== `errors.quota.${reason}`)).toEqual([]);
});

it.each(["zh-CN", "en"] as const)("#769 标准 6：%s/errors.ts 覆盖全部 10 项 errors.quota.* 且文字非空", (locale) => {
  const entries = readQuotaEntries(locale);
  const missing = QUOTA_REASONS.filter((reason) => (entries.get(`errors.quota.${reason}`) ?? "").trim().length === 0);
  expect(missing).toEqual([]);
});

const ZH_COPY_RULES: readonly (readonly [string, RegExp])[] = [
  ["称呼交办人用「你」不用「您」", /您/u],
  ["指代 AI 用「这个 AI」", /该\s*AI|目标\s*AI|(?<!其)[它他]/u],
  ["指代电脑用「对应电脑」", /那台电脑|目标电脑/u],
  ["统一用「撤掉」", /撤销/u],
  ["省略号用 … 不用 ...", /\.\.\./u],
  ["容量单位用 MiB", /\bMB\b/u],
  ["中英文、中文与数字之间留半角空格", /[\u4e00-\u9fff][A-Za-z0-9]|[A-Za-z0-9][\u4e00-\u9fff]/u],
  ["句尾不带「了、呢、啦、吧」", /[了呢啦吧](?:[。！？!?]|$)/u],
];

function glossaryAvoidProblems(text: string): readonly string[] {
  const glossary = readFileSync(resolve(REPO_ROOT, "GLOSSARY.md"), "utf8");
  const formal = [...glossary.matchAll(/^\*\*([^*]+)\*\*：/gmu)].map((match) => match[1] ?? "");
  const avoid = [...glossary.matchAll(/^_别说_：(.+)$/gmu)].flatMap((match) => (match[1] ?? "").split("、"));
  const masked = formal.reduce((acc, term) => acc.replaceAll(term, "\u0000"), text);
  return avoid
    .map((term) => term.trim())
    .filter((term) => term.length > 0)
    .filter((term) =>
      /^[A-Za-z]+$/u.test(term)
        ? new RegExp(`(?<![\\w.-])${term}(?![\\w.-])`, "iu").test(masked)
        : masked.includes(term),
    )
    .map((term) => `GLOSSARY.md 别说「${term}」`);
}

function quotaReasonKeysPresent(entries: ReadonlyMap<string, string>): boolean {
  return QUOTA_REASONS.every((reason) => entries.has(`errors.quota.${reason}`));
}

it("#769 标准 6：errors.quota.* 中文符合 docs/ui-copy.md 与 GLOSSARY.md", () => {
  const entries = readQuotaEntries("zh-CN");
  expect(quotaReasonKeysPresent(entries)).toBe(true);
  const problems = [...entries].flatMap(([key, text]) => [
    ...(/[\u4e00-\u9fff]/u.test(text) ? [] : [`${key}: 中文词典应写中文`]),
    ...ZH_COPY_RULES.filter(([, pattern]) => pattern.test(text)).map(([rule]) => `${key}: ${rule}`),
    ...glossaryAvoidProblems(text).map((problem) => `${key}: ${problem}`),
  ]);
  expect(problems).toEqual([]);
});

it("#769 标准 6：errors.quota.* 英文不夹中文、省略号用 …，并符合 GLOSSARY.md", () => {
  const entries = readQuotaEntries("en");
  expect(quotaReasonKeysPresent(entries)).toBe(true);
  const problems = [...entries].flatMap(([key, text]) => [
    ...(/[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/u.test(text) ? [`${key}: 英文词典夹了中文或全角标点`] : []),
    ...(/\.\.\./u.test(text) ? [`${key}: 省略号用 … 不用 ...`] : []),
    ...glossaryAvoidProblems(text).map((problem) => `${key}: ${problem}`),
  ]);
  expect(problems).toEqual([]);
});
