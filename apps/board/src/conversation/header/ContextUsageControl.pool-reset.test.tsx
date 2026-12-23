// @vitest-environment happy-dom
// 账号池来的额度过了重置点：页头圆圈的红点、读屏名和悬停提示都不再认旧百分比，跟面板的「已重置 · 待刷新」一致。
import { GetAgentQuotaOutputSchema } from "@orca-board/contract";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ContextUsageControl } from "./ContextUsageControl.tsx";

const NOW_MS = Date.parse("2026-12-23T12:00:00.000Z");
const HOUR_MS = 3_600_000;

afterEach(cleanup);

interface PoolCase {
  readonly fiveHour: { readonly pct: number; readonly resetIn: number };
  readonly sevenDay: { readonly pct: number; readonly resetIn: number };
  readonly hasHighUsage?: boolean;
  readonly stale?: boolean;
  readonly nowMs?: number;
}

function renderTrigger(input: PoolCase): { readonly dots: number; readonly label: string } {
  const measured = ({ pct, resetIn }: PoolCase["fiveHour"]): object => ({
    status: "measured", usedPct: pct, resetsAt: new Date(NOW_MS + resetIn).toISOString(),
  });
  const updatedAt = new Date(NOW_MS - 2 * HOUR_MS).toISOString();
  const quota = GetAgentQuotaOutputSchema.parse({
    agentId: "m1:t1", provider: "claude_code", status: "matched", unavailableReason: null, source: "account_pool",
    accountId: "2", slotNumber: 2, shortName: "backup", poolKey: null,
    fiveHour: measured(input.fiveHour), sevenDay: measured(input.sevenDay),
    hasHighUsage: input.hasHighUsage ?? true, dataUpdatedAt: updatedAt, staleAt: null, stale: input.stale ?? false, fetchedAt: updatedAt,
  });
  render(
    <ContextUsageControl
      agentKey="m1:t1" locale="zh-CN" provider="claude_code" telemetry={null} quota={quota}
      referenceNowMs={input.nowMs ?? NOW_MS}
    />,
  );
  const trigger = screen.getByRole("button");
  const label = trigger.getAttribute("aria-label") ?? "";
  expect(trigger.getAttribute("title"), "悬停提示跟读屏名一样").toBe(label);
  return { dots: trigger.parentElement?.querySelectorAll(".bg-danger-fg").length ?? 0, label };
}

it("两个窗口都过点：红点灭，不念百分比", () => {
  const { dots, label } = renderTrigger({ fiveHour: { pct: 96, resetIn: 0 }, sevenDay: { pct: 85, resetIn: -HOUR_MS } });
  expect(dots).toBe(0);
  expect(label).not.toBe("");
  expect(label).not.toContain("%");
});

it("5 小时 96% 过点、7 天 85% 没过点：红点亮，只念 7 天 85%", () => {
  const { dots, label } = renderTrigger({ fiveHour: { pct: 96, resetIn: 0 }, sevenDay: { pct: 85, resetIn: HOUR_MS } });
  expect(dots).toBe(1);
  expect(label).toMatch(/7 天.*85%/u);
  expect(label).not.toContain("96%");
  expect(label).not.toContain("5 小时");
});

it("5 小时 96% 过点、7 天 40% 没过点：剩下的不高，红点灭", () => {
  const { dots, label } = renderTrigger({ fiveHour: { pct: 96, resetIn: 0 }, sevenDay: { pct: 40, resetIn: HOUR_MS } });
  expect(dots).toBe(0);
  expect(label).not.toContain("%");
});

it.each([
  { rule: "都没过点，念高的那个", stale: false, nowMs: NOW_MS, resetIn: 1_000 },
  { rule: "数据旧了也不灭红点", stale: true, nowMs: NOW_MS, resetIn: 1_000 },
  { rule: "时钟无效时照旧听后台的", stale: false, nowMs: 0, resetIn: -HOUR_MS },
])("$rule：跟以前一样亮着，念 5 小时 96%", ({ stale, nowMs, resetIn }) => {
  const { dots, label } = renderTrigger({ fiveHour: { pct: 96, resetIn }, sevenDay: { pct: 85, resetIn: HOUR_MS }, stale, nowMs });
  expect(dots).toBe(1);
  expect(label).toMatch(/5 小时.*96%/u);
});

it("都没过点、后台说不高：跟以前一样不亮", () => {
  const { dots, label } = renderTrigger({ fiveHour: { pct: 34, resetIn: HOUR_MS }, sevenDay: { pct: 58, resetIn: HOUR_MS }, hasHighUsage: false });
  expect(dots).toBe(0);
  expect(label).not.toContain("%");
});
