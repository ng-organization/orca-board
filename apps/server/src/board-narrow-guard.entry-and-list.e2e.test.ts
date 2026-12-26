import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects, withBoardBrowserContext } from "./board-browser-test-fixture.ts";
import {
  DEFAULT_NARROW_VIEWPORT,
  NARROW_GUARD_LOCALES,
  NARROW_GUARD_VIEWPORTS,
  measureNarrowPageViolations,
  partitionTinyHitTargets,
  withNarrowGuardBoard,
} from "./testing/board-narrow-guard-test-fixture.ts";

const RectSchema = z.object({
  left: z.number(),
  top: z.number(),
  right: z.number(),
  bottom: z.number(),
  width: z.number(),
  height: z.number(),
});

type BoxRect = z.infer<typeof RectSchema>;

const HitMetricsSchema = z.object({
  toggleRaw: RectSchema,
  toggleClipped: RectSchema,
  agentClipped: RectSchema,
  errorsRaw: RectSchema,
  errorsClipped: RectSchema,
});

const HeaderAlignmentSchema = z.object({
  headerRight: z.number(),
  headerPaddingRight: z.number(),
  innerRight: z.number(),
  innerLeft: z.number(),
  waitingRight: z.number(),
  badgeText: z.string(),
});

const DesktopMetricsSchema = z.object({
  toggleWidth: z.number(),
  toggleHeight: z.number(),
  errorsWidth: z.number(),
  errorsHeight: z.number(),
  errorsInnerWidth: z.number(),
  errorsInnerHeight: z.number(),
});

const SAMPLE_ERROR_IDS = [
  "E-000001",
  "E-000002",
  "E-000003",
  "E-000004",
  "E-000005",
  "E-000006",
  "E-000007",
  "E-000008",
  "E-000009",
  "E-00000A",
  "E-00000B",
  "E-00000C",
] as const;

const ERROR_TIMESTAMP = "2026-12-20T10:10:00.000Z";

function buildRecentErrorItems(count: number): readonly {
  readonly errorId: string;
  readonly step: string;
  readonly summary: string;
  readonly retryable: boolean;
  readonly count: number;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
}[] {
  return SAMPLE_ERROR_IDS.slice(0, count).map((errorId, index) => ({
    errorId,
    step: "conversations.get",
    summary: `sample error ${String(index + 1)}`,
    retryable: false,
    count: 1,
    firstSeenAt: ERROR_TIMESTAMP,
    lastSeenAt: ERROR_TIMESTAMP,
  }));
}

function rectsOverlap(a: BoxRect, b: BoxRect): boolean {
  const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return overlapX > 0.5 && overlapY > 0.5;
}

