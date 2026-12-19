import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { waitOpenDetail } from "./board-pin-sidebar-test-fixture.ts";
import {
  PIN_LABEL_KEY,
  readViewportMetrics,
  setSafeAreaInsets,
  waitForBoardReady,
  withU10Board,
  type U10TerminalSpec,
} from "./board-u10-project-cards-test-fixture.ts";

// #648（界面重做 U11，按 #771 更新）验收测试：列表底部 5 入口行代替页签、电脑与手机主区打开工单/CI、
// 以及 #613 390×844 安全区视口与 1280×800 不回归。

const SIDEBAR_SCOPE = "aside.board-sidebar";
const STAGE_SCOPE = ".board-detail-stage";
const MOBILE_HOME_SCOPE = ".board-narrow-home";
const MOBILE_DRAWER_SCOPE = '[data-testid="mobile-drawer-content"]';
const SAFE_TOP_PX = 59;
const SAFE_BOTTOM_PX = 34;

const ISSUES_BTN_RE = /工单|Issues/iu;
const CI_BTN_RE = /\bCI\b/iu;
const EN_LOCALE_TOGGLE_RE = /^(?:中\/EN|EN\/ZH)$/u;

const PINNED_SPECS: readonly U10TerminalSpec[] = [
  {
    address: "t1",
    name: "pinned-lead",
    project: "u11-alpha",
    status: "working",
    activity: "验证底部入口行",
    labels: { [PIN_LABEL_KEY]: "1700000001000" },
  },
  {
    address: "t2",
    name: "peer-worker",
    project: "u11-beta",
    status: "idle",
  },
];

const UNPINNED_SPECS: readonly U10TerminalSpec[] = [
  {
    address: "t1",
    name: "unpinned-agent",
    project: "u11-alpha",
    status: "working",
    activity: "等待从满屏列表进入工单或 CI",
  },
];

async function readBottomEntryLabels(page: Page, scope: string): Promise<readonly string[]> {
  const nav = page.locator(`${scope} [data-testid="sidebar-bottom-entries"]`).filter({ visible: true }).first();
  await nav.waitFor({ state: "visible", timeout: 6_000 });
  const texts = await nav.locator("button").filter({ visible: true }).allInnerTexts();
  return texts.map((text) => text.replace(/\s+/gu, " ").trim());
}

async function countTabRoleElements(page: Page): Promise<{ readonly tablists: number; readonly tabs: number }> {
  return {
    tablists: await page.locator('[role="tablist"]').count(),
    tabs: await page.locator('[role="tab"]').count(),
  };
}

async function clickBottomEntry(page: Page, scope: string, namePattern: RegExp): Promise<void> {
  const nav = page.locator(`${scope} [data-testid="sidebar-bottom-entries"]`).filter({ visible: true }).first();
  await nav.waitFor({ state: "visible", timeout: 6_000 });
  const button = nav.getByRole("button", { name: namePattern }).first();
  await button.waitFor({ state: "visible", timeout: 5_000 });
  await button.click();
}

async function openMobileDrawer(page: Page): Promise<void> {
  const trigger = page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first();
  await trigger.waitFor({ state: "visible", timeout: 6_000 });
  await trigger.click();
  await page.locator(MOBILE_DRAWER_SCOPE).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
}

it("#648 验收 1（底部 5 入口词典文字、无 tablist/tab 页签）：桌面与手机底部入口均含设备、工单、CI、额度、中/EN 五键，切语言后同步切为英文词典，且页面无 role=tablist/tab", async () => {
  await withU10Board(PINNED_SPECS, async ({ openDesktop, openMobile }) => {
    const desktop = await openDesktop("zh-CN");
    await waitForBoardReady(desktop);

    expect(await countTabRoleElements(desktop), "桌面端不应再存在 role=tablist 或 role=tab").toEqual({
      tablists: 0,
      tabs: 0,
    });
    expect(await readBottomEntryLabels(desktop, SIDEBAR_SCOPE), "桌面中文底部入口应为 设备、工单、CI、额度、中/EN").toEqual([
      "设备",
      "工单",
      "CI",
      "额度",
      "中/EN",
    ]);
    await desktop.locator(`${SIDEBAR_SCOPE} [data-testid="sidebar-bottom-entries"] [data-testid="devices-open-button"]`).waitFor({ state: "visible", timeout: 5_000 });
    const desktopLocaleBtn = desktop.locator(`${SIDEBAR_SCOPE} [data-testid="sidebar-bottom-entries"] [data-testid="locale-toggle"]`);
    await desktopLocaleBtn.click();

    await expect
      .poll(() => readBottomEntryLabels(desktop, SIDEBAR_SCOPE), { message: "桌面切英文后底部 5 个入口应从英文词典取值", timeout: 5_000 })
      .toEqual(["Devices", "Issues", "CI", "Quota", expect.stringMatching(EN_LOCALE_TOGGLE_RE)]);
    expect(await countTabRoleElements(desktop), "切英文后桌面仍不应存在 tablist/tab").toEqual({ tablists: 0, tabs: 0 });

    const mobile = await openMobile("zh-CN");
    await waitOpenDetail(mobile, "agent", "pinned-lead");
    await openMobileDrawer(mobile);
    expect(await countTabRoleElements(mobile), "手机抽屉内不应存在 role=tablist 或 role=tab").toEqual({ tablists: 0, tabs: 0 });
    expect(await readBottomEntryLabels(mobile, MOBILE_DRAWER_SCOPE), "手机抽屉中文底部入口应为 设备、工单、CI、额度、中/EN").toEqual([
      "设备",
      "工单",
      "CI",
      "额度",
      "中/EN",
    ]);
    await mobile.locator(`${MOBILE_DRAWER_SCOPE} [data-testid="locale-toggle"]`).click();
    await expect
      .poll(() => readBottomEntryLabels(mobile, MOBILE_DRAWER_SCOPE), { message: "手机抽屉切英文后底部入口应切为英文词典", timeout: 5_000 })
      .toEqual(["Devices", "Issues", "CI", "Quota", expect.stringMatching(EN_LOCALE_TOGGLE_RE)]);
  });
});

