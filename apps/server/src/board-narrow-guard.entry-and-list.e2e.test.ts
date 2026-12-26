import { expect, it } from "vitest";
import { withBoardBrowserContext } from "./board-browser-test-fixture.ts";
import {
  DEFAULT_NARROW_VIEWPORT,
  NARROW_GUARD_LOCALES,
  NARROW_GUARD_VIEWPORTS,
  measureNarrowPageViolations,
  partitionTinyHitTargets,
  withNarrowGuardBoard,
} from "./testing/board-narrow-guard-test-fixture.ts";

for (const locale of NARROW_GUARD_LOCALES) {
  it(`窄屏检查 entry-and-list（${locale}）：390/320 配对页与对话列表页无横向溢出、切断无省略或新增小热区`, async () => {
    await withNarrowGuardBoard(`entry-${locale}`, async (env) => {
      await withBoardBrowserContext({ locale, viewport: DEFAULT_NARROW_VIEWPORT }, async (context) => {
        const page = await context.newPage();
        for (const viewport of NARROW_GUARD_VIEWPORTS) {
          await page.setViewportSize(viewport);
          await page.goto(new URL("/", env.server.baseUrl).href);
          await page.locator("main").waitFor({ state: "visible", timeout: 5_000 });
          const pairing = await measureNarrowPageViolations(page);
          expect(pairing.pageOverflow, `${locale} ${String(viewport.width)}px 配对页无横向滚动`).toBeLessThanOrEqual(1);
          expect(pairing.clippedWithoutEllipsis, `${locale} ${String(viewport.width)}px 配对页无切断无省略号`).toEqual([]);
          expect(pairing.ellipsisUnderThreeChars, `${locale} ${String(viewport.width)}px 配对页无省略后不足 3 字`).toEqual([]);
          expect(pairing.tinyHitTarget, `${locale} ${String(viewport.width)}px 配对页热区 >= 44px`).toEqual([]);
        }
        await page.goto(new URL(`/#code=${encodeURIComponent(env.code)}`, env.server.baseUrl).href);
        await page.getByTestId("project-list").waitFor({ state: "visible", timeout: 8_000 });
        for (const viewport of NARROW_GUARD_VIEWPORTS) {
          await page.setViewportSize(viewport);
          const list = await measureNarrowPageViolations(page);
          const hitCheck = partitionTinyHitTargets("project_list", list.tinyHitTarget);
          expect(list.pageOverflow, `${locale} ${String(viewport.width)}px 列表页无横向滚动`).toBeLessThanOrEqual(1);
          expect(list.clippedWithoutEllipsis, `${locale} ${String(viewport.width)}px 列表页无切断无省略号`).toEqual([]);
          expect(list.ellipsisUnderThreeChars, `${locale} ${String(viewport.width)}px 列表页无省略后不足 3 字`).toEqual([]);
          expect(hitCheck.unexpected, `${locale} ${String(viewport.width)}px 列表页无新增小热区`).toEqual([]);
          expect(hitCheck.resolved, `${locale} ${String(viewport.width)}px 列表页已修小热区需从例外表删除`).toEqual([]);
        }
      });
    });
  });
}
