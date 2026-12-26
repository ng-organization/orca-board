import { expect, it } from "vitest";
import { withBoardBrowserContext } from "./board-browser-test-fixture.ts";
import { openBoardPage } from "./testing/board-open-page-test-fixture.ts";
import {
  DEFAULT_NARROW_VIEWPORT,
  NARROW_GUARD_LOCALES,
  NARROW_GUARD_VIEWPORTS,
  measureNarrowPageViolations,
  partitionTinyHitTargets,
  withNarrowGuardBoard,
} from "./testing/board-narrow-guard-test-fixture.ts";

for (const locale of NARROW_GUARD_LOCALES) {
  it(`窄屏检查 subpages-a（${locale}）：390/320 首页总览列表与工单列表页无横向溢出、切断无省略或新增小热区`, async () => {
    await withNarrowGuardBoard(`sub-a-${locale}`, async (env) => {
      await withBoardBrowserContext({ locale, viewport: DEFAULT_NARROW_VIEWPORT }, async (context) => {
        const page = await context.newPage();
        await page.goto(new URL(`/#code=${encodeURIComponent(env.code)}`, env.server.baseUrl).href);
        await page.getByTestId("project-list").waitFor({ state: "visible", timeout: 8_000 });
        for (const viewport of NARROW_GUARD_VIEWPORTS) {
          await page.setViewportSize(viewport);
          const overview = await measureNarrowPageViolations(page);
          const hitCheck = partitionTinyHitTargets("project_list", overview.tinyHitTarget);
          expect(overview.pageOverflow, `${locale} ${String(viewport.width)}px 总览页无横向滚动`).toBeLessThanOrEqual(1);
          expect(overview.clippedWithoutEllipsis, `${locale} ${String(viewport.width)}px 总览页无切断无省略号`).toEqual([]);
          expect(overview.ellipsisUnderThreeChars, `${locale} ${String(viewport.width)}px 总览页无省略后不足 3 字`).toEqual([]);
          expect(hitCheck.unexpected, `${locale} ${String(viewport.width)}px 总览页无新增小热区`).toEqual([]);
          expect(hitCheck.resolved, `${locale} ${String(viewport.width)}px 总览页已修小热区需从例外表删除`).toEqual([]);
        }
        await openBoardPage(page, "issues", { triggerPressMs: 5_000 });
        await page.getByTestId("sidebar-issues-page").waitFor({ state: "visible", timeout: 5_000 });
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
