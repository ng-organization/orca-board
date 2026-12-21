// @vitest-environment happy-dom
import { RecentErrorIdSchema } from "@orca-board/contract";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DetailedErrorAlert } from "./DetailedErrorAlert.tsx";
import { RecentErrorsNavigationContext } from "./recent-errors-context.ts";

const HAN_RE = /\p{Script=Han}/u;

afterEach(() => {
  cleanup();
});

it("renders step label, retryability, error ID, collapsible brief reason, and error log shortcut in zh-CN", () => {
  const openRecentErrors = vi.fn();
  const notifyRecentError = vi.fn();
  const errorId = RecentErrorIdSchema.parse("E-7K9M2Q");

  render(
    <RecentErrorsNavigationContext value={{ openRecentErrors, notifyRecentError }}>
      <DetailedErrorAlert
        locale="zh-CN"
        detail={{
          errorId,
          step: "conversations.get",
          summary: "ps snapshot unavailable",
          retryable: false,
        }}
        testId="detailed-alert"
      />
    </RecentErrorsNavigationContext>,
  );

  const alert = screen.getByTestId("detailed-alert");
  expect(alert.getAttribute("role")).toBe("alert");
  expect(alert.textContent).toContain("读取对话失败");
  expect(alert.textContent).toContain("暂不建议直接重试");
  expect(alert.textContent).toContain("E-7K9M2Q");
  expect(alert.textContent).not.toContain("内部发生未预期错误。");
  expect(alert.textContent).not.toContain("ps snapshot unavailable");
  expect(notifyRecentError).toHaveBeenCalledWith("E-7K9M2Q");

  const toggle = screen.getByRole("button", { name: "查看简短原因" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.getAttribute("aria-controls")).toBeNull();
  expect(toggle.getAttribute("aria-haspopup")).toBeNull();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const panelId = toggle.getAttribute("aria-controls");
  expect(panelId).not.toBeNull();
  expect(document.getElementById(panelId ?? "")?.textContent).toContain("ps snapshot unavailable");
  expect(alert.textContent).toContain("ps snapshot unavailable");

  const shortcut = screen.getByRole("button", { name: "查看出错记录" });
  fireEvent.click(shortcut);
  expect(openRecentErrors).toHaveBeenCalledWith("E-7K9M2Q");
});

it("renders English copy without Chinese characters and supports retryable flag", () => {
  const errorId = RecentErrorIdSchema.parse("E-9P3R5T");
  render(
    <RecentErrorsNavigationContext value={{ openRecentErrors: vi.fn(), notifyRecentError: vi.fn() }}>
      <DetailedErrorAlert
        locale="en"
        detail={{
          errorId,
          step: "agents.sendMessage",
          summary: "dispatch timeout",
          retryable: true,
        }}
        testId="detailed-alert-en"
      />
    </RecentErrorsNavigationContext>,
  );

  const alert = screen.getByTestId("detailed-alert-en");
  expect(alert.textContent).toContain("Failed to send message");
  expect(alert.textContent).toContain("You can retry later");
  expect(alert.textContent).toContain("Error ID E-9P3R5T");
  expect(screen.getByRole("button", { name: "View recent errors" })).toBeTruthy();
  expect(HAN_RE.test(alert.textContent)).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Show brief reason" }));
  expect(alert.textContent).toContain("dispatch timeout");
  expect(HAN_RE.test(alert.textContent)).toBe(false);
});