async function readNarrowHitMetrics(page: Page): Promise<z.infer<typeof HitMetricsSchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    };
    const toRect = (r) => ({
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: Math.max(0, r.right - r.left),
      height: Math.max(0, r.bottom - r.top),
    });
    const intersectClip = (el) => {
      const box = el.getBoundingClientRect();
      let left = box.left;
      let top = box.top;
      let right = box.right;
      let bottom = box.bottom;
      let cur = el.parentElement;
      while (cur && cur instanceof HTMLElement) {
        const s = getComputedStyle(cur);
        const clipsX = s.overflowX === "hidden" || s.overflowX === "clip" || s.overflowX === "auto" || s.overflowX === "scroll";
        const clipsY = s.overflowY === "hidden" || s.overflowY === "clip" || s.overflowY === "auto" || s.overflowY === "scroll";
        if (clipsX || clipsY) {
          const cr = cur.getBoundingClientRect();
          if (clipsX) {
            left = Math.max(left, cr.left);
            right = Math.min(right, cr.right);
          }
          if (clipsY) {
            top = Math.max(top, cr.top);
            bottom = Math.min(bottom, cr.bottom);
          }
        }
        cur = cur.parentElement;
      }
      return {
        raw: toRect(box),
        clipped: toRect({ left, top, right, bottom }),
      };
    };
    const toggle = Array.from(document.querySelectorAll('[data-testid^="project-row-"] button[aria-expanded]')).find(isVisible);
    const agent = Array.from(document.querySelectorAll('[data-testid^="agent-open-"]')).find(isVisible);
    const errors = Array.from(document.querySelectorAll('[data-testid="recent-errors-open-button"]')).find(isVisible);
    if (!toggle || !agent || !errors) {
      throw new Error("missing visible list hit target elements");
    }
    const toggleBounds = intersectClip(toggle);
    const agentBounds = intersectClip(agent);
    const errorsBounds = intersectClip(errors);
    return {
      toggleRaw: toggleBounds.raw,
      toggleClipped: toggleBounds.clipped,
      agentClipped: agentBounds.clipped,
      errorsRaw: errorsBounds.raw,
      errorsClipped: errorsBounds.clipped,
    };
  })()`);
  return HitMetricsSchema.parse(raw);
}

async function readHeaderAlignment(page: Page): Promise<z.infer<typeof HeaderAlignmentSchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    };
    const header = Array.from(document.querySelectorAll('[data-testid="sidebar-header"]')).find(isVisible);
    const waiting = Array.from(document.querySelectorAll('[data-testid="waiting-count"]')).find(isVisible);
    const errorsBtn = Array.from(document.querySelectorAll('[data-testid="recent-errors-open-button"]')).find(isVisible);
    const badge = Array.from(document.querySelectorAll('[data-testid="recent-errors-badge"]')).find(isVisible);
    const inner = errorsBtn ? errorsBtn.firstElementChild : null;
    if (!header || !waiting || !errorsBtn || !badge || !(inner instanceof HTMLElement)) {
      throw new Error("missing visible header alignment elements");
    }
    const headerRect = header.getBoundingClientRect();
    const headerStyle = getComputedStyle(header);
    const innerRect = inner.getBoundingClientRect();
    const waitingRect = waiting.getBoundingClientRect();
    return {
      headerRight: headerRect.right,
      headerPaddingRight: parseFloat(headerStyle.paddingRight) || 0,
      innerRight: innerRect.right,
      innerLeft: innerRect.left,
      waitingRight: waitingRect.right,
      badgeText: (badge.textContent || "").trim(),
    };
  })()`);
  return HeaderAlignmentSchema.parse(raw);
}

