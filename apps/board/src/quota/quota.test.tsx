// @vitest-environment happy-dom
import type { QuotaAccount, QuotaProviderGroup } from "@orca-board/contract";
import { t } from "@orca-board/i18n";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { QuotaAccountRow } from "./QuotaAccountRow.tsx";
import { QuotaProviderCard } from "./QuotaProviderCard.tsx";
import { QuotaWindowCell } from "./QuotaWindowCell.tsx";

const NOW_MS = Date.parse("2026-12-18T10:00:00.000Z");

afterEach(() => {
  cleanup();
});

it("aligns displayed percentage with color classes at fractional thresholds", () => {
  const { rerender } = render(
    <QuotaWindowCell
      locale="zh-CN"
      label={t("zh-CN", "quota.window_five_hour")}
      window={{ status: "measured", usedPct: 79.5, resetsAt: null }}
      referenceNowMs={NOW_MS}
    />,
  );
  expect(screen.getByText("79%").className).toContain("text-text-primary");
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("79");

  rerender(
    <QuotaWindowCell
      locale="zh-CN"
      label={t("zh-CN", "quota.window_five_hour")}
      window={{ status: "measured", usedPct: 99.5, resetsAt: null }}
      referenceNowMs={NOW_MS}
    />,
  );
  expect(screen.getByText("99%").className).toContain("text-status-waiting-fg");
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("99");

  rerender(
    <QuotaWindowCell
      locale="zh-CN"
      label={t("zh-CN", "quota.window_five_hour")}
      window={{ status: "measured", usedPct: 100, resetsAt: null }}
      referenceNowMs={NOW_MS}
    />,
  );
  expect(screen.getByText("100%").className).toContain("text-danger-fg");
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("100");
});

it("falls back to no_data instead of command_failed when a provider has zero accounts and no reason", () => {
  const group: QuotaProviderGroup = {
    provider: "claude_code",
    status: "ok",
    unavailableReason: null,
    dataUpdatedAt: null,
    accounts: [],
  };
  render(<QuotaProviderCard locale="zh-CN" group={group} referenceNowMs={NOW_MS} />);
  expect(screen.getByText("查不到 · 暂无数据")).toBeTruthy();
  expect(screen.queryByText(/命令失败/u)).toBeNull();
});

it("allows long unbroken extra pool names to wrap and uses Used up in English when exhausted", () => {
  const longName = "model_pool_without_spaces_".repeat(4);
  const account: QuotaAccount = {
    accountId: "1",
    slotNumber: 1,
    shortName: "main",
    active: true,
    disabled: false,
    planLabel: "Pro",
    fiveHour: { status: "measured", usedPct: 100, resetsAt: null },
    sevenDay: { status: "measured", usedPct: 20, resetsAt: null },
    extraPools: [
      {
        poolKey: longName,
        label: longName,
        fiveHour: { status: "measured", usedPct: 10, resetsAt: null },
        sevenDay: { status: "measured", usedPct: 20, resetsAt: null },
      },
    ],
    status: "ok",
    unavailableReason: null,
    dataUpdatedAt: "2026-12-18T10:00:00.000Z",
    lastKnownAt: null,
    retryAt: null,
  };
  render(<QuotaAccountRow locale="en" account={account} referenceNowMs={NOW_MS} />);
  expect(screen.getByText("Used up")).toBeTruthy();
  const poolLabel = screen.getByText(longName);
  expect(poolLabel.className).toContain("min-w-0");
  expect(poolLabel.className).toContain("wrap-anywhere");
});
