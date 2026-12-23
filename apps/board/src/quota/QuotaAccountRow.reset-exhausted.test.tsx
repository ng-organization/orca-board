// @vitest-environment happy-dom
// 过了重置点的窗口不再算用满，也不再露出旧百分比：不跟旁边的「已重置 · 待刷新」打架。
import type { QuotaAccount, QuotaWindow } from "@orca-board/contract";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { QuotaAccountRow } from "./QuotaAccountRow.tsx";

const NOW_MS = Date.parse("2026-12-23T12:00:00.000Z");
const HOUR_MS = 3_600_000;

afterEach(cleanup);

function measured(usedPct: number, resetOffsetMs: number): QuotaWindow {
  return { status: "measured", usedPct, resetsAt: new Date(NOW_MS + resetOffsetMs).toISOString() };
}

function renderRow(windows: Pick<QuotaAccount, "fiveHour" | "sevenDay"> & Partial<QuotaAccount>): string {
  const account: QuotaAccount = {
    accountId: "1", slotNumber: 1, shortName: "main", active: false, disabled: false, planLabel: null,
    extraPools: [], status: "ok", unavailableReason: null, dataUpdatedAt: "2026-12-23T10:00:00.000Z",
    lastKnownAt: null, retryAt: null, ...windows,
  };
  return render(<QuotaAccountRow locale="zh-CN" account={account} referenceNowMs={NOW_MS} />).container.textContent;
}

it.each([
  { rule: "到点前一秒还算用满", fiveHour: measured(100, 1_000), sevenDay: measured(40, HOUR_MS), exhausted: true },
  { rule: "刚好到点就不算", fiveHour: measured(100, 0), sevenDay: measured(40, HOUR_MS), exhausted: false },
  { rule: "七天窗口过点也不算", fiveHour: measured(40, HOUR_MS), sevenDay: measured(100, -HOUR_MS), exhausted: false },
  { rule: "一个过点、另一个没过点又用满，还算", fiveHour: measured(100, -HOUR_MS), sevenDay: measured(100, HOUR_MS), exhausted: true },
])("「已用满」标签：$rule", ({ fiveHour, sevenDay, exhausted }) => {
  renderRow({ fiveHour, sevenDay });
  expect(screen.queryAllByText("已用满")).toHaveLength(exhausted ? 1 : 0);
});

it("第三方模型那一行：过点的窗口写「已重置 · 待刷新」，没过点的照旧写百分比", () => {
  const text = renderRow({
    fiveHour: measured(10, HOUR_MS), sevenDay: measured(20, HOUR_MS),
    extraPools: [{ poolKey: "third_party", fiveHour: measured(97, 0), sevenDay: measured(41, HOUR_MS) }],
  });
  expect(text).toContain("5 小时 已重置 · 待刷新 · 7 天 41%");
  expect(text).not.toContain("97%");
});
