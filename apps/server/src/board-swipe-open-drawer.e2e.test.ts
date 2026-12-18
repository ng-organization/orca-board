import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { openAgentConversation } from "./board-conversation-u5-test-fixture.ts";
import { waitScreenShows } from "./board-live-terminal-test-fixture.ts";
import {
  SWIPE_DIFF_FILE_PATH,
  SWIPE_PLAIN_READY_MARK,
  U12_AGENT_ID,
  U12_AGENT_SCREEN_MARK,
  U12_PROJECT,
  dispatchRealTouchSwipe,
  isMobileDrawerOpen,
  prepareHorizontalScrollTarget,
  withSwipeDrawerBoard,
} from "./board-swipe-open-drawer-test-fixture.ts";
import { openConversationMenuEntry, readViewportBounds } from "./board-u12-test-fixture.ts";

// #722 验收测试（手机上往右滑拉出对话列表；照决定第 92 条②）：
// 1. 390×844 对话页正文往右滑拉出对话列表，拉出后往左滑收回；正常纵向滚动与轻微右移不误触；
// 2. 本身要左右滑的区域（宽代码块、宽表格、改文件差异、终端画面）横滑不拉出抽屉；
// 3. 1280×800 电脑宽度左栏常开、无移动抽屉介入、零横向溢出。

async function assertHorizontalRegionBlocksSwipe(
  page: Page,
  selector: string,
  label: string,
): Promise<void> {
  for (const scrollToMiddle of [false, true]) {
    const target = await prepareHorizontalScrollTarget(page, selector, scrollToMiddle);
    expect(
      target.scrollWidth,
      `${label} 应处于横向可滚动状态（scrollWidth=${String(target.scrollWidth)}, clientWidth=${String(target.clientWidth)}）`,
    ).toBeGreaterThan(target.clientWidth + 20);
    const minScrollLeft = scrollToMiddle ? 10 : 0;
    expect(target.scrollLeft, `${label} 滚动状态应满足预期 scrollLeft >= ${String(minScrollLeft)}`).toBeGreaterThanOrEqual(minScrollLeft);
    const fromX = Math.max(32, target.left + 28);
    const toX = Math.min(target.left + target.width - 16, fromX + 140);
    const y = target.top + Math.min(Math.max(target.height / 2, 16), target.height - 12);
    await dispatchRealTouchSwipe(page, { fromX, fromY: y, toX, toY: y + 2 });
    const phase = scrollToMiddle ? "滚到中间再右滑" : "初始位置右滑";
    expect(await isMobileDrawerOpen(page), `在${label}内${phase}不应拉出对话列表抽屉`).toBe(false);
  }
}

async function assertPlainAreaHitAt(page: Page, x: number, y: number): Promise<void> {
  const isPlain = z.boolean().parse(
    await page.evaluate(`(() => {
      const el = document.elementFromPoint(${String(x)}, ${String(y)});
      if (el === null) return false;
      const inConv = el.closest('[data-testid="conversation-scroll"]') !== null;
      const inGuarded = el.closest('.safe-markdown-code-block, .safe-markdown-table-wrap, [data-testid="file-diff-view"]') !== null;
      return inConv && !inGuarded;
    })()`),
  );
  expect(isPlain, `起滑点 (${String(x)}, ${String(y)}) 应落在普通对话正文区域而非横滚区域`).toBe(true);
}

it("#722 验收 1（390×844 对话页右滑拉出对话列表、左滑收回，且纵向滚动与轻微右移不误触）", async () => {
  await withSwipeDrawerBoard(async ({ openMobileConversation }) => {
    const page = await openMobileConversation();
    expect(await isMobileDrawerOpen(page), "进入对话页时移动抽屉初始应关闭").toBe(false);

    await dispatchRealTouchSwipe(page, { fromX: 180, fromY: 260, toX: 195, toY: 520 });
    expect(await isMobileDrawerOpen(page), "向上纵向滚动（略带 15px 右偏）不应误拉出抽屉").toBe(false);

    await dispatchRealTouchSwipe(page, { fromX: 180, fromY: 520, toX: 195, toY: 260 });
    expect(await isMobileDrawerOpen(page), "向下纵向滚动（略带 15px 右偏）不应误拉出抽屉").toBe(false);

    await dispatchRealTouchSwipe(page, { fromX: 120, fromY: 360, toX: 140, toY: 360, steps: 5 });
    expect(await isMobileDrawerOpen(page), "轻微右移（20px < 25px）不应误拉出抽屉").toBe(false);

    await assertPlainAreaHitAt(page, 80, 360);
    await dispatchRealTouchSwipe(page, { fromX: 80, fromY: 360, toX: 210, toY: 362 });

    const drawer = page.getByTestId("mobile-drawer-content");
    await drawer.waitFor({ state: "visible", timeout: 4_000 });
    expect(await isMobileDrawerOpen(page), "对话页正文右滑 >= 100px 后抽屉应拉出可见").toBe(true);
    expect(await drawer.getByTestId("project-list").isVisible(), "拉出的抽屉内应可见项目列表").toBe(true);
    expect(await drawer.getByText(U12_PROJECT).isVisible(), "拉出的抽屉内应显示项目名").toBe(true);

    await expect.poll(
      async () => (await drawer.boundingBox())?.x ?? -999,
      { message: "抽屉应滑入至左沿就位", timeout: 2_000 },
    ).toBeGreaterThanOrEqual(-1);

    const drawerBox = await drawer.boundingBox();
    if (drawerBox === null) throw new Error("missing visible mobile-drawer-content box");
    const closeFromX = Math.min(220, drawerBox.x + drawerBox.width - 24);
    const closeToX = Math.max(24, drawerBox.x + 16);
    const closeY = Math.min(360, drawerBox.y + drawerBox.height * 0.5);
    await dispatchRealTouchSwipe(page, { fromX: closeFromX, fromY: closeY, toX: closeToX, toY: closeY });

    await expect.poll(
      async () => isMobileDrawerOpen(page),
      { message: "抽屉拉出后往左滑应收回关闭", timeout: 4_000 },
    ).toBe(false);
    await page.context().close();
  });
});

