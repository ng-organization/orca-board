// #1045 验收测试（标准 4 ⑤ 跳过与多原因优先级、⑦ 整个 AI 程序额度不可用时退化）。
// 输入输出约定见 work-groups.account-ranking-1045.test.ts 文件头；跳过原因码照小单原文：
// no_target_binding / adapter_incompatible / account_is_default_login / recently_exhausted / account_disabled /
// account_quarantined / account_unusable / quota_exhausted / pool_rate_limited。
import { describe, expect, it } from "vitest";
import {
  agyBinding,
  isoIn,
  measured,
  quotaAccount,
  rank,
  unavailableQuotaAccount,
  type RankScenario,
} from "../testing/account-ranking-test-fixture.ts";

type Json = Record<string, unknown>;

interface SkipCase {
  readonly label: string;
  readonly account?: Json;
  readonly binding?: Json | null;
  readonly exclude?: readonly string[];
  readonly model?: string;
}

const THIRD_PARTY_LIMITED = [{
  poolKey: "third_party", label: "Third-Party", fiveHour: measured(10, 2), sevenDay: measured(30, 72),
  rateLimited: true, rateLimitedUntil: isoIn(1),
}];

function withCandidate(item: SkipCase): RankScenario {
  const binding = item.binding === undefined ? agyBinding("agy-x", "5") : item.binding;
  return {
    pool: ["agy-x", "agy-k"],
    bindings: [agyBinding("agy-k", "1"), ...(binding === null ? [] : [binding])],
    accounts: [quotaAccount("1"), quotaAccount("5", item.account ?? {})],
    excludeAccountAliases: item.exclude ?? [],
    ...(item.model !== undefined ? { model: item.model } : {}),
  };
}

const SKIPPED: readonly (SkipCase & { readonly reason: string })[] = [
  { label: "5 小时窗口未重置且 >= 上限", account: { fiveHour: measured(96, 2) }, reason: "quota_exhausted" },
  { label: "7 天窗口恰好等于上限", account: { sevenDay: measured(95, 48) }, reason: "quota_exhausted" },
  { label: "数据过旧但窗口未重置且已达上限", account: { dataUpdatedAt: isoIn(-3), sevenDay: measured(99, 48) }, reason: "quota_exhausted" },
  { label: "limitedPools 冷却未过期（主列）", account: { rateLimited: true, rateLimitedUntil: isoIn(1) }, reason: "pool_rate_limited" },
  { label: "limitedPools 冷却未过期（跑 claude 模型看第三方池）", account: { extraPools: THIRD_PARTY_LIMITED }, model: "claude-opus-5-5", reason: "pool_rate_limited" },
  { label: "quarantined", account: { quarantined: true }, reason: "account_quarantined" },
  { label: "disabled", account: { disabled: true }, reason: "account_disabled" },
  ...["login_expired", "not_logged_in", "free_plan"].map((why) => ({
    label: `账号不可用（${why}）`, account: unavailableQuotaAccount("5", why), reason: "account_unusable",
  })),
  {
    label: "绑定显式写 --require-session 且是当前默认登录",
    account: { active: true }, binding: agyBinding("agy-x", "5", { extraArgs: ["--require-session"] }), reason: "account_is_default_login",
  },
  { label: "在 excludeAccountAliases 中", exclude: ["agy-x"], reason: "recently_exhausted" },
  { label: "目标设备没有绑定", binding: null, reason: "no_target_binding" },
  { label: "绑定适配与 AI 程序不兼容", binding: agyBinding("agy-x", "5", { adapter: "cswap" }), reason: "adapter_incompatible" },
];

const ALLOWED: readonly SkipCase[] = [
  { label: "limitedPools 冷却已过期", account: { rateLimited: true, rateLimitedUntil: isoIn(-0.1) } },
  { label: "第三方池限流但跑 gemini 模型（目标池是主列）", account: { extraPools: THIRD_PARTY_LIMITED } },
  { label: "当前默认登录但绑定没写 --require-session", account: { active: true } },
  { label: "写了 --require-session 但不是当前默认登录", binding: agyBinding("agy-x", "5", { extraArgs: ["--require-session"] }) },
];

