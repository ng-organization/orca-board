import { afterAll, beforeAll, expect, it } from "vitest";
import {
  IOS_PHONE_ENVIRONMENTS, IPHONE_SAFARI_TOOLBAR_COLLAPSED_ENV, IPHONE_SAFARI_TOOLBAR_EXPANDED_ENV, OPAQUE_STATUS_BAR_ENV,
  applyIosEnvironment, measureIosBar, readDocumentViewportLock, withUnpairedIosPage,
  type IosMeasuredBar, type IosViewportSpec,
} from "./board-bottom-bar-ios-test-fixture.ts";
import { drawerBar, pageBar, startBottomBarBoard, tapIn, type BottomBarBoard } from "./board-bottom-bar-test-fixture.ts";
import { TOUR, goOnTour, openFromList, openSubpageViaDrawer, type TourMark } from "./board-bottom-bar-tour-test-fixture.ts";

// #1842 主屏幕打开、手机浏览器与真 iPhone Safari 的真浏览器测试（第 1、2 组）：
// - 先跑工单「怎么算成功」第一段那句永远成立的话：五种能进看板的手机环境 × 每一个有底栏的页与拉出来的抽屉列表。
// - 再跑主屏幕打开、不透明状态栏（402×812，100vh=874）的单个例子：对话列表页单独一条，其余六个有底栏的子页各单独守一条。
// - 另守真 iPhone 的 Safari 两种工具条高度：显示添加到主屏幕的引导页，整个文档不比可见高度高且推不动。

const BAR_BUTTON_IDS = ["conversations-open-button", "overview-open-button", "issues-open-button", "more-open-button"] as const;
const MAX_NON_SAFE_PADDING_PX = 16;

const ENVIRONMENT_CASES: readonly { readonly name: string; readonly env: IosViewportSpec }[] = [
  { name: "主屏幕打开・不透明状态栏（402×812，100vh=874，安全区 0/34）", env: IOS_PHONE_ENVIRONMENTS[0] ?? OPAQUE_STATUS_BAR_ENV },
  { name: "主屏幕打开・不透明状态栏无底部横条（402×812，100vh=874，安全区 0/0）", env: IOS_PHONE_ENVIRONMENTS[1] ?? OPAQUE_STATUS_BAR_ENV },
  { name: "主屏幕打开・透明状态栏 #613（402×874，100vh=874，100dvh=812，安全区 62/34）", env: IOS_PHONE_ENVIRONMENTS[2] ?? OPAQUE_STATUS_BAR_ENV },
  { name: "手机浏览器・工具条展开（402×714，100vh=754，100dvh=714，安全区 0/0）", env: IOS_PHONE_ENVIRONMENTS[3] ?? OPAQUE_STATUS_BAR_ENV },
  { name: "手机浏览器・工具条收起（402×754，100vh=754，100dvh=754，安全区 0/0）", env: IOS_PHONE_ENVIRONMENTS[4] ?? OPAQUE_STATUS_BAR_ENV },
];

const IPHONE_SAFARI_GUIDE_CASES: readonly { readonly name: string; readonly env: IosViewportSpec }[] = [
  { name: "真 iPhone 的 Safari・工具条展开（402×714，100vh=754，100dvh=714，安全区 0/0）", env: IPHONE_SAFARI_TOOLBAR_EXPANDED_ENV },
  { name: "真 iPhone 的 Safari・工具条收起（402×754，100vh=754，100dvh=754，安全区 0/0）", env: IPHONE_SAFARI_TOOLBAR_COLLAPSED_ENV },
];

const SUBPAGE_CASES: readonly { readonly name: string; readonly mark: TourMark }[] = [
  { name: "工单页", mark: "sidebar-issues-page" },
  { name: "工单详情页", mark: "issue-detail-view" },
  { name: "CI 页", mark: "sidebar-ci-page" },
  { name: "额度页", mark: "quota-page" },
  { name: "设备页", mark: "devices-view" },
  { name: "出错记录页", mark: "recent-errors-page" },
];

