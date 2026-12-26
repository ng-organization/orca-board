import { expect, it } from "vitest";
import { expandCollapsedProjects, withBoardBrowserContext } from "./board-browser-test-fixture.ts";
import {
  DEFAULT_NARROW_VIEWPORT,
  NARROW_GUARD_LOCALES,
  NARROW_GUARD_VIEWPORTS,
  measureNarrowPageViolations,
  partitionTinyHitTargets,
  withNarrowGuardBoard,
} from "./testing/board-narrow-guard-test-fixture.ts";

for (const locale of NARROW_GUARD_LOCALES) {
  it(`窄屏检查 entry-and-list（${locale}）：390/320 配对页与展开态对话列表页无横向溢出、切断无省略或新增小热区`, async () => {
    await withNarrowGuardBoard(`entry-${locale}`, async (env) => {
      await withBoardBrowserContext({ locale, viewport: DEFAULT_NARROW_VIEWPORT, hasTouch: true }, async (context) => {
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
        await expandCollapsedProjects(page);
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
        await page.evaluate(`(() => {
          const probe = document.createElement("div");
          probe.id = "narrow-guard-negative-probe";
          probe.style.position = "fixed";
          probe.style.top = "0";
          probe.style.left = "0";
          probe.style.zIndex = "9999";
          probe.style.backgroundColor = "#fff";

          const clipped = document.createElement("div");
          clipped.style.width = "80px";
          clipped.style.overflowX = "hidden";
          clipped.style.whiteSpace = "nowrap";
          clipped.style.fontSize = "14px";
          const clippedSpan = document.createElement("span");
          clippedSpan.textContent = "被硬裁切且没有省略号的长文本测试内容";
          clipped.appendChild(clippedSpan);

          const ellipsis = document.createElement("div");
          ellipsis.style.width = "32px";
          ellipsis.style.overflowX = "hidden";
          ellipsis.style.textOverflow = "ellipsis";
          ellipsis.style.whiteSpace = "nowrap";
          ellipsis.style.fontSize = "14px";
          ellipsis.textContent = "非常长的省略标题文字内容";

          const tiny = document.createElement("button");
          tiny.type = "button";
          tiny.style.width = "20px";
          tiny.style.height = "20px";
          tiny.style.padding = "0";
          tiny.style.border = "0";
          tiny.textContent = "小按钮";

          probe.appendChild(clipped);
          probe.appendChild(ellipsis);
          probe.appendChild(tiny);
          document.body.appendChild(probe);
        })()`);
        const negative = await measureNarrowPageViolations(page);
        await page.evaluate(`document.getElementById("narrow-guard-negative-probe")?.remove()`);
        expect(negative.clippedWithoutEllipsis.length, `${locale} 负向校验必须抓到切断无省略号`).toBeGreaterThan(0);
        expect(negative.ellipsisUnderThreeChars.length, `${locale} 负向校验必须抓到省略后不足 3 字`).toBeGreaterThan(0);
        expect(negative.tinyHitTarget.some((label) => label.includes("小按钮")), `${locale} 负向校验必须抓到新增小热区`).toBe(true);
      });
    });
  });
}
