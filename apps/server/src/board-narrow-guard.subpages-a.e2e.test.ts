import { API_PREFIX, ISSUE_GROUP_KEYS, ListIssuesOutputSchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import { withBoardBrowserContext } from "./board-browser-test-fixture.ts";
import { openBoardPage, tapEntry } from "./testing/board-open-page-test-fixture.ts";
import {
  DEFAULT_NARROW_VIEWPORT,
  NARROW_GUARD_LOCALES,
  NARROW_GUARD_LONG_CONTENT,
  NARROW_GUARD_VIEWPORTS,
  measureNarrowPageViolations,
  partitionClippedTexts,
  partitionTinyHitTargets,
  withNarrowGuardBoard,
} from "./testing/board-narrow-guard-test-fixture.ts";

const NOW_ISO = "2026-12-09T09:30:00.000Z";
const ISSUE_TITLE_ZH = "这是一个用于窄屏 320px 与 390px 回归检查的超长工单标题测试内容需要正常换行或省略";
const ISSUE_LABEL_ZH = "超长工单标签用于窄屏换行校验";

for (const locale of NARROW_GUARD_LOCALES) {
  it(`窄屏检查 subpages-a（${locale}）：390/320 进度总览页与长内容工单列表页无横向溢出、切断无省略或新增小热区`, async () => {
    await withNarrowGuardBoard(`sub-a-${locale}`, async (env) => {
      await withBoardBrowserContext({ locale, viewport: DEFAULT_NARROW_VIEWPORT, hasTouch: true }, async (context) => {
        const issueTitle =
          locale === "zh-CN"
            ? ISSUE_TITLE_ZH
            : NARROW_GUARD_LONG_CONTENT.issueTitleEn;
        const issueLabel =
          locale === "zh-CN"
            ? ISSUE_LABEL_ZH
            : NARROW_GUARD_LONG_CONTENT.issueLabelEn;
        const issuesPath = `${API_PREFIX}/projects/${env.projectId}/issues`;
        await context.route((url) => decodeURIComponent(url.pathname) === issuesPath, async (route) => {
          const payload = ListIssuesOutputSchema.parse({
            projectId: env.projectId,
            truncated: false,
            groups: ISSUE_GROUP_KEYS.map((key) => ({
              key,
              issues:
                key === "in_progress"
                  ? [
                      {
                        number: 1622,
                        title: issueTitle,
                        url: `${NARROW_GUARD_LONG_CONTENT.projectOrigin.replace(/\.git$/u, "")}/issues/1622`,
                        labels: [issueLabel],
                        updatedAt: NOW_ISO,
                        closedAt: null,
                        pullRequests: [],
                        workGroups: [],
                      },
                    ]
                  : [],
            })),
          });
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(payload) });
        });
        const page = await context.newPage();
        await page.goto(new URL(`/#code=${encodeURIComponent(env.code)}`, env.server.baseUrl).href);
        await page.getByTestId("project-list").waitFor({ state: "visible", timeout: 8_000 });
        await page.getByTestId("overview-open-button").filter({ visible: true }).first().tap();
        const overviewName = locale === "zh-CN" ? "进度总览" : "Work overview";
        await page.getByRole("region", { name: overviewName }).first().waitFor({ state: "visible", timeout: 5_000 });
        const jumpBarName = locale === "zh-CN" ? "跳到" : "Jump to";
        await page.getByRole("navigation", { name: jumpBarName }).first().waitFor({ state: "visible", timeout: 5_000 });
        for (const viewport of NARROW_GUARD_VIEWPORTS) {
          await page.setViewportSize(viewport);
          const overview = await measureNarrowPageViolations(page);
          const clipCheck = partitionClippedTexts("work_overview", overview.clippedWithoutEllipsis);
          expect(overview.pageOverflow, `${locale} ${String(viewport.width)}px 进度总览页无横向滚动`).toBeLessThanOrEqual(1);
          expect(clipCheck.unexpected, `${locale} ${String(viewport.width)}px 进度总览页无新增切断无省略号`).toEqual([]);
          const expectLinuxEn320 = process.platform === "linux" && locale === "en" && viewport.width === 320;
          expect(
            expectLinuxEn320 ? clipCheck.resolved : [],
            `${locale} ${String(viewport.width)}px 进度总览页已修硬裁切需从例外表删除`,
          ).toEqual([]);
          expect(overview.ellipsisUnderThreeChars, `${locale} ${String(viewport.width)}px 进度总览页无省略后不足 3 字`).toEqual([]);
          expect(overview.tinyHitTarget, `${locale} ${String(viewport.width)}px 进度总览页热区 >= 44px`).toEqual([]);
        }
        await openBoardPage(page, "issues", { press: tapEntry, triggerPressMs: 5_000 });
        await page.getByTestId("sidebar-issues-page").waitFor({ state: "visible", timeout: 5_000 });
        const projectToggle = page.getByTestId(`issues-project-${env.projectId}`).locator('button[aria-expanded="false"]').first();
        if ((await projectToggle.count()) > 0) {
          await projectToggle.tap();
        }
        await page.getByText(issueTitle).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 5_000 });
        for (const viewport of NARROW_GUARD_VIEWPORTS) {
          await page.setViewportSize(viewport);
          const issues = await measureNarrowPageViolations(page);
          const hitCheck = partitionTinyHitTargets("issues", issues.tinyHitTarget);
          expect(issues.pageOverflow, `${locale} ${String(viewport.width)}px 工单页无横向滚动`).toBeLessThanOrEqual(1);
          expect(issues.clippedWithoutEllipsis, `${locale} ${String(viewport.width)}px 工单页无切断无省略号`).toEqual([]);
          expect(issues.ellipsisUnderThreeChars, `${locale} ${String(viewport.width)}px 工单页无省略后不足 3 字`).toEqual([]);
          expect(hitCheck.unexpected, `${locale} ${String(viewport.width)}px 工单页无新增小热区`).toEqual([]);
          expect(hitCheck.resolved, `${locale} ${String(viewport.width)}px 工单页已修小热区需从例外表删除`).toEqual([]);
        }
      });
    });
  });
}