it("#648 验收 2（电脑 1280×800 主区打开工单/CI）：左栏始终保留对话列表，点底部工单/CI 在右侧主区打开对应页，点左栏对话行切回对话页", async () => {
  await withU10Board(PINNED_SPECS, async ({ openDesktop }) => {
    const page = await openDesktop("zh-CN");
    await waitForBoardReady(page);
    await waitOpenDetail(page, "agent", "pinned-lead");

    await clickBottomEntry(page, SIDEBAR_SCOPE, ISSUES_BTN_RE);
    await page.locator(`${STAGE_SCOPE} [data-testid="sidebar-issues-page"]`).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
    expect(await page.locator(`${SIDEBAR_SCOPE} [data-testid="sidebar-project-list"]`).filter({ visible: true }).count(), "打开工单页时左栏必须保留对话列表").toBeGreaterThan(0);
    expect(await page.locator(`${SIDEBAR_SCOPE} [data-testid="sidebar-issues-page"]`).count(), "工单页不应塞进左栏").toBe(0);
    expect(await page.locator(`${STAGE_SCOPE} [data-testid="conversation-view"]`).filter({ visible: true }).count(), "主区切到工单页后不再显示对话页").toBe(0);

    await clickBottomEntry(page, SIDEBAR_SCOPE, CI_BTN_RE);
    await page.locator(`${STAGE_SCOPE} [data-testid="sidebar-ci-page"]`).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
    expect(await page.locator(`${SIDEBAR_SCOPE} [data-testid="sidebar-project-list"]`).filter({ visible: true }).count(), "打开 CI 页时左栏必须保留对话列表").toBeGreaterThan(0);
    expect(await page.locator(`${SIDEBAR_SCOPE} [data-testid="sidebar-ci-page"]`).count(), "CI 页不应塞进左栏").toBe(0);
    expect(await page.locator(`${STAGE_SCOPE} [data-testid="sidebar-issues-page"]`).filter({ visible: true }).count(), "切到 CI 页后工单页不再可见").toBe(0);

    await page.locator(`${SIDEBAR_SCOPE} [data-testid="agent-open-m1:t1"]`).filter({ visible: true }).first().click();
    await page.locator(`${STAGE_SCOPE} [data-testid="conversation-view"]`).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
    expect(await page.locator(`${STAGE_SCOPE} [data-testid="sidebar-ci-page"]`).filter({ visible: true }).count(), "点左栏对话行切回对话页后 CI 页关闭").toBe(0);
    expect(await page.locator(`${STAGE_SCOPE} [data-testid="sidebar-issues-page"]`).filter({ visible: true }).count(), "点左栏对话行切回对话页后工单页关闭").toBe(0);
  });
});

it("#648 验收 3（手机 390×844 抽屉打开工单/CI）：抽屉点工单或 CI 后抽屉关闭、主区显示对应页且带左上角三条杠，可再次拉出抽屉切换或切回对话", async () => {
  await withU10Board(PINNED_SPECS, async ({ openMobile }) => {
    const page = await openMobile("zh-CN");
    await waitOpenDetail(page, "agent", "pinned-lead");

    await openMobileDrawer(page);
    await clickBottomEntry(page, MOBILE_DRAWER_SCOPE, ISSUES_BTN_RE);
    await page.getByTestId("sidebar-issues-page").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
    await expect
      .poll(() => page.locator(MOBILE_DRAWER_SCOPE).filter({ visible: true }).count(), { message: "手机抽屉点工单后抽屉必须关闭", timeout: 5_000 })
      .toBe(0);
    expect(await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).count(), "手机工单页必须带左上角三条杠").toBeGreaterThan(0);

    await openMobileDrawer(page);
    await clickBottomEntry(page, MOBILE_DRAWER_SCOPE, CI_BTN_RE);
    await page.getByTestId("sidebar-ci-page").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
    await expect
      .poll(() => page.locator(MOBILE_DRAWER_SCOPE).filter({ visible: true }).count(), { message: "手机抽屉点 CI 后抽屉必须关闭", timeout: 5_000 })
      .toBe(0);
    expect(await page.getByTestId("sidebar-issues-page").filter({ visible: true }).count(), "切到 CI 页后工单页不再可见").toBe(0);
    expect(await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).count(), "手机 CI 页必须带左上角三条杠").toBeGreaterThan(0);

    await openMobileDrawer(page);
    await page.locator(`${MOBILE_DRAWER_SCOPE} [data-testid="agent-open-m1:t1"]`).filter({ visible: true }).first().click();
    await page.getByTestId("conversation-view").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
    expect(await page.getByTestId("sidebar-ci-page").filter({ visible: true }).count(), "从抽屉切回对话后 CI 页不再可见").toBe(0);
  });
});

