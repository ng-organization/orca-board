// @vitest-environment happy-dom
import {
  QuestionIdSchema,
  RecentErrorIdSchema,
  type ListQuotaOutput,
  type QuotaAccount,
  type QuotaProviderGroup,
} from "@orca-board/contract";
import { t } from "@orca-board/i18n";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { QuestionFeedbackBanner } from "../../questions/QuestionFeedbackBanner.tsx";
import { QuotaAccountRow } from "../../quota/QuotaAccountRow.tsx";
import { QuotaPage } from "../../quota/QuotaPage.tsx";
import {
  formatLocalClock,
  formatQuotaRefreshButtonLabel,
  formatQuotaStaleBanner,
} from "../../quota/quota-labels.ts";
import { DetailedErrorAlert } from "../../shared/errors/DetailedErrorAlert.tsx";

// #1620 验收测试（预写，先红后绿）：额度页文案、卡片归属、冷却按钮与各页内部错误步骤文案。
// 标记为「[守住]」的用例当前就绿，改完后必须继续保持绿灯。

const NOW_MS = Date.parse("2026-12-25T08:00:00.000Z");
const STALE_AT_ISO = "2026-12-25T06:15:00.000Z";
const ERROR_ID = RecentErrorIdSchema.parse("E-4A7B9C");
const QUESTION_ID = QuestionIdSchema.parse("q:1620-test-01");

afterEach(() => {
  cleanup();
});

function makeAccount(overrides: Partial<QuotaAccount> = {}): QuotaAccount {
  return {
    accountId: "1",
    slotNumber: 1,
    shortName: "测试甲",
    active: true,
    disabled: false,
    planLabel: "Pro",
    fiveHour: { status: "measured", usedPct: 35, resetsAt: "2026-12-25T09:57:00.000Z" },
    sevenDay: { status: "measured", usedPct: 20, resetsAt: "2026-12-28T08:00:00.000Z" },
    extraPools: [],
    status: "ok",
    unavailableReason: null,
    dataUpdatedAt: STALE_AT_ISO,
    lastKnownAt: null,
    retryAt: null,
    ...overrides,
  };
}

function makeStaleGroup(overrides: Partial<QuotaProviderGroup> = {}): QuotaProviderGroup {
  return {
    provider: "claude_code",
    status: "ok",
    unavailableReason: null,
    dataUpdatedAt: STALE_AT_ISO,
    lastKnownAt: STALE_AT_ISO,
    stale: true,
    refreshErrorReason: "rate_limited",
    accounts: [makeAccount()],
    ...overrides,
  };
}

it("额度页旧数据提示：中文写「{reason} · {time} 的数据」，英文不含 refresh failed / showing cached data", () => {
  const clock = formatLocalClock(STALE_AT_ISO) ?? "";
  const group = makeStaleGroup();

  const zh = formatQuotaStaleBanner("zh-CN", group);
  expect(zh).toBe(`请求受限 · ${clock} 的数据`);
  expect(zh).not.toContain("刷新失败");
  expect(zh).not.toContain("旧数据");

  const en = formatQuotaStaleBanner("en", group);
  expect(en).toContain("Rate limited");
  expect(en).toContain(clock);
  expect(en).not.toMatch(/refresh failed/iu);
  expect(en).not.toMatch(/showing cached data/iu);
});

it("额度页旧数据提示放在对应供应商卡片（article）里面，不再单独挂在页面顶部", () => {
  const data: ListQuotaOutput = {
    providers: [
      makeStaleGroup(),
      {
        provider: "agy",
        status: "ok",
        unavailableReason: null,
        dataUpdatedAt: STALE_AT_ISO,
        accounts: [makeAccount({ accountId: "2", slotNumber: 2, shortName: "测试乙" })],
      },
    ],
    fetchedAt: "2026-12-25T08:00:00.000Z",
    cacheTtlSeconds: 180,
    nextManualRefreshAt: null,
  };

  render(
    <QuotaPage
      locale="zh-CN"
      state={{ status: "ready", data, isRefreshing: false, refreshError: null }}
      referenceNowMs={NOW_MS}
      onRetry={vi.fn()}
    />,
  );

  const banner = screen.getByTestId("quota-stale-banner-claude_code");
  const claudeCard = banner.closest("article");
  expect(claudeCard).not.toBeNull();
  expect(claudeCard?.textContent ?? "").toContain("Claude Code");
  expect(banner.textContent).not.toContain("刷新失败");
  expect(banner.textContent).not.toContain("旧数据");
});

it("额度页登录已过期账号：只显示「查不到 · 登录已过期」，不再重复整句说明", () => {
  const expired = makeAccount({
    status: "unavailable",
    unavailableReason: "login_expired",
    fiveHour: { status: "unavailable", reason: "login_expired" },
    sevenDay: { status: "unavailable", reason: "login_expired" },
  });

  const { rerender } = render(
    <QuotaAccountRow locale="zh-CN" account={expired} referenceNowMs={NOW_MS} />,
  );
  const zhText = screen.getByText("查不到 · 登录已过期").parentElement?.textContent ?? "";
  expect(zhText).toContain("查不到 · 登录已过期");
  expect(zhText).not.toContain("当前账号登录已过期，请重新登录后刷新。");

  rerender(<QuotaAccountRow locale="en" account={expired} referenceNowMs={NOW_MS} />);
  const enRow = screen.getByText("Unavailable · Login expired").parentElement?.textContent ?? "";
  expect(enRow).toContain("Unavailable · Login expired");
  expect(enRow).not.toContain("Account login has expired; sign in again and refresh.");
});

