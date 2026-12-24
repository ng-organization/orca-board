import { REASONING_EFFORTS, type GetAgentQuotaOutput, type QuotaWindow } from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  computeEffectiveHasHighUsage,
  formatCompactTokens,
  formatContextTriggerAriaLabel,
  formatContextUnreportedHint,
  formatQuotaAsOfLabel,
  formatReasoningEffortLabel,
  isAgentQuotaStale,
  resolveContextUsageDisplay,
} from "./context-usage-format.ts";

const NOW_MS = Date.parse("2026-12-19T08:00:00.000Z");
const LATER = "2026-12-19T10:00:00.000Z";
const isoBefore = (ms: number): string => new Date(NOW_MS - ms).toISOString();
const measured = (usedPct: number, resetsAt: string | null = LATER): QuotaWindow => ({ status: "measured", usedPct, resetsAt });

function selfReported(overrides: Partial<GetAgentQuotaOutput> = {}): GetAgentQuotaOutput {
  return {
    agentId: "m1:t1", provider: "claude_code", status: "matched", unavailableReason: null,
    source: "session_self_reported", accountId: null, slotNumber: null, shortName: null, poolKey: null,
    fiveHour: measured(30), sevenDay: measured(40), hasHighUsage: false,
    dataUpdatedAt: isoBefore(60_000), staleAt: LATER, stale: false, fetchedAt: isoBefore(0),
    ...overrides,
  };
}

it.each([
  { locale: "zh-CN", words: ["低", "中", "高", "超高", "最高"] },
  { locale: "en", words: ["Low", "Medium", "High", "XHigh", "Max"] },
] as const)("names all five reasoning efforts in $locale", ({ locale, words }) => {
  expect(REASONING_EFFORTS.map((effort) => formatReasoningEffortLabel(locale, effort))).toEqual(words);
});

it.each([
  { usedPct: 69.4, displayPct: 69, level: "normal" },
  { usedPct: 69.5, displayPct: 70, level: "warning" },
  { usedPct: 89.4, displayPct: 89, level: "warning" },
  { usedPct: 89.5, displayPct: 90, level: "critical" },
])("grades $usedPct% context usage by the rounded $displayPct% it shows", ({ usedPct, displayPct, level }) => {
  expect(resolveContextUsageDisplay({ usedTokens: 1, maxTokens: 1_000_000, usedPct })).toMatchObject({ displayPct, level });
});

it.each([
  [Number.NaN, "0"], [-5, "0"], [999, "999"], [9_949, "9.9k"], [9_950, "10k"], [999_499, "999k"], [999_500, "1M"], [12_400_000, "12M"],
])("formats %d tokens as %s", (tokens, text) => {
  expect(formatCompactTokens(tokens)).toBe(text);
});

it.each([
  { ageMs: 59_999, zh: "截至刚刚", en: "As of just now" },
  { ageMs: 60_000, zh: "截至 1 分钟前", en: "As of 1m ago" },
  { ageMs: 3_599_999, zh: "截至 59 分钟前", en: "As of 59m ago" },
  { ageMs: 3_600_000, zh: "截至 1 小时前", en: "As of 1h ago" },
  { ageMs: 86_400_000, zh: "截至 1 天前", en: "As of 1d ago" },
  { ageMs: -60_000, zh: "截至刚刚", en: "As of just now" },
])("labels quota received $ageMs ms ago as $en", ({ ageMs, zh, en }) => {
  expect(formatQuotaAsOfLabel("zh-CN", isoBefore(ageMs), NOW_MS)).toBe(zh);
  expect(formatQuotaAsOfLabel("en", isoBefore(ageMs), NOW_MS)).toBe(en);
});

it("omits the age label for a missing or malformed timestamp", () => {
  expect(formatQuotaAsOfLabel("en", null, NOW_MS)).toBeNull();
  expect(formatQuotaAsOfLabel("en", "not-a-timestamp", NOW_MS)).toBeNull();
});

it("expires self-reported quota only after staleAt and otherwise trusts the server flag", () => {
  const quota = selfReported({ staleAt: isoBefore(0) });
  expect(isAgentQuotaStale(quota, NOW_MS)).toBe(false);
  expect(isAgentQuotaStale(quota, NOW_MS + 1)).toBe(true);
  expect(isAgentQuotaStale({ ...quota, stale: true }, 0)).toBe(true);
  expect(isAgentQuotaStale({ ...quota, source: "account_pool", stale: false }, NOW_MS + 1)).toBe(false);
  expect(isAgentQuotaStale(null, NOW_MS)).toBe(false);
});

it.each([
  { what: "79.9% stays normal", quota: selfReported({ fiveHour: measured(79.9) }), high: false },
  { what: "80% is high", quota: selfReported({ fiveHour: measured(80) }), high: true },
  { what: "a high 7d window is enough", quota: selfReported({ sevenDay: measured(85) }), high: true },
  { what: "a reset window no longer counts", quota: selfReported({ fiveHour: measured(96, isoBefore(0)) }), high: false },
  { what: "expired quota never counts", quota: selfReported({ sevenDay: measured(85), staleAt: isoBefore(1) }), high: false },
  { what: "an unmatched account never counts", quota: selfReported({ status: "unavailable", unavailableReason: "account_not_identified", hasHighUsage: true }), high: false },
  { what: "account pool quota follows the server", quota: selfReported({ source: "account_pool", hasHighUsage: true }), high: true },
])("judges high quota usage: $what", ({ quota, high }) => {
  expect(computeEffectiveHasHighUsage(quota, NOW_MS)).toBe(high);
});

it("falls back to the server's high-usage flag without a valid clock", () => {
  expect(computeEffectiveHasHighUsage(selfReported({ hasHighUsage: true }))).toBe(true);
  expect(computeEffectiveHasHighUsage(null, NOW_MS)).toBe(false);
});

it.each([
  { what: "the higher window", fiveHour: measured(81), sevenDay: measured(92.7), alert: "7d quota 92% used" },
  { what: "5h on a tie", fiveHour: measured(85), sevenDay: measured(85), alert: "5h quota 85% used" },
  { what: "7d once 5h has reset", fiveHour: measured(96, isoBefore(0)), sevenDay: measured(85), alert: "7d quota 85% used" },
])("announces $what in the trigger's accessible name", ({ fiveHour, sevenDay, alert }) => {
  const display = resolveContextUsageDisplay({ usedTokens: 237_000, maxTokens: 1_000_000, usedPct: 23.7 });
  const label = formatContextTriggerAriaLabel("en", display, selfReported({ fiveHour, sevenDay }), NOW_MS);
  expect(label).toContain(alert);
  expect(label).toContain("24%");
});

it("names the provider that reports no context usage, except for unknown programs", () => {
  expect(formatContextUnreportedHint("zh-CN", "agy")).toBe("agy 不报上下文用量");
  expect(formatContextUnreportedHint("zh-CN", "other")).toBe("不报上下文用量");
  expect(formatContextUnreportedHint("en", null)).toBe("Context usage not reported");
});
