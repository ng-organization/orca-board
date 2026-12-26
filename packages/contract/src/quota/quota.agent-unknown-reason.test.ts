// 验收：单个 AI 的账号额度分「查到了」「这种 AI 不报」「没查到」三种，没查到必须带固定的原因词；额度页按账号列的仍只收原来 10 个词。
// 新状态、新词一律当成普通 JSON 交给 schema 解析。
import { expect, it } from "vitest";
import { z } from "zod";
import {
  CONTEXT_USAGE_UNKNOWN_REASONS, GetAgentQuotaOutputSchema, QuotaAccountSchema, QuotaProviderGroupSchema, QuotaUnavailableWindowSchema, UNKNOWN_REASONS, scrubEmailFromAgentQuotaOutput,
} from "../index.ts";

const AT = "2026-12-23T01:00:00.000Z";
const LISTING_REASONS = [
  "not_configured", "command_not_found", "not_logged_in", "login_expired", "rate_limited",
  "free_plan", "timeout", "parse_error", "command_failed", "no_data",
] as const;
const AGENT_ONLY_REASONS = [
  "remote_quota_not_queried", "account_not_identified", "account_label_unmapped", "account_not_listed",
  "session_quota_missing", "session_quota_unreadable", "session_quota_invalid", "session_quota_blocked",
] as const;

const NOT_MATCHED = {
  agentId: "m1:t1", provider: "claude_code", accountId: null, slotNumber: null, shortName: null, poolKey: null, fiveHour: null, sevenDay: null,
  hasHighUsage: false, dataUpdatedAt: null, stale: false, fetchedAt: AT, source: null, staleAt: null,
};
const WINDOW = { status: "measured", usedPct: 42, resetsAt: null };
const MATCHED = { ...NOT_MATCHED, status: "matched", accountId: "1", slotNumber: 1, fiveHour: WINDOW, sevenDay: WINDOW, dataUpdatedAt: AT, source: "account_pool" };

const agentOk = (extra: object): boolean => GetAgentQuotaOutputSchema.safeParse({ ...NOT_MATCHED, ...extra }).success;
const unavailable = (reason: string | null): object => ({ status: "unavailable", unavailableReason: reason });

/** 额度页按账号列的那几处，每处都带上这个原因，哪几处收。 */
function listingPlacesAccepting(reason: string): readonly string[] {
  const window = { status: "unavailable", reason };
  const account = {
    accountId: "1", slotNumber: 1, shortName: null, active: false, disabled: false, planLabel: null, fiveHour: WINDOW, sevenDay: WINDOW, extraPools: [],
    status: "unavailable", unavailableReason: null, dataUpdatedAt: null, lastKnownAt: null, retryAt: null,
  };
  const group = { provider: "claude_code", status: "unavailable", unavailableReason: null, dataUpdatedAt: null, accounts: [] };
  const places = {
    window: QuotaUnavailableWindowSchema.safeParse(window),
    account: QuotaAccountSchema.safeParse({ ...account, unavailableReason: reason }),
    group: QuotaProviderGroupSchema.safeParse({ ...group, unavailableReason: reason }),
    refreshError: QuotaProviderGroupSchema.safeParse({ ...group, refreshErrorReason: reason }),
  };
  return Object.entries(places).filter(([, parsed]) => parsed.success).map(([place]) => place);
}

it("[契约] 没查到（unavailable）不带原因，解析失败", () => {
  expect(agentOk(unavailable("timeout"))).toBe(true);
  expect(agentOk(unavailable(null))).toBe(false);
  expect(agentOk({ status: "unavailable" })).toBe(false);
});

it("[契约] 查到了（matched）不许带原因", () => {
  expect(agentOk({ ...MATCHED, unavailableReason: null })).toBe(true);
  expect(agentOk({ ...MATCHED, unavailableReason: "timeout" })).toBe(false);
});

it("[契约] 这种 AI 不报额度（not_reported）是单独一种，也不许带原因", () => {
  expect(agentOk({ provider: "other", status: "not_reported", unavailableReason: null })).toBe(true);
  expect(agentOk({ provider: "other", status: "not_reported", unavailableReason: "timeout" })).toBe(false);
});

it.each([null, "timeout"])("[契约] 原来的 unidentified 拿掉了（原因 %s），解析失败", (reason) => {
  expect(agentOk({ status: "unidentified", unavailableReason: reason })).toBe(false);
});

it.each(AGENT_ONLY_REASONS)("[契约] 新词 %s：单个 AI 的额度收，额度页按账号列的不收", (word) => {
  expect(agentOk(unavailable(word))).toBe(true);
  expect(listingPlacesAccepting(word)).toEqual([]);
});

it("[契约] 单个 AI 的额度只收这 18 个词，都在原因总表里", () => {
  const accepted = UNKNOWN_REASONS.filter((word) => agentOk(unavailable(word)));
  expect([...new Set<string>(accepted)].sort()).toEqual([...LISTING_REASONS, ...AGENT_ONLY_REASONS].sort());
});

it.each(CONTEXT_USAGE_UNKNOWN_REASONS)("[照旧][契约] 对话那一套的词 %s，额度不收", (word) => {
  expect(agentOk(unavailable("no_data"))).toBe(true);
  expect(agentOk(unavailable(word))).toBe(false);
  expect(listingPlacesAccepting(word)).toEqual([]);
});

it.each(LISTING_REASONS)("[照旧][契约] 原来的词 %s，单个 AI 的额度和额度页都收", (word) => {
  expect(agentOk(unavailable(word))).toBe(true);
  expect(listingPlacesAccepting(word)).toEqual(["window", "account", "group", "refreshError"]);
});

it("脱敏时状态和原因联动：unavailable 缺原因补 no_data，非 unavailable 带原因清成 null", () => {
  const AgentQuotaArgSchema = z.custom<Parameters<typeof scrubEmailFromAgentQuotaOutput>[0]>();
  const dirtyUnavailable = AgentQuotaArgSchema.parse({
    ...NOT_MATCHED,
    status: "unavailable",
    unavailableReason: "user@example.test",
  });
  const scrubbedUnavailable = scrubEmailFromAgentQuotaOutput(dirtyUnavailable);
  expect(scrubbedUnavailable.output.status).toBe("unavailable");
  expect(scrubbedUnavailable.output.unavailableReason).toBe("no_data");

  const dirtyMatched = AgentQuotaArgSchema.parse({
    ...MATCHED,
    unavailableReason: "timeout",
  });
  const scrubbedMatched = scrubEmailFromAgentQuotaOutput(dirtyMatched);
  expect(scrubbedMatched.output.status).toBe("matched");
  expect(scrubbedMatched.output.unavailableReason).toBeNull();
});
