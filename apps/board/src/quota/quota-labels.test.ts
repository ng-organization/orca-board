import {
  QUOTA_UNAVAILABLE_REASONS,
  type ListQuotaOutput,
  type QuotaAccount,
  type QuotaProviderGroup,
  type QuotaWindow,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  floorQuotaPct,
  formatLocalClock,
  formatQuotaAccountLabel,
  formatQuotaCompactWindowValue,
  formatQuotaExtraPoolLabel,
  formatQuotaHeaderSummary,
  formatQuotaRefreshButtonLabel,
  formatQuotaResetLabel,
  formatQuotaStaleBanner,
  formatQuotaUnavailableReason,
  formatQuotaUnavailableShortReason,
  isAccountExhausted,
} from "./quota-labels.ts";

function measured(usedPct: number, resetsAt: string | null = null): QuotaWindow {
  return { status: "measured", usedPct, resetsAt };
}

function makeAccount(overrides: Partial<QuotaAccount> = {}): QuotaAccount {
  return {
    accountId: "1",
    slotNumber: 1,
    shortName: "main",
    active: true,
    disabled: false,
    planLabel: "Pro",
    fiveHour: measured(30),
    sevenDay: measured(40),
    extraPools: [],
    status: "ok",
    unavailableReason: null,
    dataUpdatedAt: "2026-12-18T10:00:00.000Z",
    lastKnownAt: null,
    retryAt: null,
    ...overrides,
  };
}

function makeGroup(overrides: Partial<QuotaProviderGroup> = {}): QuotaProviderGroup {
  return {
    provider: "claude_code",
    status: "ok",
    unavailableReason: null,
    dataUpdatedAt: "2026-12-18T10:00:00.000Z",
    accounts: [makeAccount()],
    ...overrides,
  };
}

it("floors fractional measured percentages in compact labels so display matches threshold levels", () => {
  expect(floorQuotaPct(-5)).toBe(0);
  expect(floorQuotaPct(79.5)).toBe(79);
  expect(floorQuotaPct(80)).toBe(80);
  expect(floorQuotaPct(99.5)).toBe(99);
  expect(floorQuotaPct(100)).toBe(100);
  expect(floorQuotaPct(120)).toBe(100);
  expect(formatQuotaCompactWindowValue("zh-CN", measured(0))).toBe("0%");
  expect(formatQuotaCompactWindowValue("zh-CN", measured(79.5))).toBe("79%");
  expect(formatQuotaCompactWindowValue("en", measured(79.9))).toBe("79%");
  expect(formatQuotaCompactWindowValue("zh-CN", measured(80))).toBe("80%");
  expect(formatQuotaCompactWindowValue("zh-CN", measured(99.5))).toBe("99%");
  expect(formatQuotaCompactWindowValue("en", measured(99.9))).toBe("99%");
  expect(formatQuotaCompactWindowValue("zh-CN", measured(100))).toBe("100%");
  expect(formatQuotaCompactWindowValue("zh-CN", { status: "unlimited" })).toBe("不限");
  expect(formatQuotaCompactWindowValue("en", { status: "unlimited" })).toBe("Unlimited");
  expect(formatQuotaCompactWindowValue("zh-CN", { status: "not_reported" })).toBe("—");
  expect(formatQuotaCompactWindowValue("en", { status: "unavailable", reason: "timeout" })).toBe(
    "Unavailable",
  );
});

it("provides concise bilingual short labels for all 10 unavailable reasons", () => {
  for (const reason of QUOTA_UNAVAILABLE_REASONS) {
    const shortZh = formatQuotaUnavailableShortReason("zh-CN", reason);
    const shortEn = formatQuotaUnavailableShortReason("en", reason);
    expect(shortZh.trim().length).toBeGreaterThan(0);
    expect(shortEn.trim().length).toBeGreaterThan(0);
    expect(shortZh).not.toContain("。");
    expect(shortEn).not.toMatch(/\.$/u);
    expect(shortZh.length).toBeLessThan(formatQuotaUnavailableReason("zh-CN", reason).length);
  }
});

