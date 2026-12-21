import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { inPage } from "../board-conversation-style-measure-test-fixture.ts";
import { DESKTOP_1260, withWideBoard } from "./board-wide-layout-scrollbar-test-fixture.ts";

// #1122 返修测试：桌面左栏的 sticky 顶栏与底栏不得遮挡键盘焦点的列表项。
// 1260×740 下左栏列表纵向溢出，用 ArrowDown 逐行走到列表底部，再用 ArrowUp 逐行回到列表顶部；
// 每一步都核对当前聚焦的 role="treeitem" 行既不压在 sidebar-header 下，也不压在 sidebar-bottom-entries 下。
const SidebarFocusMetricsSchema = z.object({
  headerBottom: z.number(),
  headerHeight: z.number(),
  bottomTop: z.number(),
  bottomHeight: z.number(),
  scrollPaddingTop: z.number(),
  scrollPaddingBottom: z.number(),
  scrollTop: z.number(),
  maxScrollTop: z.number(),
  rowTop: z.number(),
  rowBottom: z.number(),
  rowLabel: z.string(),
});
type SidebarFocusMetrics = z.infer<typeof SidebarFocusMetricsSchema>;

const TreeShapeSchema = z.array(z.number());

const SIDEBAR_QUERY_JS = `
  const aside = Array.from(document.querySelectorAll("aside")).find((a) => a.getBoundingClientRect().width > 0);
  if (aside === undefined) throw new Error("no visible desktop sidebar <aside>");
  const header = aside.querySelector('[data-testid="sidebar-header"]');
  const bottom = aside.querySelector('[data-testid="sidebar-bottom-entries"]');
  if (header === null || bottom === null) throw new Error("missing sidebar header or bottom bar");
  const scroller = header.parentElement;
  if (scroller === null) throw new Error("missing sidebar scroll container");
  const trees = Array.from(aside.querySelectorAll('ul[role="tree"]'));
`;

async function readTreeCounts(page: Page): Promise<readonly number[]> {
  return inPage(page, `${SIDEBAR_QUERY_JS}
    return trees.map((ul) => ul.querySelectorAll(':scope > li[role="treeitem"]').length);
  `, TreeShapeSchema);
}

async function focusTreeRow(page: Page, treeIndex: number, rowIndex: number): Promise<void> {
  await inPage(page, `${SIDEBAR_QUERY_JS}
    const ul = trees[${String(treeIndex)}];
    if (ul === undefined) throw new Error("missing tree " + ${String(treeIndex)});
    const items = ul.querySelectorAll(':scope > li[role="treeitem"]');
    const target = items[${String(rowIndex)}];
    if (!(target instanceof HTMLElement)) throw new Error("missing row " + ${String(rowIndex)} + " in tree " + ${String(treeIndex)});
    target.focus();
    return null;
  `, z.null());
}

async function readFocusMetrics(page: Page): Promise<SidebarFocusMetrics> {
  return inPage(page, `${SIDEBAR_QUERY_JS}
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !aside.contains(active) || active.getAttribute("role") !== "treeitem") {
      throw new Error("activeElement is not a sidebar treeitem");
    }
    const hr = header.getBoundingClientRect();
    const br = bottom.getBoundingClientRect();
    const rr = active.getBoundingClientRect();
    const cs = getComputedStyle(scroller);
    return {
      headerBottom: hr.bottom,
      headerHeight: hr.height,
      bottomTop: br.top,
      bottomHeight: br.height,
      scrollPaddingTop: Number.parseFloat(cs.scrollPaddingTop) || 0,
      scrollPaddingBottom: Number.parseFloat(cs.scrollPaddingBottom) || 0,
      scrollTop: scroller.scrollTop,
      maxScrollTop: scroller.scrollHeight - scroller.clientHeight,
      rowTop: rr.top,
      rowBottom: rr.bottom,
      rowLabel: active.getAttribute("data-testid") ?? active.getAttribute("aria-label") ?? active.textContent.trim().slice(0, 40),
    };
  `, SidebarFocusMetricsSchema);
}

