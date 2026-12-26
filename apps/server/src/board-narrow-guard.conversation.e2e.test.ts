import { expect, it } from "vitest";
import { expandCollapsedProjects, withBoardBrowserContext } from "./board-browser-test-fixture.ts";
import {
  DEFAULT_NARROW_VIEWPORT,
  NARROW_GUARD_LOCALES,
  NARROW_GUARD_LONG_CONTENT,
  NARROW_GUARD_VIEWPORTS,
  measureNarrowPageViolations,
  withNarrowGuardBoard,
} from "./testing/board-narrow-guard-test-fixture.ts";

for (const locale of NARROW_GUARD_LOCALES) {
  it(`窄屏检查 conversation（${locale}）：390/320 长 AI 名对话页无横向溢出、切断无省略或小热区`, async () => {
    await withNarrowGuardBoard(`conv-${locale}`, async (env) => {
      await withBoardBrowserContext({ locale, viewport: DEFAULT_NARROW_VIEWPORT, hasTouch: true }, async (context) => {
        const page = await context.newPage();
        await page.goto(new URL(`/#code=${encodeURIComponent(env.code)}`, env.server.baseUrl).href);
        await page.getByTestId("project-list").waitFor({ state: "visible", timeout: 8_000 });
        await expandCollapsedProjects(page);
        await page.getByText(NARROW_GUARD_LONG_CONTENT.aiName).first().tap();
        await page.getByTestId("conversation-view").waitFor({ state: "visible", timeout: 8_000 });
        for (const viewport of NARROW_GUARD_VIEWPORTS) {
          await page.setViewportSize(viewport);
          const measured = await measureNarrowPageViolations(page);
          expect(measured.pageOverflow, `${locale} ${String(viewport.width)}px 对话页无横向滚动`).toBeLessThanOrEqual(1);
          expect(measured.clippedWithoutEllipsis, `${locale} ${String(viewport.width)}px 对话页无切断无省略号`).toEqual([]);
          expect(measured.ellipsisUnderThreeChars, `${locale} ${String(viewport.width)}px 对话页无省略后不足 3 字`).toEqual([]);
          expect(measured.tinyHitTarget, `${locale} ${String(viewport.width)}px 对话页热区 >= 44px`).toEqual([]);
        }
      });
    });
  });
}
