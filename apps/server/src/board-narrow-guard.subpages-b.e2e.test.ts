import { API_PREFIX, ListQuotaOutputSchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import { withBoardBrowserContext } from "./board-browser-test-fixture.ts";
import { openBoardPage, tapEntry } from "./testing/board-open-page-test-fixture.ts";
import {
  DEFAULT_NARROW_VIEWPORT,
  NARROW_GUARD_LOCALES,
  NARROW_GUARD_LONG_CONTENT,
  NARROW_GUARD_VIEWPORTS,
  measureNarrowPageViolations,
  partitionTinyHitTargets,
  withNarrowGuardBoard,
} from "./testing/board-narrow-guard-test-fixture.ts";

const STARTED_AT = "2026-12-09T09:30:00.000Z";
const QUOTA_ACCOUNT_ZH = "用于窄屏回归检查的超长额度账号名称测试";

for (const locale of NARROW_GUARD_LOCALES) {
  it(`窄屏检查 subpages-b（${locale}）：390/320 CI 页与长内容额度页无横向溢出、切断无省略或新增小热区`, async () => {
    await withNarrowGuardBoard(`sub-b-${locale}`, async (env) => {
      await withBoardBrowserContext({ locale, viewport: DEFAULT_NARROW_VIEWPORT, hasTouch: true }, async (context) => {
        const quotaAccount =
          locale === "zh-CN"
            ? QUOTA_ACCOUNT_ZH
            : NARROW_GUARD_LONG_CONTENT.quotaAccountEn;
        await context.route((url) => url.pathname === `${API_PREFIX}/ci`, async (route) => {
          const payload = {
            projects: [
              {
                projectId: env.projectId,
                projectName: env.projectName,
                owner: "example-org",
                repo: "alpha-remote",
                queued: [],
                inProgress: [
                  {
                    id: 1001,
                    workflowName: NARROW_GUARD_LONG_CONTENT.workflow,
                    branch: NARROW_GUARD_LONG_CONTENT.branch,
                    event: "push",
                    startedAt: STARTED_AT,
                    htmlUrl: NARROW_GUARD_LONG_CONTENT.projectOrigin,
                    jobs: [
                      {
                        id: 10010,
                        name: "job-narrow-guard",
                        status: "in_progress",
                        runnerKind: "self_hosted",
                        runnerName: NARROW_GUARD_LONG_CONTENT.runnerName,
                        htmlUrl: NARROW_GUARD_LONG_CONTENT.projectOrigin,
                      },
                    ],
                    jobsError: null,
                  },
                ],
                completed: [],
                runners: {
                  status: "available",
                  items: [{ name: NARROW_GUARD_LONG_CONTENT.runnerName, online: true, busy: true, labels: ["self-hosted"] }],
                },
                error: null,
              },
            ],
          };
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(payload) });
        });
        await context.route((url) => url.pathname === `${API_PREFIX}/quota`, async (route) => {
          const windowSpec = { status: "measured" as const, usedPct: 68, resetsAt: null };
          const payload = ListQuotaOutputSchema.parse({
            providers: [
              {
                provider: "claude_code",
                status: "ok",
                unavailableReason: null,
                dataUpdatedAt: STARTED_AT,
                accounts: [
                  {
                    accountId: "1",
                    slotNumber: 1,
                    shortName: quotaAccount,
                    active: true,
                    disabled: false,
                    planLabel: null,
                    fiveHour: windowSpec,
                    sevenDay: windowSpec,
                    extraPools: [],
                    status: "unavailable",
                    unavailableReason: "rate_limited",
                    dataUpdatedAt: STARTED_AT,
                    lastKnownAt: STARTED_AT,
                    retryAt: null,
                  },
                ],
              },
            ],
            fetchedAt: STARTED_AT,
            cacheTtlSeconds: 180,
            nextManualRefreshAt: null,
          });
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(payload) });
        });
        const page = await context.newPage();
        await page.goto(new URL(`/#code=${encodeURIComponent(env.code)}`, env.server.baseUrl).href);
        await page.getByTestId("project-list").waitFor({ state: "visible", timeout: 8_000 });
        await openBoardPage(page, "ci", { press: tapEntry, triggerPressMs: 5_000 });
        await page.getByTestId("sidebar-ci-page").waitFor({ state: "visible", timeout: 5_000 });
        for (const viewport of NARROW_GUARD_VIEWPORTS) {
          await page.setViewportSize(viewport);
          const ci = await measureNarrowPageViolations(page);
          const hitCheck = partitionTinyHitTargets("ci", ci.tinyHitTarget);
          expect(ci.pageOverflow, `${locale} ${String(viewport.width)}px CI 页无横向滚动`).toBeLessThanOrEqual(1);
          expect(ci.clippedWithoutEllipsis, `${locale} ${String(viewport.width)}px CI 页无切断无省略号`).toEqual([]);
          expect(ci.ellipsisUnderThreeChars, `${locale} ${String(viewport.width)}px CI 页无省略后不足 3 字`).toEqual([]);
          expect(hitCheck.unexpected, `${locale} ${String(viewport.width)}px CI 页无新增小热区`).toEqual([]);
          expect(hitCheck.resolved, `${locale} ${String(viewport.width)}px CI 页已修小热区需从例外表删除`).toEqual([]);
        }
        await openBoardPage(page, "quota", { press: tapEntry, triggerPressMs: 5_000 });
        await page.getByText(quotaAccount).first().waitFor({ state: "visible", timeout: 5_000 });
        for (const viewport of NARROW_GUARD_VIEWPORTS) {
          await page.setViewportSize(viewport);
          const quota = await measureNarrowPageViolations(page);
          expect(quota.pageOverflow, `${locale} ${String(viewport.width)}px 额度页无横向滚动`).toBeLessThanOrEqual(1);
          expect(quota.clippedWithoutEllipsis, `${locale} ${String(viewport.width)}px 额度页无切断无省略号`).toEqual([]);
          expect(quota.ellipsisUnderThreeChars, `${locale} ${String(viewport.width)}px 额度页无省略后不足 3 字`).toEqual([]);
          expect(quota.tinyHitTarget, `${locale} ${String(viewport.width)}px 额度页热区 >= 44px`).toEqual([]);
        }
      });
    });
  });
}
