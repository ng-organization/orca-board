import type { Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "../board-browser-test-fixture.ts";
import { setMockVisualViewportHeight } from "../board-u15-test-fixture.ts";
import {
  IPAD_OPAQUE_STANDALONE_ENV, OPAQUE_STATUS_BAR_ENV, applyIosEnvironment, assertIosSimulationActive, measureIosBar,
  readDocumentViewportLock, resizeInBackgroundWithoutResizeEvent, simulateForegroundCycle, withUnpairedIosPage,
  type DocViewportLock, type IosMeasuredBar, type IosViewportSpec,
} from "./board-bottom-bar-ios-test-fixture.ts";
import {
  drawerBar, measureBar, pageBar, settleMotion, startBottomBarBoard, tapIn, tapInMore, type BottomBarBoard,
} from "./board-bottom-bar-test-fixture.ts";
import { goOnTour, openFirstIssue, openFromList, openSubpageViaDrawer, showIssueRows } from "./board-bottom-bar-tour-test-fixture.ts";

// #1842 同一类高度问题与前后台、键盘场景的真浏览器测试（第 3、4、5 组）：
// - 同一类都挡住：未配对时的配对页、对话列表、对话页、各子页整个文档不比可见高度高且推不动；对话页输入框全在屏内；平板主屏幕左栏底边在屏内。
// - 前后台与锁屏：刚启动、visibilitychange、pageshow 后底栏仍贴底；停在后台时可见高度变了且没发 resize，回到前台后外壳跟上。
// - 主屏幕键盘：键盘弹起（可见高 443）底栏收起、收了再出来仍贴底；对话页键盘弹起时输入框贴着键盘上沿。

const KEYBOARD_VISIBLE_HEIGHT_PX = 443;
const MAX_NON_SAFE_PADDING_PX = 16;
const MAX_KEYBOARD_COMPOSER_PAD_PX = 20;

const PRE_BACKGROUND_STANDALONE_ENV: IosViewportSpec = {
  id: "opaque-pre-background",
  identity: "iphone-standalone",
  viewport: { width: 402, height: 740 },
  vhPx: 802,
  dvhPx: 740,
  safeTopPx: 0,
  safeBottomPx: 34,
  standalone: true,
};

const BoxSchema = z.object({
  left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number(),
});
const ComposerGeometrySchema = z.object({
  composer: BoxSchema, textarea: BoxSchema, controlsBottom: z.number(),
});

let board: Awaited<ReturnType<typeof startBottomBarBoard>> | null = null;
beforeAll(async () => { board = await startBottomBarBoard(); });
afterAll(async () => { await board?.close(); });

function sharedBoard(): BottomBarBoard {
  if (board === null) throw new Error("the board did not start");
  return board;
}

function expectDocumentLockedToViewport(lock: DocViewportLock, where: string): void {
  expect.soft(
    lock.docScrollHeight,
    `${where}：documentElement.scrollHeight（${String(lock.docScrollHeight)}）不超过 innerHeight（${String(lock.innerHeight)}）+ 1`,
  ).toBeLessThanOrEqual(lock.innerHeight + 1);
  expect.soft(
    lock.bodyScrollHeight,
    `${where}：body.scrollHeight（${String(lock.bodyScrollHeight)}）不超过 innerHeight（${String(lock.innerHeight)}）+ 1`,
  ).toBeLessThanOrEqual(lock.innerHeight + 1);
  expect.soft(lock.scrollYAfterPush, `${where}：整页锁在视口内推不动`).toBe(0);
}

function expectBarAtBottom(bar: IosMeasuredBar, env: IosViewportSpec, where: string): void {
  expect.soft(
    Math.abs(bar.barBottom - env.viewport.height),
    `${where}：底栏底边贴着可见底边（${bar.barBottom.toFixed(1)} vs ${String(env.viewport.height)}）`,
  ).toBeLessThanOrEqual(1);
  expect.soft(bar.buttonGap, `${where}：按钮让开底部安全区`).toBeGreaterThanOrEqual(env.safeBottomPx - 0.5);
  expect.soft(bar.buttonGap, `${where}：安全区没有让两次`).toBeLessThanOrEqual(env.safeBottomPx + MAX_NON_SAFE_PADDING_PX);
  for (const button of bar.buttons) {
    expect.soft(button.label.bottom, `${where}「${button.text}」字底边在屏幕内`).toBeLessThanOrEqual(env.viewport.height);
    expect.soft([button.lines, button.clipped], `${where}「${button.text}」字一行未截掉`).toEqual([1, false]);
  }
}

async function readComposerGeometry(page: Page): Promise<z.infer<typeof ComposerGeometrySchema>> {
  await page.getByTestId("message-composer").waitFor({ state: "visible" });
  await settleMotion(page);
  return ComposerGeometrySchema.parse(await page.evaluate(`(() => {
    const boxOf = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
    const composer = document.querySelector('[data-testid="message-composer"]');
    const textarea = document.querySelector('[data-testid="composer-textarea"]');
    const controls = [...composer.querySelectorAll("textarea, button")].filter((el) => el.checkVisibility());
    const controlsBottom = Math.max(...controls.map((el) => el.getBoundingClientRect().bottom));
    return {
      composer: boxOf(composer.getBoundingClientRect()),
      textarea: boxOf(textarea.getBoundingClientRect()),
      controlsBottom,
    };
  })()`));
}

async function checkIpadSidebarWithinScreen(page: Page, where: string): Promise<void> {
  const sidebarBox = BoxSchema.parse(await page.evaluate(`(() => {
    const r = document.querySelector("aside.board-sidebar").getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  })()`));
  expect.soft(sidebarBox.top, `${where}：左栏顶边在屏幕内`).toBeGreaterThanOrEqual(0);
  expect.soft(
    sidebarBox.bottom,
    `${where}：左栏底边不超过可见高度（${sidebarBox.bottom.toFixed(1)} ≤ ${String(IPAD_OPAQUE_STANDALONE_ENV.viewport.height)}）`,
  ).toBeLessThanOrEqual(IPAD_OPAQUE_STANDALONE_ENV.viewport.height + 1);
  const bar = await measureBar(page, "page");
  const buttonGap = IPAD_OPAQUE_STANDALONE_ENV.viewport.height - Math.max(...bar.buttons.map((button) => button.box.bottom));
  expect.soft(buttonGap, `${where}：左栏底栏的按钮让开底部横条`).toBeGreaterThanOrEqual(IPAD_OPAQUE_STANDALONE_ENV.safeBottomPx - 0.5);
  expect.soft(
    bar.box.bottom,
    `${where}：左栏底栏不超过可见高度（${bar.box.bottom.toFixed(1)} ≤ ${String(IPAD_OPAQUE_STANDALONE_ENV.viewport.height)}）`,
  ).toBeLessThanOrEqual(IPAD_OPAQUE_STANDALONE_ENV.viewport.height + 1);
  for (const button of bar.buttons) {
    expect.soft(button.label.bottom, `${where}「${button.text}」字在屏幕内`).toBeLessThanOrEqual(IPAD_OPAQUE_STANDALONE_ENV.viewport.height);
    expect.soft([button.lines, button.clipped], `${where}「${button.text}」字一行未截掉`).toEqual([1, false]);
  }
  expectDocumentLockedToViewport(await readDocumentViewportLock(page), where);
}

it("工单「要做」第 2 条（同一类都挡住）：主屏幕打开还未配对时，配对页整个文档不比可见高度高且推不动", async () => {
  expect.hasAssertions();
  await withUnpairedIosPage(sharedBoard().baseUrl, OPAQUE_STATUS_BAR_ENV, async (page) => {
    expectDocumentLockedToViewport(await readDocumentViewportLock(page), "未配对时的配对页");
  });
});

it("工单「要做」第 2 条（同一类都挡住）：主屏幕打开时，对话列表、对话页与各子页整个文档都不比可见高度高且推不动", async () => {
  expect.hasAssertions();
  const page = await sharedBoard().openPhone();
  await applyIosEnvironment(page, OPAQUE_STATUS_BAR_ENV);

  expectDocumentLockedToViewport(await readDocumentViewportLock(page), "project-list");

  await openFromList(page, "agent");
  expectDocumentLockedToViewport(await readDocumentViewportLock(page), "conversation-view");

  await page.getByTestId("mobile-drawer-trigger").tap();
  await drawerBar(page).waitFor({ state: "visible" });
  await tapIn(drawerBar(page), "issues-open-button");
  await showIssueRows(page);
  expectDocumentLockedToViewport(await readDocumentViewportLock(page), "sidebar-issues-page");

  await openFirstIssue(page);
  expectDocumentLockedToViewport(await readDocumentViewportLock(page), "issue-detail-view");

  for (const [entry, mark] of [
    ["ci-open-button", "sidebar-ci-page"],
    ["quota-open-button", "quota-page"],
    ["devices-open-button", "devices-view"],
  ] as const) {
    await tapInMore(pageBar(page), entry);
    await page.getByTestId(mark).filter({ visible: true }).first().waitFor({ state: "visible" });
    expectDocumentLockedToViewport(await readDocumentViewportLock(page), mark);
  }

  await goOnTour(page, "recent-errors-page", null);
  expectDocumentLockedToViewport(await readDocumentViewportLock(page), "recent-errors-page");
});

it("工单「要做」第 2 条（同一类都挡住）：主屏幕打开时，对话页的输入框整个在可见屏幕内并让开底部安全区", async () => {
  const page = await sharedBoard().openPhone();
  await applyIosEnvironment(page, OPAQUE_STATUS_BAR_ENV);
  await openFromList(page, "agent");

  const { composer, textarea, controlsBottom } = await readComposerGeometry(page);
  expect.soft(composer.top, "输入框区域顶边在屏幕内").toBeGreaterThanOrEqual(0);
  expect.soft(composer.bottom, "输入框区域底边不超过可见高度").toBeLessThanOrEqual(OPAQUE_STATUS_BAR_ENV.viewport.height + 1);
  expect.soft(composer.left, "输入框区域左边在屏幕内").toBeGreaterThanOrEqual(0);
  expect.soft(composer.right, "输入框区域右边在屏幕内").toBeLessThanOrEqual(OPAQUE_STATUS_BAR_ENV.viewport.width + 1);
  expect.soft(textarea.top, "文本框顶边在屏幕内").toBeGreaterThanOrEqual(0);
  expect.soft(
    OPAQUE_STATUS_BAR_ENV.viewport.height - controlsBottom,
    "输入框内控件让开 34px 底部安全区",
  ).toBeGreaterThanOrEqual(OPAQUE_STATUS_BAR_ENV.safeBottomPx - 0.5);
});

it("工单「要做」第 2 条（同一类都挡住）：平板宽度 1180×758（100vh 多 62）主屏幕打开时，左栏底边与左栏底栏都在屏内", async () => {
  expect.hasAssertions();
  const page = await sharedBoard().openPhone();
  await applyIosEnvironment(page, IPAD_OPAQUE_STANDALONE_ENV);

  await checkIpadSidebarWithinScreen(page, "平板主屏幕・未选对话");

  const sidebarList = page.getByTestId("sidebar-project-list").filter({ visible: true });
  await expandCollapsedProjects(sidebarList);
  await sidebarList.getByText("ai-1", { exact: true }).tap();
  await page.getByTestId("conversation-view").waitFor({ state: "visible" });
  await settleMotion(page);
  await checkIpadSidebarWithinScreen(page, "平板主屏幕・打开对话后");
});

it("工单「怎么算成功」第 2 条（刚启动、切后台再回来、锁屏再开）：主屏幕打开历经 visibilitychange 与 pageshow 后底栏仍贴着可见底边", async () => {
  expect.hasAssertions();
  const page = await sharedBoard().openPhone();
  await applyIosEnvironment(page, OPAQUE_STATUS_BAR_ENV);

  expectBarAtBottom(await measureIosBar(page, "page"), OPAQUE_STATUS_BAR_ENV, "对话列表・刚启动");
  await simulateForegroundCycle(page, "visibilitychange");
  expectBarAtBottom(await measureIosBar(page, "page"), OPAQUE_STATUS_BAR_ENV, "对话列表・从后台切回");
  await simulateForegroundCycle(page, "pageshow");
  expectBarAtBottom(await measureIosBar(page, "page"), OPAQUE_STATUS_BAR_ENV, "对话列表・锁屏再开");

  await openSubpageViaDrawer(page, "sidebar-issues-page");
  await simulateForegroundCycle(page, "visibilitychange");
  expectBarAtBottom(await measureIosBar(page, "page"), OPAQUE_STATUS_BAR_ENV, "工单页・从后台切回");
  await simulateForegroundCycle(page, "pageshow");
  expectBarAtBottom(await measureIosBar(page, "page"), OPAQUE_STATUS_BAR_ENV, "工单页・锁屏再开");
});

it.each([
  { name: "对话列表页", mark: "project-list" as const },
  { name: "工单页", mark: "sidebar-issues-page" as const },
])(
  "工单「怎么算成功」第 6 条埋错（从后台回来不重量）：$name 停在后台时可见高度变了且没发 resize，回到前台后外壳与底栏跟上新高度",
  async ({ name, mark }) => {
    expect.hasAssertions();
    const page = await sharedBoard().openPhone();
    await applyIosEnvironment(page, PRE_BACKGROUND_STANDALONE_ENV);
    await openSubpageViaDrawer(page, mark);
    await pageBar(page).waitFor({ state: "visible" });

    await resizeInBackgroundWithoutResizeEvent(page, OPAQUE_STATUS_BAR_ENV.viewport);
    await assertIosSimulationActive(page, OPAQUE_STATUS_BAR_ENV);

    expectBarAtBottom(await measureIosBar(page, "page"), OPAQUE_STATUS_BAR_ENV, `${name}・后台高度变化后回到前台`);
    expectDocumentLockedToViewport(await readDocumentViewportLock(page), `${name}・后台高度变化后回到前台`);
  },
);

it("工单「怎么算成功」第 5 条（#1345 主屏幕键盘）：主屏幕打开时键盘弹起（可见高 443）底栏收起，收了再出来仍贴着可见底边", async () => {
  const page = await sharedBoard().openPhone();
  await applyIosEnvironment(page, OPAQUE_STATUS_BAR_ENV);

  await setMockVisualViewportHeight(page, KEYBOARD_VISIBLE_HEIGHT_PX);
  await expect.poll(() => pageBar(page).count(), { message: "键盘弹起：底栏收起" }).toBe(0);

  await setMockVisualViewportHeight(page, OPAQUE_STATUS_BAR_ENV.viewport.height);
  await expect.poll(() => pageBar(page).count(), { message: "键盘收起：底栏回来" }).toBe(1);
  expectBarAtBottom(await measureIosBar(page, "page"), OPAQUE_STATUS_BAR_ENV, "对话列表・键盘收起后底栏回来");
});

it("工单「怎么算成功」第 5 条（#672 对话页键盘）：主屏幕打开时对话页键盘弹起（可见高 443），输入框贴着键盘上沿且不多垫安全区", async () => {
  const page = await sharedBoard().openPhone();
  await applyIosEnvironment(page, OPAQUE_STATUS_BAR_ENV);
  await openFromList(page, "agent");

  await setMockVisualViewportHeight(page, KEYBOARD_VISIBLE_HEIGHT_PX);
  const openGeom = await readComposerGeometry(page);
  expect.soft(openGeom.composer.top, "键盘弹起：输入框顶边在屏幕内").toBeGreaterThanOrEqual(0);
  expect.soft(
    Math.abs(openGeom.composer.bottom - KEYBOARD_VISIBLE_HEIGHT_PX),
    `键盘弹起：输入框底边贴着键盘上沿（${openGeom.composer.bottom.toFixed(1)} vs ${String(KEYBOARD_VISIBLE_HEIGHT_PX)}）`,
  ).toBeLessThanOrEqual(1.5);
  expect.soft(openGeom.textarea.bottom, "键盘弹起：文本框在键盘上沿之上").toBeLessThanOrEqual(KEYBOARD_VISIBLE_HEIGHT_PX);
  expect.soft(
    KEYBOARD_VISIBLE_HEIGHT_PX - openGeom.controlsBottom,
    "键盘弹起：输入框控件贴近键盘上沿、不再多垫 34px 底部安全区",
  ).toBeLessThanOrEqual(MAX_KEYBOARD_COMPOSER_PAD_PX);

  await setMockVisualViewportHeight(page, OPAQUE_STATUS_BAR_ENV.viewport.height);
  const closedGeom = await readComposerGeometry(page);
  expect.soft(
    Math.abs(closedGeom.composer.bottom - OPAQUE_STATUS_BAR_ENV.viewport.height),
    "键盘收起：输入框回到可见屏幕底边",
  ).toBeLessThanOrEqual(1.5);
  expect.soft(
    OPAQUE_STATUS_BAR_ENV.viewport.height - closedGeom.controlsBottom,
    "键盘收起：重新让开 34px 底部安全区",
  ).toBeGreaterThanOrEqual(OPAQUE_STATUS_BAR_ENV.safeBottomPx - 0.5);
});
