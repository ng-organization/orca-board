// @vitest-environment happy-dom
import { RecentErrorIdSchema, type RecentErrorEntry } from "@orca-board/contract";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RecentErrorsPage } from "./RecentErrorsPage.tsx";

const HAN_RE = /\p{Script=Han}/u;

const SAMPLE_ENTRY: RecentErrorEntry = {
  errorId: RecentErrorIdSchema.parse("E-7K9M2Q"),
  step: "conversations.get",
  summary: "burst-1040 process snapshot failed",
  retryable: false,
  count: 10,
  firstSeenAt: "2026-12-20T10:00:00.000Z",
  lastSeenAt: "2026-12-20T10:05:00.000Z",
};

afterEach(() => {
  cleanup();
});

it("renders loading, empty, and highlighted entry states in zh-CN", () => {
  const onRetry = vi.fn();
  const { rerender } = render(
    <RecentErrorsPage locale="zh-CN" state={{ status: "loading" }} onRetry={onRetry} />,
  );
  expect(screen.getByRole("status").textContent).toContain("正在读取出错记录…");

  rerender(
    <RecentErrorsPage
      locale="zh-CN"
      state={{ status: "ready", items: [], isRefreshing: false, refreshErrorCode: null, refreshErrorDetail: null }}
      onRetry={onRetry}
    />,
  );
  expect(screen.getByTestId("recent-errors-page").textContent).toContain("暂无出错记录");

  rerender(
    <RecentErrorsPage
      locale="zh-CN"
      state={{
        status: "ready",
        items: [SAMPLE_ENTRY],
        isRefreshing: false,
        refreshErrorCode: null,
        refreshErrorDetail: null,
      }}
      highlightedErrorId={SAMPLE_ENTRY.errorId}
      onRetry={onRetry}
    />,
  );
  const row = screen.getByTestId("recent-error-row-E-7K9M2Q");
  expect(row.getAttribute("data-highlighted")).toBe("true");
  expect(row.textContent).toContain("读取对话失败");
  expect(row.textContent).toContain("E-7K9M2Q");
  expect(row.textContent).toContain("10 次");
  expect(row.textContent).toContain("burst-1040 process snapshot failed");
});

it("renders English copy without Chinese characters and triggers retry on error", () => {
  const onRetry = vi.fn();
  const { rerender } = render(
    <RecentErrorsPage
      locale="en"
      state={{
        status: "ready",
        items: [SAMPLE_ENTRY],
        isRefreshing: false,
        refreshErrorCode: null,
        refreshErrorDetail: null,
      }}
      onRetry={onRetry}
    />,
  );
  const enPage = screen.getByTestId("recent-errors-page");
  expect(enPage.textContent).toContain("Failed to load conversation");
  expect(enPage.textContent).toContain("10 times");
  expect(HAN_RE.test(enPage.textContent)).toBe(false);

  rerender(
    <RecentErrorsPage
      locale="zh-CN"
      state={{ status: "error", errorCode: "BACKEND_UNAVAILABLE", errorDetail: null, isRefreshing: false }}
      onRetry={onRetry}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(onRetry).toHaveBeenCalledTimes(1);
});