it("keeps stale banners concise using short reason labels without full suggestion sentences", () => {
  const staleAt = "2026-12-18T10:34:00.000Z";
  const expectedClock = formatLocalClock(staleAt);
  expect(expectedClock).not.toBeNull();

  for (const reason of QUOTA_UNAVAILABLE_REASONS) {
    const fullZh = formatQuotaUnavailableReason("zh-CN", reason);
    const fullEn = formatQuotaUnavailableReason("en", reason);
    const group = makeGroup({
      stale: true,
      refreshErrorReason: reason,
      lastKnownAt: staleAt,
    });
    const bannerZh = formatQuotaStaleBanner("zh-CN", group);
    const bannerEn = formatQuotaStaleBanner("en", group);

    expect(bannerZh).toContain(expectedClock ?? "");
    expect(bannerZh).not.toContain(fullZh);
    expect(bannerZh).not.toContain("。");
    expect(bannerEn).toContain(expectedClock ?? "");
    expect(bannerEn).not.toContain(fullEn);
    expect(bannerEn).not.toMatch(/\.$/u);
  }
});

it("formats stale banner fallback when no timestamp is available", () => {
  const group = makeGroup({
    stale: true,
    refreshErrorReason: "rate_limited",
    lastKnownAt: null,
    dataUpdatedAt: null,
  });
  expect(formatQuotaStaleBanner("zh-CN", group)).toBe("Claude Code 刷新失败（请求受限），暂时保留旧数据");
  expect(formatQuotaStaleBanner("en", group)).toBe(
    "Claude Code refresh failed (Rate limited); showing cached data",
  );
});

it("formats account labels, exhaustion, extra pools, header summary, and refresh button", () => {
  expect(formatQuotaAccountLabel("zh-CN", makeAccount({ slotNumber: 2, shortName: "backup" }))).toBe(
    "#2 · backup",
  );
  expect(formatQuotaAccountLabel("zh-CN", makeAccount({ slotNumber: 2, shortName: null }))).toBe("#2");
  expect(
    formatQuotaAccountLabel("en", makeAccount({ accountId: "default", slotNumber: null, shortName: null })),
  ).toBe("Default");

  expect(isAccountExhausted(makeAccount({ fiveHour: measured(99.5), sevenDay: measured(80) }))).toBe(false);
  expect(isAccountExhausted(makeAccount({ fiveHour: measured(100), sevenDay: measured(10) }))).toBe(true);

  expect(
    formatQuotaExtraPoolLabel("zh-CN", {
      poolKey: "third_party",
      fiveHour: measured(15),
      sevenDay: measured(40),
    }),
  ).toBe("第三方模型");
  expect(
    formatQuotaExtraPoolLabel("en", {
      poolKey: "custom_pool",
      label: "Custom Pool",
      fiveHour: measured(15),
      sevenDay: measured(40),
    }),
  ).toBe("Custom Pool");

  const data: ListQuotaOutput = {
    providers: [makeGroup({ accounts: [makeAccount(), makeAccount({ accountId: "2", slotNumber: 2 })] })],
    fetchedAt: "2026-12-18T10:00:00.000Z",
    cacheTtlSeconds: 180,
    nextManualRefreshAt: null,
  };
  const clock = formatLocalClock(data.fetchedAt) ?? "";
  expect(formatQuotaHeaderSummary("zh-CN", data)).toBe(`2 个账号 · 更新于 ${clock}`);
  expect(formatQuotaHeaderSummary("en", data)).toBe(`2 accounts · Updated ${clock}`);

  expect(formatQuotaRefreshButtonLabel("zh-CN", true, 30)).toBe("刷新中…");
  expect(formatQuotaRefreshButtonLabel("zh-CN", false, 45)).toBe("刷新（45 秒）");
  expect(formatQuotaRefreshButtonLabel("en", false, 45)).toBe("Refresh (45s)");
  expect(formatQuotaRefreshButtonLabel("en", false, 0)).toBe("Refresh");
});

it("formats local clock and reset labels for same day, cross day, null, and invalid timestamps", () => {
  expect(formatLocalClock("not-a-timestamp")).toBeNull();
  const baseMs = new Date(2026, 11, 18, 10, 0, 0).getTime();
  const sameDayIso = new Date(2026, 11, 18, 14, 5, 0).toISOString();
  const nextDayIso = new Date(2026, 11, 19, 8, 30, 0).toISOString();

  expect(formatQuotaResetLabel("zh-CN", null, baseMs)).toBe("未提供重置时间");
  expect(formatQuotaResetLabel("en", "bad-date", baseMs)).toBe("Reset time unavailable");
  expect(formatQuotaResetLabel("zh-CN", sameDayIso, baseMs)).toBe("14:05 重置");
  expect(formatQuotaResetLabel("en", sameDayIso, baseMs)).toBe("Resets 14:05");
  expect(formatQuotaResetLabel("zh-CN", nextDayIso, baseMs)).toBe("12/19 08:30 重置");
  expect(formatQuotaResetLabel("en", nextDayIso, baseMs)).toBe("Resets 12/19 08:30");
});