it("#722 验收 2（本身要左右滑的区域不触发：宽代码块、宽表格、改文件差异、终端画面）", async () => {
  await withSwipeDrawerBoard(async ({ openMobileConversation }) => {
    const page = await openMobileConversation();

    await assertHorizontalRegionBlocksSwipe(page, ".safe-markdown-code-block pre", "宽代码块");

    expect(await page.locator(".safe-markdown-table-wrap table").first().isVisible(), "对话页应渲染宽表格").toBe(true);
    await assertHorizontalRegionBlocksSwipe(page, ".safe-markdown-table-wrap", "宽表格");

    const diffToggle = page.locator('[data-testid^="tool-toggle-"]').filter({ hasText: SWIPE_DIFF_FILE_PATH }).first();
    await diffToggle.scrollIntoViewIfNeeded();
    await diffToggle.click();
    await page.getByTestId("file-diff-view").waitFor({ state: "visible", timeout: 5_000 });
    await assertHorizontalRegionBlocksSwipe(page, '[data-testid="file-diff-view"] > div.overflow-auto', "改文件差异");

    await openConversationMenuEntry(page, /^终端画面$/u);
    await page.getByTestId("terminal-screen-view").waitFor({ state: "visible", timeout: 5_000 });
    await waitScreenShows(page, U12_AGENT_SCREEN_MARK, 4_000);

    const terminalBox = await page.getByTestId("terminal-live-screen").boundingBox();
    if (terminalBox === null) throw new Error("missing visible terminal-live-screen box");
    const termFromX = Math.max(40, terminalBox.x + 40);
    const termToX = Math.min(terminalBox.x + terminalBox.width - 20, termFromX + 140);
    const termY = terminalBox.y + Math.min(Math.max(terminalBox.height / 2, 24), 160);
    await dispatchRealTouchSwipe(page, { fromX: termFromX, fromY: termY, toX: termToX, toY: termY + 2 });
    expect(await isMobileDrawerOpen(page), "在终端画面上右滑不应拉出对话列表抽屉").toBe(false);

    await page.context().close();
  });
});

it("#722 验收 3（1280×800 电脑宽度左栏常开不受影响，无移动抽屉弹窗介入且零横向溢出）", async () => {
  await withSwipeDrawerBoard(async ({ openDesktopBoard }) => {
    const page = await openDesktopBoard();
    const sidebar = page.getByTestId("sidebar-project-list");
    expect(await sidebar.isVisible(), "1280×800 桌面左栏应常开可见").toBe(true);
    expect(await sidebar.getByText(U12_PROJECT).isVisible(), "桌面左栏应显示项目名").toBe(true);

    await openAgentConversation(page, U12_AGENT_ID);
    await page.getByText(SWIPE_PLAIN_READY_MARK).waitFor({ state: "visible", timeout: 8_000 });

    expect(await sidebar.isVisible(), "打开对话后桌面左栏仍应常开可见").toBe(true);
    expect(await page.getByTestId("conversation-view").isVisible(), "桌面右侧对话区应可见").toBe(true);
    expect(await page.getByTestId("mobile-drawer-content").count(), "桌面宽度不应渲染移动抽屉弹窗").toBe(0);
    expect(await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).count(), "桌面宽度不应显示移动抽屉触发按钮").toBe(0);

    const bounds = await readViewportBounds(page);
    expect(bounds.scrollWidth, "1280×800 桌面视图应零横向溢出").toBeLessThanOrEqual(bounds.clientWidth + 1);
    await page.context().close();
  });
});