it("额度页刷新冷却按钮文案：中文写「134 秒」，英文写「134s」，不再写「刷新（134 秒）」", () => {
  expect(t("zh-CN", "quota.refresh_cooldown", { seconds: 134 })).toBe("134 秒");
  expect(formatQuotaRefreshButtonLabel("zh-CN", false, 134)).toBe("134 秒");
  expect(formatQuotaRefreshButtonLabel("zh-CN", false, 134)).not.toContain("刷新（");

  expect(t("en", "quota.refresh_cooldown", { seconds: 134 })).toBe("134s");
  expect(formatQuotaRefreshButtonLabel("en", false, 134)).toBe("134s");
  expect(formatQuotaRefreshButtonLabel("en", false, 134)).not.toMatch(/^Refresh \(/iu);
});

it("[守住] 额度页刷新中与空闲态按钮文案保持不变", () => {
  expect(formatQuotaRefreshButtonLabel("zh-CN", true, 30)).toBe("刷新中…");
  expect(formatQuotaRefreshButtonLabel("zh-CN", false, 0)).toBe("刷新");
  expect(formatQuotaRefreshButtonLabel("en", true, 30)).toBe("Refreshing…");
  expect(formatQuotaRefreshButtonLabel("en", false, 0)).toBe("Refresh");
});

it("额度页无 detail 的 INTERNAL_ERROR：说清「读取额度列表失败」，不再出现「内部发生未预期错误。」", () => {
  const { rerender } = render(
    <QuotaPage
      locale="zh-CN"
      state={{ status: "error", errorCode: "INTERNAL_ERROR", errorDetail: null, isRefreshing: false }}
      referenceNowMs={NOW_MS}
      onRetry={vi.fn()}
    />,
  );
  const zhAlert = screen.getByRole("alert").textContent;
  expect(zhAlert).toContain(t("zh-CN", "errors.step.quota_list"));
  expect(zhAlert).not.toContain("内部发生未预期错误。");

  rerender(
    <QuotaPage
      locale="en"
      state={{ status: "error", errorCode: "INTERNAL_ERROR", errorDetail: null, isRefreshing: false }}
      referenceNowMs={NOW_MS}
      onRetry={vi.fn()}
    />,
  );
  const enAlert = screen.getByRole("alert").textContent;
  expect(enAlert).toContain(t("en", "errors.step.quota_list"));
  expect(enAlert).not.toContain("An unexpected internal error occurred.");
});

it("问题卡无 detail 的 INTERNAL_ERROR：说清「提交回答失败」，不再出现「内部发生未预期错误。」", () => {
  const { rerender } = render(
    <QuestionFeedbackBanner
      locale="zh-CN"
      feedback={{
        kind: "error",
        questionId: QUESTION_ID,
        agentId: null,
        errorCode: "INTERNAL_ERROR",
        errorDetail: null,
      }}
      onDismiss={vi.fn()}
    />,
  );
  const zhBanner = screen.getByTestId("questions-feedback-banner").textContent;
  expect(zhBanner).toContain(t("zh-CN", "errors.step.questions_answer"));
  expect(zhBanner).not.toContain("内部发生未预期错误。");

  rerender(
    <QuestionFeedbackBanner
      locale="en"
      feedback={{
        kind: "error",
        questionId: QUESTION_ID,
        agentId: null,
        errorCode: "INTERNAL_ERROR",
        errorDetail: null,
      }}
      onDismiss={vi.fn()}
    />,
  );
  const enBanner = screen.getByTestId("questions-feedback-banner").textContent;
  expect(enBanner).toContain(t("en", "errors.step.questions_answer"));
  expect(enBanner).not.toContain("An unexpected internal error occurred.");
});

it.each([
  ["devices.list", "errors.step.devices_list", "读取设备列表失败", "Failed to load devices"],
  ["quota.list", "errors.step.quota_list", "读取额度列表失败", "Failed to load quota"],
  ["issues.get", "errors.step.issues_get", "读取工单详情失败", "Failed to load issue details"],
  ["questions.answer", "errors.step.questions_answer", "提交回答失败", "Failed to submit answer"],
] as const)(
  "[守住] DetailedErrorAlert 对 %s 显示对应步骤文案与错误编号（中英文）",
  (step, key, zhStep, enStep) => {
    expect(t("zh-CN", key)).toBe(zhStep);
    expect(t("en", key)).toBe(enStep);

    const { rerender } = render(
      <DetailedErrorAlert
        locale="zh-CN"
        detail={{ errorId: ERROR_ID, step, summary: "fake detail", retryable: true }}
        testId="step-alert"
      />,
    );
    const zhBox = screen.getByTestId("step-alert");
    expect(within(zhBox).getByText(zhStep)).toBeTruthy();
    expect(zhBox.textContent).toContain(ERROR_ID);
    expect(zhBox.textContent).not.toContain("内部发生未预期错误。");

    rerender(
      <DetailedErrorAlert
        locale="en"
        detail={{ errorId: ERROR_ID, step, summary: "fake detail", retryable: true }}
        testId="step-alert"
      />,
    );
    const enBox = screen.getByTestId("step-alert");
    expect(within(enBox).getByText(enStep)).toBeTruthy();
    expect(enBox.textContent).toContain(ERROR_ID);
    expect(enBox.textContent).not.toContain("An unexpected internal error occurred.");
  },
);