function assertRowVisibleBetweenStickyBars(m: SidebarFocusMetrics, direction: "down" | "up"): void {
  expect.soft(
    m.rowTop,
    `${direction} 方向聚焦 ${m.rowLabel}（scrollTop=${String(Math.round(m.scrollTop))}）：行顶 ${m.rowTop.toFixed(1)} 不得小于顶栏底 ${m.headerBottom.toFixed(1)}`,
  ).toBeGreaterThanOrEqual(m.headerBottom - 1);
  expect.soft(
    m.rowBottom,
    `${direction} 方向聚焦 ${m.rowLabel}（scrollTop=${String(Math.round(m.scrollTop))}）：行底 ${m.rowBottom.toFixed(1)} 不得大于底栏顶 ${m.bottomTop.toFixed(1)}`,
  ).toBeLessThanOrEqual(m.bottomTop + 1);
}

async function walkDownToBottom(page: Page, counts: readonly number[], startScrollTop: number): Promise<number> {
  let maxSeenScrollTop = startScrollTop;
  for (let t = 0; t < counts.length; t += 1) {
    const rowCount = counts[t] ?? 0;
    if (t > 0) await focusTreeRow(page, t, 0);
    for (let r = 0; r < rowCount; r += 1) {
      if (r > 0) await page.keyboard.press("ArrowDown");
      const m = await readFocusMetrics(page);
      maxSeenScrollTop = Math.max(maxSeenScrollTop, m.scrollTop);
      assertRowVisibleBetweenStickyBars(m, "down");
    }
  }
  return maxSeenScrollTop;
}

async function walkUpToTop(page: Page, counts: readonly number[], startScrollTop: number): Promise<number> {
  let minReturnScrollTop = startScrollTop;
  for (let t = counts.length - 1; t >= 0; t -= 1) {
    const rowCount = counts[t] ?? 0;
    if (rowCount === 0) continue;
    if (t < counts.length - 1) await focusTreeRow(page, t, rowCount - 1);
    for (let r = rowCount - 1; r >= 0; r -= 1) {
      if (r < rowCount - 1) await page.keyboard.press("ArrowUp");
      const m = await readFocusMetrics(page);
      minReturnScrollTop = Math.min(minReturnScrollTop, m.scrollTop);
      assertRowVisibleBetweenStickyBars(m, "up");
    }
  }
  return minReturnScrollTop;
}

it("1260×740 左栏键盘焦点：scroll-padding 覆盖 sticky 顶/底栏高度，ArrowDown 走到列表底部及 ArrowUp 回到列表顶部时聚焦行均不被遮挡", async () => {
  await withWideBoard({ devices: [DESKTOP_1260] }, async ({ page }) => {
    const counts = await readTreeCounts(page);
    expect(counts.length, "左栏应有多个展开的项目树").toBeGreaterThanOrEqual(2);

    await focusTreeRow(page, 0, 0);
    const start = await readFocusMetrics(page);
    expect(start.maxScrollTop, `左栏应明显纵向溢出（maxScrollTop=${String(start.maxScrollTop)}）`).toBeGreaterThan(200);
    expect(
      start.scrollPaddingTop,
      `scroll-padding-top (${String(start.scrollPaddingTop)}px) 须 >= sticky 顶栏实际高度 (${String(start.headerHeight)}px)`,
    ).toBeGreaterThanOrEqual(start.headerHeight - 0.5);
    expect(
      start.scrollPaddingBottom,
      `scroll-padding-bottom (${String(start.scrollPaddingBottom)}px) 须 >= sticky 底栏实际高度 (${String(start.bottomHeight)}px)`,
    ).toBeGreaterThanOrEqual(start.bottomHeight - 0.5);
    assertRowVisibleBetweenStickyBars(start, "down");

    const maxSeenScrollTop = await walkDownToBottom(page, counts, start.scrollTop);
    expect(maxSeenScrollTop, "向下走到底部时应确实触发了纵向滚动").toBeGreaterThan(200);

    const minReturnScrollTop = await walkUpToTop(page, counts, maxSeenScrollTop);
    expect(
      minReturnScrollTop,
      `向上回到顶部时应从 scrollTop=${String(Math.round(maxSeenScrollTop))} 显著回滚（当前 ${String(Math.round(minReturnScrollTop))}）`,
    ).toBeLessThan(maxSeenScrollTop - 200);
  });
});
