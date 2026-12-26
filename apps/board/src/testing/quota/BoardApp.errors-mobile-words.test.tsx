// @vitest-environment happy-dom
import { RecentErrorIdSchema, type RecentErrorEntry } from "@orca-board/contract";
import { t } from "@orca-board/i18n";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RecentErrorsPage } from "../../agents/alerts/RecentErrorsPage.tsx";
import { DetailedErrorAlert } from "../../shared/errors/DetailedErrorAlert.tsx";
import { RecentErrorsNavigationContext } from "../../shared/errors/recent-errors-context.ts";

// #1620 验收测试（预写，先红后绿）：出错记录页与对话报错条的短文案、英文原文默认收起与读屏完整性。
// 标记为「[守住]」的用例当前就绿，改完后必须继续保持绿灯。

const ERROR_ID = RecentErrorIdSchema.parse("E-2C5D8F");
const RAW_SUMMARY = "mock-worker-snapshot failed after upstream timeout";

const SAMPLE_ENTRY: RecentErrorEntry = {
  errorId: ERROR_ID,
  step: "devices.list",
  summary: RAW_SUMMARY,
  retryable: false,
  count: 2,
  firstSeenAt: "2026-12-25T07:00:00.000Z",
  lastSeenAt: "2026-12-25T07:05:00.000Z",
};

afterEach(() => {
  cleanup();
});

it("出错记录页标题与条数文案：中文用「出错记录」「2 条」，英文不含 grouped", () => {
  expect(t("zh-CN", "errors.recent.title")).toBe("出错记录");
  expect(t("zh-CN", "errors.recent.title")).not.toContain("最近");

  expect(t("zh-CN", "errors.recent.subtitle", { count: 2 })).toBe("2 条");
  expect(t("zh-CN", "errors.recent.subtitle", { count: 2 })).not.toContain("合并记录");

  expect(t("en", "errors.recent.subtitle", { count: 2 })).not.toMatch(/grouped/iu);
  expect(t("en", "errors.recent.subtitle", { count: 1 })).not.toMatch(/grouped/iu);
});

it("对话报错条：「不建议重试」「查看原因」「收起原因」（中英文）", () => {
  expect(t("zh-CN", "errors.detail.not_retryable")).toBe("不建议重试");
  expect(t("zh-CN", "errors.detail.show_reason")).toBe("查看原因");
  expect(t("zh-CN", "errors.detail.hide_reason")).toBe("收起原因");

  expect(t("en", "errors.detail.show_reason")).not.toMatch(/brief/iu);
  expect(t("en", "errors.detail.hide_reason")).not.toMatch(/brief/iu);

  const { rerender } = render(
    <RecentErrorsNavigationContext value={{ openRecentErrors: vi.fn(), notifyRecentError: vi.fn() }}>
      <DetailedErrorAlert
        key="zh-CN"
        locale="zh-CN"
        detail={{ errorId: ERROR_ID, step: "quota.list", summary: RAW_SUMMARY, retryable: false }}
        testId="alert-zh"
      />
    </RecentErrorsNavigationContext>,
  );

  const zhAlert = screen.getByTestId("alert-zh");
  expect(zhAlert.textContent).toContain("不建议重试");
  expect(zhAlert.textContent).not.toContain("暂不建议直接重试");
  expect(zhAlert.textContent).not.toContain(RAW_SUMMARY);

  const zhToggle = screen.getByRole("button", { name: "查看原因" });
  expect(zhToggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(zhToggle);
  expect(zhToggle.getAttribute("aria-expanded")).toBe("true");
  expect(zhToggle.textContent).toContain("收起原因");
  expect(zhAlert.textContent).toContain(RAW_SUMMARY);

  rerender(
    <RecentErrorsNavigationContext value={{ openRecentErrors: vi.fn(), notifyRecentError: vi.fn() }}>
      <DetailedErrorAlert
        key="en"
        locale="en"
        detail={{ errorId: ERROR_ID, step: "quota.list", summary: RAW_SUMMARY, retryable: false }}
        testId="alert-en"
      />
    </RecentErrorsNavigationContext>,
  );

  const enAlert = screen.getByTestId("alert-en");
  expect(enAlert.textContent).toContain("Not recommended to retry");
  const enToggle = screen.getByRole("button", { name: /show reason/iu });
  expect(enToggle.textContent).not.toMatch(/brief/iu);
  fireEvent.click(enToggle);
  expect(enToggle.textContent).toMatch(/hide reason/iu);
  expect(enToggle.textContent).not.toMatch(/brief/iu);
});

it("出错记录页：无原因码的英文原文默认收起，点「查看原因」后再展开", () => {
  const { rerender } = render(
    <RecentErrorsPage
      locale="zh-CN"
      state={{
        status: "ready",
        items: [SAMPLE_ENTRY],
        isRefreshing: false,
        refreshErrorCode: null,
        refreshErrorDetail: null,
      }}
      onRetry={vi.fn()}
    />,
  );

  const row = screen.getByTestId(`recent-error-row-${ERROR_ID}`);
  expect(row.textContent).toContain("读取设备列表失败");
  expect(row.textContent).toContain(ERROR_ID);
  expect(row.textContent).toContain("不建议重试");
  expect(row.textContent).not.toContain(RAW_SUMMARY);

  const toggle = screen.getByRole("button", { name: "查看原因" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(row.textContent).toContain(RAW_SUMMARY);
  expect(toggle.textContent).toContain("收起原因");

  rerender(
    <RecentErrorsPage
      locale="en"
      state={{
        status: "ready",
        items: [SAMPLE_ENTRY],
        isRefreshing: false,
        refreshErrorCode: null,
        refreshErrorDetail: null,
      }}
      onRetry={vi.fn()}
    />,
  );

  const enRow = screen.getByTestId(`recent-error-row-${ERROR_ID}`);
  expect(enRow.textContent).toContain("Failed to load devices");
  expect(enRow.textContent).toContain("Not recommended to retry");
});

it("[守住] 英文不建议重试文案保持不变", () => {
  expect(t("en", "errors.detail.not_retryable")).toBe("Not recommended to retry");
});

it("[守住] 出错记录页空状态与标题同用「出错记录」词根", () => {
  expect(t("zh-CN", "errors.recent.empty")).toBe("暂无出错记录");
  expect(t("en", "errors.recent.empty")).toBe("No recent errors");
});