describe("标准 4 ⑤：不可挑的号跳过并记原因", () => {
  it.each(SKIPPED)("标准 4 ⑤ $label → 跳过，原因 $reason", (item) => {
    const result = rank(withCandidate(item));
    expect(result.ranked.map((candidate) => candidate.accountAlias)).toEqual(["agy-k"]);
    expect(result.skipped).toEqual([expect.objectContaining({ accountAlias: "agy-x", reason: item.reason })]);
    expect(result.skipped[0]?.allReasons).toContain(item.reason);
  });

  it.each(ALLOWED)("标准 4 ⑤ $label → 照常参选", (item) => {
    const result = rank(withCandidate(item));
    expect(result.skipped).toEqual([]);
    expect(result.ranked.map((candidate) => candidate.accountAlias)).toContain("agy-x");
  });
});

const PRIORITY_CASES: readonly (SkipCase & { readonly reason: string; readonly all: readonly string[] })[] = [
  {
    label: "排除 + 隔离 + 用满 + 限流",
    account: { quarantined: true, fiveHour: measured(99, 2), rateLimited: true, rateLimitedUntil: isoIn(1) }, exclude: ["agy-x"],
    reason: "recently_exhausted", all: ["recently_exhausted", "account_quarantined", "quota_exhausted", "pool_rate_limited"],
  },
  {
    label: "隔离 + 用满 + 限流",
    account: { quarantined: true, fiveHour: measured(99, 2), rateLimited: true, rateLimitedUntil: isoIn(1) },
    reason: "account_quarantined", all: ["account_quarantined", "quota_exhausted", "pool_rate_limited"],
  },
  {
    label: "用满 + 限流",
    account: { sevenDay: measured(97, 30), rateLimited: true, rateLimitedUntil: isoIn(1) },
    reason: "quota_exhausted", all: ["quota_exhausted", "pool_rate_limited"],
  },
  {
    label: "默认登录 + 排除",
    account: { active: true }, binding: agyBinding("agy-x", "5", { extraArgs: ["--require-session"] }), exclude: ["agy-x"],
    reason: "account_is_default_login", all: ["account_is_default_login", "recently_exhausted"],
  },
];

describe("标准 4 ⑤：多原因同时命中时按固定优先级定主原因，并记下全部原因", () => {
  it.each(PRIORITY_CASES)("标准 4 ⑤ $label → 主原因 $reason", (item) => {
    const skipped = rank(withCandidate(item)).skipped;
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.reason).toBe(item.reason);
    expect(skipped[0]?.allReasons).toEqual(expect.arrayContaining([...item.all]));
  });
});

describe("标准 4 ⑦：整个 AI 程序额度不可用", () => {
  it("标准 4 ⑦ 全体池内号按负载 + 配置顺序排，禁止借号，挑号依据标 quotaDataStatus = unavailable", () => {
    const result = rank({
      pool: ["agy-a", "agy-b", "agy-c"],
      bindings: [
        agyBinding("agy-a", "1"), agyBinding("agy-b", "2"), agyBinding("agy-c", "3"),
        agyBinding("agy-lend", "8", { lendable: true }),
      ],
      quotaUnavailable: true,
      allowBorrowExpiring: true,
      loads: { "agy-a": [1, 1] },
    });
    expect(result.ranked.map((candidate) => candidate.accountAlias)).toEqual(["agy-b", "agy-c", "agy-a"]);
    expect(result.ranked.every((candidate) => !candidate.borrowedExpiring)).toBe(true);
    expect(result.skipped).toEqual([]);
    expect(result.record["quotaDataStatus"]).toBe("unavailable");
  });
});