let board: Awaited<ReturnType<typeof startBottomBarBoard>> | null = null;
beforeAll(async () => { board = await startBottomBarBoard(); });
afterAll(async () => { await board?.close(); });

function sharedBoard(): BottomBarBoard {
  if (board === null) throw new Error("the board did not start");
  return board;
}

function expectBarAlignedWithScreen(bar: IosMeasuredBar, env: IosViewportSpec, where: string): void {
  expect.soft(
    Math.abs(bar.barBottom - env.viewport.height),
    `${where}：底栏底边贴着可见屏幕底边（实际 ${bar.barBottom.toFixed(1)}，视口 ${String(env.viewport.height)}）`,
  ).toBeLessThanOrEqual(1);
  expect.soft(
    bar.buttonGap,
    `${where}：按钮让开底部安全区（离底 ${bar.buttonGap.toFixed(1)}，安全区 ${String(env.safeBottomPx)}）`,
  ).toBeGreaterThanOrEqual(env.safeBottomPx - 0.5);
  expect.soft(
    bar.buttonGap,
    `${where}：底部安全区没有让两次（离底 ${bar.buttonGap.toFixed(1)}，安全区 ${String(env.safeBottomPx)}）`,
  ).toBeLessThanOrEqual(env.safeBottomPx + MAX_NON_SAFE_PADDING_PX);
  expect.soft(bar.buttons.map((b) => b.id), `${where}：四个按钮齐全且顺序一致`).toEqual([...BAR_BUTTON_IDS]);
  for (const button of bar.buttons) {
    const labelName = `${where}「${button.text}」`;
    expect.soft([button.lines, button.clipped], `${labelName}：字一行且未截掉`).toEqual([1, false]);
    expect.soft(button.label.top, `${labelName}：字顶边在屏幕内`).toBeGreaterThanOrEqual(0);
    expect.soft(
      button.label.bottom,
      `${labelName}：字底边不超过可见屏幕底边（${button.label.bottom.toFixed(1)} ≤ ${String(env.viewport.height)}）`,
    ).toBeLessThanOrEqual(env.viewport.height);
    expect.soft(button.label.left, `${labelName}：字左边在屏幕内`).toBeGreaterThanOrEqual(0);
    expect.soft(button.label.right, `${labelName}：字右边在屏幕内`).toBeLessThanOrEqual(env.viewport.width);
  }
}

it.each(ENVIRONMENT_CASES)(
  "工单「怎么算成功」总性质（$name）：每一页与拉出来的列表底栏贴着可见屏幕底边、离底一样远、按钮的字全在屏内、安全区只让一次、列表页与抽屉底栏同位",
  async ({ name, env }) => {
    const page = await sharedBoard().openPhone();
    await applyIosEnvironment(page, env);

    const pageBars = new Map<TourMark, IosMeasuredBar>();
    for (const [mark, entry] of TOUR) {
      await goOnTour(page, mark, entry);
      const measured = await measureIosBar(page, "page");
      pageBars.set(mark, measured);
      expectBarAlignedWithScreen(measured, env, `${name}・${mark}`);
    }

    await tapIn(pageBar(page), "conversations-open-button");
    await openFromList(page, "agent");
    await page.getByTestId("mobile-drawer-trigger").tap();
    await drawerBar(page).waitFor({ state: "visible" });
    const pulledBar = await measureIosBar(page, "drawer");
    expectBarAlignedWithScreen(pulledBar, env, `${name}・drawer`);

    const allGaps = [...[...pageBars.values()].map((b) => b.buttonGap), pulledBar.buttonGap];
    expect.soft(
      Math.max(...allGaps) - Math.min(...allGaps),
      `${name}：每一页与抽屉按钮离屏幕底边的距离一致（±1）`,
    ).toBeLessThanOrEqual(1);

    const listBar = pageBars.get("project-list");
    expect(listBar, `${name}：已量到对话列表页底栏`).toBeDefined();
    expect.soft(
      Math.abs((listBar?.barTop ?? -999) - pulledBar.barTop),
      `${name}：对话列表页与拉出来的列表底栏上沿位置一样`,
    ).toBeLessThanOrEqual(1);
    expect.soft(
      Math.abs((listBar?.barBottom ?? -999) - pulledBar.barBottom),
      `${name}：对话列表页与拉出来的列表底栏下沿位置一样`,
    ).toBeLessThanOrEqual(1);
  },
);

