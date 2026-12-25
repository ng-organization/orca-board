import { afterAll, beforeAll, expect, it } from "vitest";
import { routeQuotaPayload } from "./board-quota-data-test-fixture.ts";
import {
  dispatchVisibility, measureBottomNav, measureSafeArea, probeRow, quotaPageLines, readAlarmBars, readPageOverflow,
  setSafeAreaInsets, watchAlarmBars, type NavMetrics,
} from "./board-quota-measure-test-fixture.ts";
import {
  QUOTA_MOBILE, drawerBottomNav, quotaHeading, quotaRefreshButton, quotaRoot, startQuotaBoard,
  visibleButton, type QuotaBoard, type QuotaPageHandle, type QuotaResponder,
} from "./board-quota-test-fixture.ts";
import { dispatchRealTouchSwipe } from "./board-swipe-open-drawer-test-fixture.ts";
import { openBoardPage, tapEntry } from "./testing/board-open-page-test-fixture.ts";

// #771 验收测试（#738 额度页 5/5），iPhone 390×844、开 hasTouch、一律用 .tap()：
// 验收 1（抽屉底行「对话、工单、更多」单行不溢出、点「额度」进页并高亮「更多」）、验收 3（刷新中禁用、冷却禁用、不混写）、
// 验收 4 第 3 条（安全区只让一次）、第 6 条（切后台再切回静默再读、不出黄条红条）、第 7 条（刷新按钮点击区 ≥ 34px）与整页无横向溢出。
// 刷新、冷却和切回看板几条在浏览器里拦下 GET /quota，按需回造好的数据（Claude Code 8 个号、agy 2 个号、Codex 未配置）。

const TITLE = "额度";
const NAV = /^(看板底部入口|Board navigation)$/u;
const DRAWER_OPEN = /^(打开对话列表|Open conversation list)$/u;
const SWIPE_OPEN = { fromX: 60, fromY: 500, toX: 260, toY: 502 } as const;
const REFRESH = /刷新|冷却|秒/u;
const ZH_ENTRIES = ["对话", "工单", "更多"];
const CLAUDE_SHORT_NAMES: Readonly<Record<number, string>> = { 1: "主力", 3: "备用" };
const FIRST_ROW = ["#1 · 主力", "24%", "13%"];
const SAFE_TOP_PX = 47;
const SAFE_BOTTOM_PX = 34;

let board: QuotaBoard | null = null;

beforeAll(async () => {
  board = await startQuotaBoard({
    personAlias: "王小明（工具别名）",
    claudeShortNames: { "主力": "1", "备用": "3" },
    agyShortNames: { "Gemini 主号（夜班）": "1" },
  });
});

afterAll(async () => {
  await board?.close();
});

function liveBoard(): QuotaBoard {
  if (board === null) throw new Error("quota board was not started");
  return board;
}

function payload(nowMs: number, nextManualRefreshAt: string | null): ReturnType<typeof routeQuotaPayload> {
  return routeQuotaPayload({ nowMs, nextManualRefreshAt, claudeShortNames: CLAUDE_SHORT_NAMES });
}

const plainResponder: QuotaResponder = () => Promise.resolve(payload(Date.now(), null));

async function tapIntoQuota(handle: QuotaPageHandle): Promise<void> {
  await openBoardPage(handle.page, "quota", { press: tapEntry, entryMs: null });
  await quotaHeading(handle.page, TITLE).waitFor({ state: "visible", timeout: 5_000 });
  await expect.poll(async () => (await probeRow(handle.page, TITLE, FIRST_ROW)).found, {
    message: "额度页列出拦下的数据（Claude Code「#1 · 主力」24% / 13%）", timeout: 5_000,
  }).toBe(true);
}

function expectSingleRow(nav: NavMetrics, where: string): void {
  expect.soft(nav.buttons.map((b) => b.text), `${where}底行依次为「对话 · 工单 · 更多」`).toEqual(ZH_ENTRIES);
  expect.soft(nav.scrollWidth, `${where}底行没有横向溢出（clientWidth ${String(nav.clientWidth)}）`).toBeLessThanOrEqual(nav.clientWidth);
  const tops = nav.buttons.map((b) => b.top);
  expect.soft(Math.max(...tops) - Math.min(...tops), `${where} 3 个入口排成一行`).toBeLessThanOrEqual(1);
  for (const b of nav.buttons) {
    expect.soft(b.textLines, `${where}「${b.text}」文字不折成多行`).toBe(1);
    expect.soft(b.scrollWidth, `${where}「${b.text}」文字没被截`).toBeLessThanOrEqual(b.clientWidth);
    expect.soft(b.left, `${where}「${b.text}」左边在底行里`).toBeGreaterThanOrEqual(nav.left - 0.5);
    expect.soft(b.right, `${where}「${b.text}」右边在底行里`).toBeLessThanOrEqual(nav.right + 0.5);
  }
}

