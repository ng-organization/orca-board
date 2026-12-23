// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  REF_NOW_MS,
  countQuotaAlertDots,
  getContextTrigger,
  makeAgent,
  makeSelfReportedQuota,
  makeTelemetry,
  openContextDetails,
  renderBar,
  setViewportDesktop,
} from "./context-usage-test-fixture.tsx";

beforeEach(() => {
  setViewportDesktop(true);
});

afterEach(() => {
  cleanup();
});

it("renders self-reported badge, reset window label, expired muted state, and updates live when crossing staleAt", () => {
  vi.useFakeTimers();
  try {
    const onQuotaDetailsOpen = vi.fn();
    renderBar({
      agent: makeAgent({ name: "manual-claude", roleLabel: null }),
      telemetry: makeTelemetry(),
      quota: makeSelfReportedQuota({
        fiveHour: { status: "measured", usedPct: 96, resetsAt: "2026-12-19T07:59:00.000Z" },
      }),
      onQuotaDetailsOpen,
    });

    const trigger = getContextTrigger();
    expect(countQuotaAlertDots(trigger)).toBe(1);

    fireEvent.click(trigger);
    expect(onQuotaDetailsOpen).toHaveBeenCalledTimes(1);
    const dialog = screen.getByRole("dialog", { name: "模型与用量" });
    expect(dialog.textContent).toContain("对话自报");
    expect(dialog.textContent).toContain("已重置 · 待刷新");
    expect(dialog.textContent).not.toContain("96%");
    expect(dialog.textContent).toContain("85%");
    expect(dialog.textContent).toContain("截至 14 分钟前");
    expect(dialog.textContent).not.toContain("已过期");

    act(() => {
      vi.advanceTimersByTime(10_500);
    });
    expect(dialog.textContent).toContain("已过期 · 截至 15 分钟前");
    expect(screen.getByText("85%").classList.contains("text-danger-fg")).toBe(false);
    expect(countQuotaAlertDots(trigger)).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

const TWENTY_MINUTES_OLD = { dataUpdatedAt: "2026-12-19T07:40:00.000Z", staleAt: "2026-12-19T07:55:00.000Z" };

it.each([
  { locale: "zh-CN", expired: "已过期 · 截至 20 分钟前", resets: /\d{2}:\d{2} 重置/gu },
  { locale: "en", expired: "Expired · As of 20m ago", resets: /Resets (?:\d{2}\/\d{2} )?\d{2}:\d{2}/gu },
] as const)("keeps showing expired percentages and reset times without high-usage red ($locale)", ({ locale, expired, resets }) => {
  renderBar({ locale, telemetry: makeTelemetry(), quota: makeSelfReportedQuota(TWENTY_MINUTES_OLD) });
  expect(countQuotaAlertDots(getContextTrigger())).toBe(0);
  const dialog = openContextDetails();
  expect(dialog.textContent).toContain(expired);
  expect(dialog.textContent).toContain("30%");
  expect(dialog.textContent.match(resets)).toHaveLength(2);
  expect(screen.getByText("85%").classList.contains("text-text-muted")).toBe(true);
  expect(dialog.querySelectorAll(".bg-danger-fg, .bg-danger-solid, .text-danger-fg")).toHaveLength(0);
});

it.each([
  { locale: "zh-CN", badge: "对话自报", asOf: "截至 5 分钟前", windows: ["5 小时37%", "7 天52%"], expired: "已过期", reset: "5 小时已重置 · 待刷新" },
  { locale: "en", badge: "Self-reported", asOf: "As of 5m ago", windows: ["5h37%", "7d52%"], expired: "Expired", reset: "5hReset · awaiting refresh" },
] as const)("labels fresh self-reported quota with its source and age, and a reset window as awaiting refresh ($locale)", ({ locale, badge, asOf, windows, expired, reset }) => {
  renderBar({
    locale,
    telemetry: makeTelemetry(),
    quota: makeSelfReportedQuota({
      fiveHour: { status: "measured", usedPct: 37, resetsAt: "2026-12-19T10:00:00.000Z" },
      sevenDay: { status: "measured", usedPct: 52, resetsAt: "2026-12-22T08:00:00.000Z" },
      dataUpdatedAt: new Date(REF_NOW_MS - 310_000).toISOString(),
    }),
  });
  const text = openContextDetails().textContent;
  expect([badge, asOf, ...windows].filter((piece) => !text.includes(piece))).toEqual([]);
  expect(text).not.toContain(expired);

  cleanup();
  const resetWindow = { status: "measured", usedPct: 96, resetsAt: new Date(REF_NOW_MS).toISOString() };
  renderBar({ locale, telemetry: makeTelemetry(), quota: makeSelfReportedQuota({ fiveHour: resetWindow }) });
  expect(openContextDetails().textContent).toContain(reset);
});

const MEASURED = { status: "measured", usedPct: 37, resetsAt: null };
const MISSING = { status: "not_reported" };

it.each([
  { missing: "7d", fiveHour: MEASURED, sevenDay: MISSING, windows: "5 小时37%7 天—" },
  { missing: "5h", fiveHour: MISSING, sevenDay: MEASURED, windows: "5 小时—7 天37%" },
  { missing: "null 7d", fiveHour: MEASURED, sevenDay: null, windows: "5 小时37%7 天—" },
  { missing: "null 5h", fiveHour: null, sevenDay: MEASURED, windows: "5 小时—7 天37%" },
])("shows a dash for the $missing window when only the other one is self-reported", ({ fiveHour, sevenDay, windows }) => {
  renderBar({ telemetry: makeTelemetry(), quota: makeSelfReportedQuota({ fiveHour, sevenDay, hasHighUsage: false }) });
  expect(openContextDetails().textContent).toContain(windows);
});