async function readDesktopMetrics(page: Page): Promise<z.infer<typeof DesktopMetricsSchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const sidebar = document.querySelector("aside.board-sidebar");
    if (!(sidebar instanceof HTMLElement)) throw new Error("missing desktop sidebar");
    const toggle = sidebar.querySelector('[data-testid^="project-row-"] button[aria-expanded]');
    const errorsBtn = sidebar.querySelector('[data-testid="recent-errors-open-button"]');
    const errorsInner = errorsBtn ? errorsBtn.firstElementChild : null;
    if (!(toggle instanceof HTMLElement) || !(errorsBtn instanceof HTMLElement) || !(errorsInner instanceof HTMLElement)) {
      throw new Error("missing desktop sidebar buttons");
    }
    const tBox = toggle.getBoundingClientRect();
    const eBox = errorsBtn.getBoundingClientRect();
    const iBox = errorsInner.getBoundingClientRect();
    return {
      toggleWidth: tBox.width,
      toggleHeight: tBox.height,
      errorsWidth: eBox.width,
      errorsHeight: eBox.height,
      errorsInnerWidth: iBox.width,
      errorsInnerHeight: iBox.height,
    };
  })()`);
  return DesktopMetricsSchema.parse(raw);
}

async function openListPage(page: Page, baseUrl: string, code: string): Promise<void> {
  await page.goto(new URL(`/#code=${encodeURIComponent(code)}`, baseUrl).href);
  await page.getByTestId("project-list").waitFor({ state: "visible", timeout: 8_000 });
  await expandCollapsedProjects(page);
}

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
        await openListPage(page, env.server.baseUrl, env.code);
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

  it(`窄屏热区与边缘点击（${locale}）：390/320 展开按钮与出错记录按钮可见可点 >= 44px、零重叠且四边内 2px 可命中`, async () => {
    await withNarrowGuardBoard(`hit-${locale}`, async (env) => {
      await withBoardBrowserContext({ locale, viewport: DEFAULT_NARROW_VIEWPORT, hasTouch: true }, async (context) => {
        const page = await context.newPage();
        await openListPage(page, env.server.baseUrl, env.code);
        for (const viewport of NARROW_GUARD_VIEWPORTS) {
          await page.setViewportSize(viewport);
          const toggle = page.locator('[data-testid^="project-row-"] button[aria-expanded]').filter({ visible: true }).first();
          await toggle.waitFor({ state: "visible", timeout: 5_000 });
          const metrics = await readNarrowHitMetrics(page);
          const label = `${locale} ${String(viewport.width)}px`;

          expect(metrics.toggleClipped.width, `${label} 展开按钮可见宽度 >= 43.5`).toBeGreaterThanOrEqual(43.5);
          expect(metrics.toggleClipped.height, `${label} 展开按钮可见高度 >= 43.5`).toBeGreaterThanOrEqual(43.5);
          expect(metrics.errorsClipped.width, `${label} 出错记录按钮可见宽度 >= 43.5`).toBeGreaterThanOrEqual(43.5);
          expect(metrics.errorsClipped.height, `${label} 出错记录按钮可见高度 >= 43.5`).toBeGreaterThanOrEqual(43.5);
          expect(rectsOverlap(metrics.toggleClipped, metrics.agentClipped), `${label} 展开按钮与首条对话行零重叠`).toBe(false);

          const togglePoints: readonly { readonly name: string; readonly x: number; readonly y: number }[] = [
            { name: "bottom", x: metrics.toggleRaw.left + metrics.toggleRaw.width / 2, y: metrics.toggleRaw.bottom - 2 },
            { name: "top", x: metrics.toggleRaw.left + metrics.toggleRaw.width / 2, y: metrics.toggleRaw.top + 2 },
            { name: "left", x: metrics.toggleRaw.left + 2, y: metrics.toggleRaw.top + metrics.toggleRaw.height / 2 },
          ];
          for (const pt of togglePoints) {
            const before = await toggle.getAttribute("aria-expanded");
            const expectedAfter = before === "true" ? "false" : "true";
            await page.touchscreen.tap(pt.x, pt.y);
            expect(await toggle.getAttribute("aria-expanded"), `${label} 轻触展开按钮 ${pt.name} 边内 2px 应切换展开态`).toBe(expectedAfter);
            expect(await page.getByTestId("project-list").isVisible(), `${label} 轻触展开按钮 ${pt.name} 边内 2px 不得打开对话`).toBe(true);
            if ((await toggle.getAttribute("aria-expanded")) === "false") {
              await toggle.click();
            }
          }

          const errorPoints: readonly { readonly name: string; readonly x: number; readonly y: number }[] = [
            { name: "top", x: metrics.errorsRaw.left + metrics.errorsRaw.width / 2, y: metrics.errorsRaw.top + 2 },
            { name: "bottom", x: metrics.errorsRaw.left + metrics.errorsRaw.width / 2, y: metrics.errorsRaw.bottom - 2 },
            { name: "left", x: metrics.errorsRaw.left + 2, y: metrics.errorsRaw.top + metrics.errorsRaw.height / 2 },
            { name: "right", x: metrics.errorsRaw.right - 2, y: metrics.errorsRaw.top + metrics.errorsRaw.height / 2 },
          ];
          for (const pt of errorPoints) {
            await page.touchscreen.tap(pt.x, pt.y);
            await page.getByTestId("recent-errors-page").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 5_000 });
            await page.getByTestId("conversations-open-button").filter({ visible: true }).first().tap();
            await page.getByTestId("project-list").waitFor({ state: "visible", timeout: 5_000 });
          }
        }
      });
    });
  });
}