function expectQuotaSelected(nav: NavMetrics, where: string): void {
  const more = nav.buttons.find((b) => b.text === "更多");
  const issues = nav.buttons.find((b) => b.text === "工单");
  const marked = more?.pressed === "true" || more?.current === "page" || more?.current === "true";
  expect.soft(marked, `${where}看额度页时「更多」标成选中（aria-pressed / aria-current）`).toBe(true);
  expect.soft(more?.look, `${where}「更多」高亮，和没选中的「工单」看起来不同`).not.toBe(issues?.look);
}

it("#771 验收 1（iPhone 390×844 触屏 .tap()）：右滑拉出抽屉后底行「对话 · 工单 · 更多」单行无溢出，点「额度」进入额度页且「更多」选中高亮", async () => {
  const handle = await liveBoard().openPage({ viewport: QUOTA_MOBILE, touch: true });
  const { page } = handle;
  try {
    await openBoardPage(page, "ci", { press: tapEntry, entryMs: null });
    expect.soft(await visibleButton(page, DRAWER_OPEN).count(), "CI 页没有三条杠").toBe(0);
    await dispatchRealTouchSwipe(page, SWIPE_OPEN);
    const drawerNav = drawerBottomNav(page, NAV);
    await drawerNav.waitFor({ state: "visible", timeout: 5_000 });
    await expect.poll(async () => (await measureBottomNav(page, NAV)).buttons.length, { message: "抽屉底行有 3 个入口", timeout: 3_000 }).toBe(3);
    expectSingleRow(await measureBottomNav(page, NAV), "手机抽屉");

    await openBoardPage(page, "quota", { press: tapEntry, entryMs: null });
    await quotaHeading(page, TITLE).waitFor({ state: "visible", timeout: 5_000 });
    await expect.poll(() => drawerNav.isVisible(), { message: "点了入口抽屉收起", timeout: 5_000 }).toBe(false);
    expect.soft(await visibleButton(page, DRAWER_OPEN).count(), "额度页没有三条杠").toBe(0);
    await dispatchRealTouchSwipe(page, SWIPE_OPEN);
    await drawerNav.waitFor({ state: "visible", timeout: 5_000 });
    expectQuotaSelected(await measureBottomNav(page, NAV), "手机抽屉");
    const overflow = await readPageOverflow(page);
    expect(overflow.scrollWidth, "390×844 整页没有横向溢出").toBeLessThanOrEqual(overflow.innerWidth);
  } finally {
    await handle.close();
  }
});

it("#771 验收 3 + 验收 4 第 7 条（iPhone 触屏 .tap()）：点「刷新」发 refresh=true，刷新中禁用并写「刷新中」，冷却期禁用且不与「刷新中」混写，点击区 ≥ 34px", async () => {
  const held = Promise.withResolvers<null>();
  const respond: QuotaResponder = async (refresh) => {
    if (!refresh) return payload(Date.now(), null);
    await held.promise;
    return payload(Date.now(), new Date(Date.now() + 60_000).toISOString());
  };
  const handle = await liveBoard().openPage({ viewport: QUOTA_MOBILE, touch: true, respond });
  const { page } = handle;
  try {
    await tapIntoQuota(handle);
    const refresh = quotaRefreshButton(quotaRoot(page, TITLE), REFRESH);
    expect.soft((await refresh.boundingBox())?.height ?? 0, "刷新按钮点击区高度 ≥ 34px").toBeGreaterThanOrEqual(34);
    await refresh.tap();
    await expect.poll(() => handle.quotaRequests().filter(Boolean).length, { message: "点「刷新」发出 refresh=true", timeout: 5_000 }).toBe(1);
    await expect.poll(() => refresh.isDisabled(), { message: "刷新中按钮禁用", timeout: 3_000 }).toBe(true);
    await expect.poll(() => refresh.innerText(), { message: "刷新中按钮写「刷新中」", timeout: 3_000 }).toMatch(/刷新中/u);

    held.resolve(null);
    await expect.poll(() => refresh.innerText(), { message: "刷新完成后按钮不再写「刷新中」", timeout: 5_000 }).not.toMatch(/刷新中/u);
    expect.soft(await refresh.isDisabled(), "nextManualRefreshAt 未到（冷却期）刷新按钮禁用").toBe(true);
    const mixed = (await quotaPageLines(page, TITLE)).filter((line) => line.includes("刷新中") && line.includes("冷却"));
    expect.soft(mixed, "不把「刷新中」和「冷却」写成一句").toEqual([]);
    await refresh.tap({ force: true });
    const cooldownWaitStart = await page.evaluate(() => performance.now());
    await page.waitForFunction((start) => performance.now() - start >= 500, cooldownWaitStart);
    expect(handle.quotaRequests().filter(Boolean).length, "冷却期内点了也不再发 refresh=true").toBe(1);
  } finally {
    held.resolve(null);
    await handle.close();
  }
});