it("工单「怎么算成功」第 1 条例子（主屏幕打开、不透明状态栏）：对话列表页底栏贴着可见底边，与拉出来的列表两条底栏位置一样", async () => {
  const page = await sharedBoard().openPhone();
  await applyIosEnvironment(page, OPAQUE_STATUS_BAR_ENV);

  const listBar = await measureIosBar(page, "page");
  expectBarAlignedWithScreen(listBar, OPAQUE_STATUS_BAR_ENV, "对话列表页");

  await openFromList(page, "agent");
  await page.getByTestId("mobile-drawer-trigger").tap();
  await drawerBar(page).waitFor({ state: "visible" });
  const pulledBar = await measureIosBar(page, "drawer");
  expectBarAlignedWithScreen(pulledBar, OPAQUE_STATUS_BAR_ENV, "拉出来的列表");

  expect.soft(
    Math.abs(listBar.barTop - pulledBar.barTop),
    `对话列表页与拉出来的列表底栏上沿一致（${listBar.barTop.toFixed(1)} vs ${pulledBar.barTop.toFixed(1)}）`,
  ).toBeLessThanOrEqual(1);
  expect.soft(
    Math.abs(listBar.barBottom - pulledBar.barBottom),
    `对话列表页与拉出来的列表底栏下沿一致（${listBar.barBottom.toFixed(1)} vs ${pulledBar.barBottom.toFixed(1)}）`,
  ).toBeLessThanOrEqual(1);
});

it.each(SUBPAGE_CASES)(
  "工单「怎么算成功」第 1 条例子（主屏幕打开、不透明状态栏）：$name 底栏贴着可见底边、按钮的字整个在屏幕里",
  async ({ name, mark }) => {
    expect.hasAssertions();
    const page = await sharedBoard().openPhone();
    await applyIosEnvironment(page, OPAQUE_STATUS_BAR_ENV);
    await openSubpageViaDrawer(page, mark);
    const bar = await measureIosBar(page, "page");
    expectBarAlignedWithScreen(bar, OPAQUE_STATUS_BAR_ENV, name);
  },
);

it.each(IPHONE_SAFARI_GUIDE_CASES)(
  "工单「怎么算成功」第 4 条（$name）：看到添加到主屏幕的引导页，整个文档不比可见高度高且推不动",
  async ({ name, env }) => {
    expect.hasAssertions();
    await withUnpairedIosPage(sharedBoard().baseUrl, env, async (page) => {
      const guide = page.getByTestId("auth-required");
      expect(await guide.locator("ol li").count(), `${name}：显示添加到主屏幕的三步引导`).toBe(3);
      expect(await guide.locator("form").count(), `${name}：不显示配对码输入表单`).toBe(0);
      const lock = await readDocumentViewportLock(page);
      expect.soft(
        lock.docScrollHeight,
        `${name}：documentElement.scrollHeight（${String(lock.docScrollHeight)}）不超过 innerHeight（${String(lock.innerHeight)}）+ 1`,
      ).toBeLessThanOrEqual(lock.innerHeight + 1);
      expect.soft(
        lock.bodyScrollHeight,
        `${name}：body.scrollHeight（${String(lock.bodyScrollHeight)}）不超过 innerHeight（${String(lock.innerHeight)}）+ 1`,
      ).toBeLessThanOrEqual(lock.innerHeight + 1);
      expect.soft(lock.scrollYAfterPush, `${name}：引导页锁在视口内推不动`).toBe(0);
    });
  },
);
