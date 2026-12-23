// @vitest-environment happy-dom
// 重置时刻后面写还剩多久、到点换成「已重置 · 待刷新」、按设备时区显示。
// 额度页的格子和对话面板各渲染一遍，只看渲染出来的字，不管里面调的是哪个函数。
import { GetAgentQuotaOutputSchema, type GetAgentQuotaOutput, type QuotaWindow } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuotaWindowCell } from "../../quota/QuotaWindowCell.tsx";
import { DetailQuotaSection } from "./ContextQuotaSection.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

/** 2026 年 12 月某天的本地时刻：跑在哪个时区都是这个钟点。 */
function dec(day: number, hour: number, minute = 0, second = 0): number {
  return new Date(2026, 11, day, hour, minute, second).getTime();
}

function measured(usedPct: number, resetMs: number): QuotaWindow {
  return { status: "measured", usedPct, resetsAt: new Date(resetMs).toISOString() };
}

/** 看见的字。只抹平空白和「·」两边的排版差别（在「·」那里分成两段也认）。 */
function visibleText(root: Element): string {
  return root.textContent.replace(/\s*·\s*/gu, " · ").replace(/\s+/gu, " ").trim();
}

function renderCell(locale: Locale, resetMs: number, nowMs: number): { readonly resetText: string; readonly text: string; readonly bars: number } {
  const label = t(locale, "quota.window_seven_day");
  const { container } = render(<QuotaWindowCell locale={locale} label={label} window={measured(42, resetMs)} referenceNowMs={nowMs} />);
  const text = visibleText(container);
  return {
    text,
    resetText: text.replace(label, "").replace("42%", "").trim(),
    bars: container.querySelectorAll('[role="progressbar"]').length,
  };
}

type PanelSource = NonNullable<GetAgentQuotaOutput["source"]>;

function renderPanel(locale: Locale, source: PanelSource, resets: { readonly fiveHour: number; readonly sevenDay: number }, nowMs: number): Element {
  const updatedAt = new Date(nowMs - 60_000).toISOString();
  const inPool = source === "account_pool";
  const quota = GetAgentQuotaOutputSchema.parse({
    agentId: "m1:t1", provider: "claude_code", status: "matched", unavailableReason: null, source,
    accountId: inPool ? "2" : null, slotNumber: inPool ? 2 : null, shortName: inPool ? "backup" : null, poolKey: null,
    fiveHour: measured(42, resets.fiveHour), sevenDay: measured(61, resets.sevenDay),
    hasHighUsage: false, dataUpdatedAt: updatedAt, staleAt: null, stale: false, fetchedAt: updatedAt,
  });
  return render(<DetailQuotaSection locale={locale} quota={quota} referenceNowMs={nowMs} />).container;
}

describe("还剩多久的写法", () => {
  it.each([
    { rule: "一天以上写天和小时", resetMs: dec(26, 4), nowMs: dec(24, 1), expected: "12/26 04:00 重置 · 还剩 2 天 3 小时" },
    { rule: "整两天不写 0 小时", resetMs: dec(26, 4), nowMs: dec(24, 4), expected: "12/26 04:00 重置 · 还剩 2 天" },
    { rule: "一天零 59 分往下取整", resetMs: dec(26, 4), nowMs: dec(25, 3, 1), expected: "12/26 04:00 重置 · 还剩 1 天" },
    { rule: "差一分不到一天写小时和分", resetMs: dec(26, 4), nowMs: dec(25, 4, 1), expected: "12/26 04:00 重置 · 还剩 23 小时 59 分" },
    { rule: "当天的不带日期", resetMs: dec(23, 12), nowMs: dec(23, 6, 12), expected: "12:00 重置 · 还剩 5 小时 48 分" },
    { rule: "整五小时不写 0 分", resetMs: dec(23, 12), nowMs: dec(23, 7), expected: "12:00 重置 · 还剩 5 小时" },
    { rule: "跨零点带日期", resetMs: dec(24, 4), nowMs: dec(23, 23, 30), expected: "12/24 04:00 重置 · 还剩 4 小时 30 分" },
    { rule: "跨零点又不到一小时", resetMs: dec(24, 0, 18), nowMs: dec(23, 23, 30), expected: "12/24 00:18 重置 · 还剩 48 分" },
    { rule: "不到一小时，秒数往下取整", resetMs: dec(23, 12), nowMs: dec(23, 11, 11, 30), expected: "12:00 重置 · 还剩 48 分" },
    { rule: "刚好一分", resetMs: dec(23, 12), nowMs: dec(23, 11, 59), expected: "12:00 重置 · 还剩 1 分" },
    { rule: "不到一分钟", resetMs: dec(23, 12), nowMs: dec(23, 11, 59, 1), expected: "12:00 重置 · 还剩不到 1 分" },
    { rule: "刚好到点", resetMs: dec(23, 12), nowMs: dec(23, 12), expected: "已重置 · 待刷新" },
    { rule: "过点", resetMs: dec(23, 12), nowMs: dec(23, 13), expected: "已重置 · 待刷新" },
  ])("额度页：$rule", ({ resetMs, nowMs, expected }) => {
    expect(renderCell("zh-CN", resetMs, nowMs).resetText).toBe(expected);
  });

  it("额度页英文：一天以上、不到一分钟", () => {
    expect(renderCell("en", dec(26, 4), dec(24, 1)).resetText).toBe("Resets 12/26 04:00 · 2d 3h left");
    cleanup();
    expect(renderCell("en", dec(23, 12), dec(23, 11, 59, 1)).resetText).toBe("Resets 12:00 · <1m left");
  });

  it("对话面板：两个窗口各写各的，中英都对，百分比还在", () => {
    const resets = { fiveHour: dec(23, 12), sevenDay: dec(26, 4) };
    const zh = visibleText(renderPanel("zh-CN", "account_pool", resets, dec(23, 6, 12)));
    expect(zh).toContain("12:00 重置 · 还剩 5 小时 48 分");
    expect(zh, "当天的不带日期").not.toContain("12/23");
    expect(zh).toContain("12/26 04:00 重置 · 还剩 2 天 21 小时");
    expect(zh).toContain("42%");
    expect(zh).toContain("61%");
    cleanup();
    const en = visibleText(renderPanel("en", "account_pool", resets, dec(23, 11, 12)));
    expect(en).toContain("Resets 12:00 · 48m left");
    expect(en).toContain("Resets 12/26 04:00 · 2d 16h left");
  });
});

