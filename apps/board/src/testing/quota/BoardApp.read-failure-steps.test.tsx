// @vitest-environment happy-dom
import { ProjectIdSchema, type QuotaProviderGroup } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MainStageSubpageFrame } from "../../agents/sidebar/MainStageSubpageFrame.tsx";
import { IssueDetailView } from "../../gh/issues/IssueDetailView.tsx";
import { DevicesView } from "../../pairing/devices/DevicesView.tsx";
import { QuotaPage } from "../../quota/QuotaPage.tsx";
import { QuotaProviderCard } from "../../quota/QuotaProviderCard.tsx";
import { formatLocalClock } from "../../quota/quota-labels.ts";
import { createBoardApiClient, type BoardApiClientBundle } from "../../shared/api/api-client.ts";

// #1620 第 13 行：后台回的 500 不带编号和步骤时，设备页和工单详情也要说清是哪一步，不退回笼统旧句。
// #1620「每张都一样的要求」：旧数据提示写短以后，读屏念的那句要完整（哪一家、什么原因、几点的数据）。

const LOCALES: readonly Locale[] = ["zh-CN", "en"];
const NOW_MS = Date.parse("2026-12-25T08:00:00.000Z");
const STALE_AT_ISO = "2026-12-25T06:15:00.000Z";

afterEach(() => {
  cleanup();
});

/** 每个接口都回 500，不带编号、步骤。 */
function failingBundle(): BoardApiClientBundle {
  const body = JSON.stringify({ defined: false, status: 500, code: "INTERNAL_SERVER_ERROR", message: "Internal server error" });
  return createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: () => Promise.resolve(new Response(body, { status: 500, headers: { "content-type": "application/json" } })),
  });
}

it.each(LOCALES)("设备列表读取失败、后台没给步骤：写「读取设备列表失败」（%s）", async (locale) => {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DevicesView
        locale={locale} apiBundle={failingBundle()} now={() => NOW_MS} nowMs={NOW_MS}
        onUnauthorized={vi.fn()} onVersionMismatch={vi.fn()}
      />
    </QueryClientProvider>,
  );
  const alert = (await screen.findAllByRole("alert"))[0];
  expect(alert?.textContent).toContain(t(locale, "errors.step.devices_list"));
  expect(alert?.textContent).not.toContain(t(locale, "errors.message.internal_error"));
});

it.each(LOCALES)("工单详情读取失败、后台没给步骤：写「读取工单详情失败」（%s）", async (locale) => {
  render(
    <IssueDetailView
      locale={locale} apiBundle={failingBundle()} projects={[]}
      target={{ projectId: ProjectIdSchema.parse("repo:aaaaaaaaaaaaaaaa"), number: 111 }}
      onClose={vi.fn()} onOpenAgent={vi.fn()} onUnauthorized={vi.fn()} onVersionMismatch={vi.fn()}
    />,
  );
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain(t(locale, "errors.step.issues_get"));
  expect(alert.textContent).not.toContain(t(locale, "errors.message.internal_error"));
});

it.each(LOCALES)("额度页已有数据、再刷新失败、后台没给步骤：写「读取额度列表失败」（%s）", (locale) => {
  const data = { providers: [], fetchedAt: STALE_AT_ISO, cacheTtlSeconds: 180, nextManualRefreshAt: null };
  render(
    <QuotaPage
      locale={locale} referenceNowMs={NOW_MS} onRetry={vi.fn()}
      state={{ status: "ready", data, isRefreshing: false, refreshError: "INTERNAL_ERROR", refreshErrorDetail: null }}
    />,
  );
  expect(screen.getByRole("status").textContent).toBe(t(locale, "errors.step.quota_list"));
});

it.each(LOCALES)("旧数据提示的读屏名字和悬停全称：哪一家、什么原因、几点的数据都在（%s）", (locale) => {
  const group: QuotaProviderGroup = {
    provider: "claude_code", status: "ok", unavailableReason: null, dataUpdatedAt: STALE_AT_ISO, lastKnownAt: STALE_AT_ISO,
    stale: true, refreshErrorReason: "rate_limited", accounts: [],
  };
  render(<QuotaProviderCard locale={locale} group={group} referenceNowMs={NOW_MS} />);
  const banner = screen.getByTestId("quota-stale-banner-claude_code");
  const clock = formatLocalClock(STALE_AT_ISO) ?? "missing clock";
  for (const attribute of ["aria-label", "title"]) {
    const full = banner.getAttribute(attribute) ?? "";
    expect(full, attribute).toContain(t(locale, "board.provider_claude_code"));
    expect(full, attribute).toMatch(/受限|频繁|rate.limited/iu);
    expect(full, attribute).toContain(clock);
  }
});

it("页头副标题在窄屏会省略：悬停看得到全称", () => {
  const subtitle = t("en", "errors.recent.subtitle", { count: 12 });
  render(<MainStageSubpageFrame locale="en" title={t("en", "errors.recent.title")} subtitle={subtitle}><p /></MainStageSubpageFrame>);
  expect(screen.getByText(subtitle).getAttribute("title")).toBe(subtitle);
});