it("#648 验收 4（手机 390×844 满屏无选中列表打开工单/CI）：满屏列表无页签，点底部工单/CI 进入主区对应页且带左上角三条杠", async () => {
  await withU10Board(UNPINNED_SPECS, async ({ openMobile }) => {
    const issuesFlow = await openMobile("zh-CN");
    await waitForBoardReady(issuesFlow);
    expect(await countTabRoleElements(issuesFlow), "手机满屏列表不应存在 tablist/tab").toEqual({ tablists: 0, tabs: 0 });
    await clickBottomEntry(issuesFlow, MOBILE_HOME_SCOPE, ISSUES_BTN_RE);
    await issuesFlow.getByTestId("sidebar-issues-page").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
    expect(await issuesFlow.getByTestId("mobile-drawer-trigger").filter({ visible: true }).count(), "从满屏列表进工单页后必须带三条杠").toBeGreaterThan(0);

    const ciFlow = await openMobile("zh-CN");
    await waitForBoardReady(ciFlow);
    await clickBottomEntry(ciFlow, MOBILE_HOME_SCOPE, CI_BTN_RE);
    await ciFlow.getByTestId("sidebar-ci-page").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
    expect(await ciFlow.getByTestId("mobile-drawer-trigger").filter({ visible: true }).count(), "从满屏列表进 CI 页后必须带三条杠").toBeGreaterThan(0);
  });
});

it("#648 验收 5（#613 手机视口安全区与桌面不回归）：390×844 注入 59px/34px 安全区，抽屉、手机工单页与 CI 页均无横向溢出，1280×800 不回归", async () => {
  await withU10Board(PINNED_SPECS, async ({ openMobile, openDesktop }) => {
    const mobile = await openMobile("zh-CN");
    await waitOpenDetail(mobile, "agent", "pinned-lead");
    await setSafeAreaInsets(mobile, SAFE_TOP_PX, SAFE_BOTTOM_PX);

    await openMobileDrawer(mobile);
    const drawerMetrics = await readViewportMetrics(mobile);
    expect(drawerMetrics.scrollWidth, "390×844 安全区下抽屉展开无横向溢出").toBeLessThanOrEqual(drawerMetrics.clientWidth + 1);

    await clickBottomEntry(mobile, MOBILE_DRAWER_SCOPE, ISSUES_BTN_RE);
    await mobile.getByTestId("sidebar-issues-page").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
    const mobileIssuesMetrics = await readViewportMetrics(mobile);
    expect(mobileIssuesMetrics.scrollWidth, "390×844 安全区下手机工单页无横向溢出").toBeLessThanOrEqual(mobileIssuesMetrics.clientWidth + 1);

    await openMobileDrawer(mobile);
    await clickBottomEntry(mobile, MOBILE_DRAWER_SCOPE, CI_BTN_RE);
    await mobile.getByTestId("sidebar-ci-page").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
    const mobileCiMetrics = await readViewportMetrics(mobile);
    expect(mobileCiMetrics.scrollWidth, "390×844 安全区下手机 CI 页无横向溢出").toBeLessThanOrEqual(mobileCiMetrics.clientWidth + 1);

    const desktop = await openDesktop("zh-CN");
    await waitForBoardReady(desktop);
    await clickBottomEntry(desktop, SIDEBAR_SCOPE, ISSUES_BTN_RE);
    await desktop.locator(`${STAGE_SCOPE} [data-testid="sidebar-issues-page"]`).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
    const desktopIssuesMetrics = await readViewportMetrics(desktop);
    expect(desktopIssuesMetrics.scrollWidth, "1280×800 工单页无横向溢出").toBeLessThanOrEqual(desktopIssuesMetrics.clientWidth + 1);
    expect(desktopIssuesMetrics.scrollHeight, "1280×800 工单页保持视口锁定").toBeLessThanOrEqual(desktopIssuesMetrics.innerHeight + 1);

    await clickBottomEntry(desktop, SIDEBAR_SCOPE, CI_BTN_RE);
    await desktop.locator(`${STAGE_SCOPE} [data-testid="sidebar-ci-page"]`).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
    const desktopCiMetrics = await readViewportMetrics(desktop);
    expect(desktopCiMetrics.scrollWidth, "1280×800 CI 页无横向溢出").toBeLessThanOrEqual(desktopCiMetrics.clientWidth + 1);
    expect(desktopCiMetrics.scrollHeight, "1280×800 CI 页保持视口锁定").toBeLessThanOrEqual(desktopCiMetrics.innerHeight + 1);
  });
});