it("窄屏头部出错计数排版回归：390/320 同时存在等待计数与错误计数时胶囊右对齐且保留间距", async () => {
  await withNarrowGuardBoard("header-count", async (env) => {
    const blockedStatus = {
      state: "blocked",
      kind: "permission",
      app: "claude-code",
      msg: "approve Bash: echo ok",
    } as const;
    const blockedMs = Date.parse("2026-12-09T09:05:00.000Z");
    env.fakeHerdr.patchTerminal("t1", { status: blockedStatus, reported: true, statusMs: blockedMs });
    env.fakeHerdr.emitEvent({
      type: "status",
      terminal: "t1",
      data: { status: blockedStatus, reported: true, status_ms: blockedMs },
    });

    await withBoardBrowserContext({ locale: "zh-CN", viewport: DEFAULT_NARROW_VIEWPORT, hasTouch: true }, async (context) => {
      for (const count of [12, 3]) {
        const page = await context.newPage();
        await page.route("**/api/board/recent-errors", async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ items: buildRecentErrorItems(count) }),
          });
        });
        await openListPage(page, env.server.baseUrl, env.code);
        await page.getByTestId("waiting-count").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
        await page.getByTestId("recent-errors-badge").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });

        for (const viewport of NARROW_GUARD_VIEWPORTS) {
          await page.setViewportSize(viewport);
          const layout = await readHeaderAlignment(page);
          const label = `count=${String(count)} ${String(viewport.width)}px`;
          expect(layout.badgeText, `${label} 显示错误计数`).toBe(String(count));
          expect(
            Math.abs(layout.headerRight - layout.headerPaddingRight - layout.innerRight),
            `${label} 可见胶囊右边缘与头部右内边距对齐`,
          ).toBeLessThanOrEqual(1.5);
          expect(
            layout.innerLeft - layout.waitingRight,
            `${label} 可见胶囊与等待计数之间保留间距`,
          ).toBeGreaterThanOrEqual(5);
        }
        await page.close();
      }
    });
  });
});

it("电脑宽度（1280×800）不退步：展开按钮维持约 16×16 且整行点击行为照旧", async () => {
  await withNarrowGuardBoard("desktop-regression", async (env) => {
    await withBoardBrowserContext({ locale: "zh-CN", viewport: { width: 1280, height: 800 } }, async (context) => {
      const page = await context.newPage();
      await page.goto(new URL(`/#code=${encodeURIComponent(env.code)}`, env.server.baseUrl).href);
      const sidebar = page.getByTestId("sidebar-project-list");
      await sidebar.waitFor({ state: "visible", timeout: 8_000 });
      await expandCollapsedProjects(sidebar);

      const metrics = await readDesktopMetrics(page);
      expect(metrics.toggleWidth).toBeGreaterThanOrEqual(14);
      expect(metrics.toggleWidth).toBeLessThanOrEqual(20);
      expect(metrics.toggleHeight).toBeGreaterThanOrEqual(14);
      expect(metrics.toggleHeight).toBeLessThanOrEqual(20);
      expect(metrics.errorsHeight).toBeLessThan(40);
      expect(metrics.errorsWidth).toBeCloseTo(metrics.errorsInnerWidth, 0);
      expect(metrics.errorsHeight).toBeCloseTo(metrics.errorsInnerHeight, 0);

      const projectRow = sidebar.locator('[data-testid^="project-row-"]').first();
      const toggle = projectRow.locator("button[aria-expanded]").first();
      const titleBox = await projectRow.locator("h2").boundingBox();
      if (titleBox === null) throw new Error("missing desktop project row title box");
      const titleX = titleBox.x + titleBox.width / 2;
      const titleY = titleBox.y + titleBox.height / 2;
      expect(await toggle.getAttribute("aria-expanded")).toBe("true");
      await page.mouse.click(titleX, titleY);
      expect(await toggle.getAttribute("aria-expanded")).toBe("false");
      await page.mouse.click(titleX, titleY);
      expect(await toggle.getAttribute("aria-expanded")).toBe("true");
    });
  });
});