describe("到点以后，旧的百分比和进度条一起收掉", () => {
  it("额度页：到点前一秒还在，刚好到点就都不在了", () => {
    const before = renderCell("zh-CN", dec(23, 12), dec(23, 11, 59, 59));
    expect({ bars: before.bars, hasPct: before.text.includes("42%") }).toEqual({ bars: 1, hasPct: true });
    cleanup();
    const after = renderCell("zh-CN", dec(23, 12), dec(23, 12));
    expect(after.text).toContain("已重置 · 待刷新");
    expect({ bars: after.bars, hasPct: after.text.includes("%") }).toEqual({ bars: 0, hasPct: false });
  });

  it.each(["account_pool", "session_self_reported"] as const)("对话面板（%s）：到点的窗口收掉，没到点的照旧", (source) => {
    const panel = renderPanel("zh-CN", source, { fiveHour: dec(23, 12), sevenDay: dec(26, 4) }, dec(23, 12));
    const text = visibleText(panel);
    expect(text.split("已重置 · 待刷新")).toHaveLength(2);
    expect(text).not.toContain("42%");
    expect(panel.querySelectorAll('[style*="42%"]'), "旧进度条").toHaveLength(0);
    expect(text).toContain("61%");
    expect(text).toContain("12/26 04:00 重置 · 还剩 2 天 16 小时");
    expect(panel.querySelectorAll('[style*="61%"]'), "没到点的进度条").toHaveLength(1);
  });
});

describe("按设备时区显示同一个时刻", () => {
  const RESET_MS = Date.parse("2026-12-23T16:00:00.000Z");
  const NOW_MS = Date.parse("2026-12-23T10:12:00.000Z");

  // 固定偏移的时区名，正负号跟平常写法相反：Etc/GMT+4 就是 UTC-4；没有夏令时。
  it.each([
    { device: "UTC-4", zone: "Etc/GMT+4", offsetMinutes: 240, expected: "12:00 重置 · 还剩 5 小时 48 分" },
    { device: "UTC-8", zone: "Etc/GMT+8", offsetMinutes: 480, expected: "08:00 重置 · 还剩 5 小时 48 分" },
    { device: "UTC+8", zone: "Etc/GMT-8", offsetMinutes: -480, expected: "12/24 00:00 重置 · 还剩 5 小时 48 分" },
  ])("$device", ({ zone, offsetMinutes, expected }) => {
    vi.stubEnv("TZ", zone);
    expect(new Date(RESET_MS).getTimezoneOffset(), "前提：换时区真的生效").toBe(offsetMinutes);
    expect(new Intl.DateTimeFormat().resolvedOptions().timeZone, "前提：Intl 也跟着换").toBe(zone);
    expect(renderCell("zh-CN", RESET_MS, NOW_MS).resetText).toBe(expected);
    cleanup();
    const panel = renderPanel("zh-CN", "account_pool", { fiveHour: RESET_MS, sevenDay: RESET_MS }, NOW_MS);
    expect(visibleText(panel).split(expected), "面板两个窗口都是这个写法").toHaveLength(3);
  });
});