it("#771 验收 4 第 3 条（iPhone 安全区）：注入顶部 47px、底部 34px 后只由壳层让出一次，额度页内容不再叠一层，整页无横向溢出", async () => {
  const handle = await liveBoard().openPage({ viewport: QUOTA_MOBILE, touch: true, respond: plainResponder });
  const { page } = handle;
  try {
    await tapIntoQuota(handle);
    await setSafeAreaInsets(page, 0, 0);
    const before = await measureSafeArea(page, TITLE);
    await setSafeAreaInsets(page, SAFE_TOP_PX, SAFE_BOTTOM_PX);
    const after = await measureSafeArea(page, TITLE);
    expect.soft(before.canScroll, "前提：10 个号时额度页内容超出一屏、能滚动").toBe(true);

    const headShift = after.headingTop - before.headingTop;
    expect.soft(headShift, `顶部安全区让一次：页头下移 ${headShift.toFixed(1)}px ≥ ${String(SAFE_TOP_PX)}px`).toBeGreaterThanOrEqual(SAFE_TOP_PX - 1.5);
    expect.soft(headShift, `顶部安全区不叠两层：页头下移 ${headShift.toFixed(1)}px ≤ ${String(SAFE_TOP_PX)}px`).toBeLessThanOrEqual(SAFE_TOP_PX + 1.5);
    const contentExtra = (after.contentTop ?? Number.NaN) - (before.contentTop ?? Number.NaN) - headShift;
    expect.soft(Math.abs(contentExtra), `额度页内容区不再加顶部安全区（多移 ${contentExtra.toFixed(1)}px）`).toBeLessThanOrEqual(1.5);
    const bottomShift = (after.lastGap ?? Number.NaN) - (before.lastGap ?? Number.NaN);
    expect.soft(bottomShift, `底部安全区让一次：滚到底内容下多留 ${bottomShift.toFixed(1)}px ≥ ${String(SAFE_BOTTOM_PX)}px`).toBeGreaterThanOrEqual(SAFE_BOTTOM_PX - 1.5);
    expect.soft(bottomShift, `底部安全区不叠两层：多留 ${bottomShift.toFixed(1)}px ≤ ${String(SAFE_BOTTOM_PX)}px`).toBeLessThanOrEqual(SAFE_BOTTOM_PX + 1.5);
    const overflow = await readPageOverflow(page);
    expect(overflow.scrollWidth, "注入安全区后 390×844 整页没有横向溢出").toBeLessThanOrEqual(overflow.innerWidth);
  } finally {
    await handle.close();
  }
});

it("#771 验收 4 第 6 条（iPhone 切后台 10 分钟再切回）：缓存过期时静默再读一次额度，不出现断网黄条或报错红条，数据照常显示", async () => {
  let offsetMs = 0;
  const respond: QuotaResponder = () => Promise.resolve(payload(Date.now() + offsetMs, null));
  const handle = await liveBoard().openPage({ viewport: QUOTA_MOBILE, touch: true, respond, installClock: true });
  const { page } = handle;
  try {
    await tapIntoQuota(handle);
    await watchAlarmBars(page);
    const before = handle.quotaRequests().length;
    await dispatchVisibility(page, "hidden");
    offsetMs = 10 * 60_000;
    await page.clock.setSystemTime(Date.now() + offsetMs);
    await dispatchVisibility(page, "visible");
    await expect.poll(() => handle.quotaRequests().length, { message: "切回看板、缓存已过期时再读一次额度", timeout: 5_000 }).toBeGreaterThan(before);
    const quietWaitStart = await page.evaluate(() => performance.now());
    await page.waitForFunction((start) => performance.now() - start >= 2_500, quietWaitStart);
    expect.soft(await readAlarmBars(page), "切回看板后不出现断网黄条、报错红条或别的 role=alert 横幅").toEqual([]);
    expect((await probeRow(page, TITLE, FIRST_ROW)).found, "切回看板后数据照常显示").toBe(true);
  } finally {
    await handle.close();
  }
});
