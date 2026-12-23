import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import { readLeftColumnBox } from "./board-shell-test-fixture.ts";
import { U15_SAFE_BOTTOM_PX, U15_SAFE_TOP_PX, assertViewportMetaUnlocked } from "./board-u15-test-fixture.ts";
import {
  U16_DESKTOP,
  U16_IDLE_AGENT_ID,
  U16_MOBILE,
  boxesOverlap,
  injectSafeAreaInsets,
  isAmberTone,
  isCoralRed,
  openPinMenuItem,
  openU16Conversation,
  readConversationLayout,
  readStageRoleBanners,
  routePinError,
  withU16Board,
  type U16Locale,
  type U16StageBanner,
} from "./board-u16-test-fixture.ts";

// #653 U16 验收测试（验收项 2：出错/限流细横幅、珊瑚红、点「知道了」消失、426 版本不符 + 验收项 3：#613 安全区与桌面不回归）。

const PIN_PATTERN: Readonly<Record<U16Locale, RegExp>> = { "zh-CN": /^置顶$/u, en: /^Pin$/iu };
const DISMISS_LABEL: Readonly<Record<U16Locale, string>> = { "zh-CN": "知道了", en: "Dismiss" };
const HAN_RE = /[\u4e00-\u9fff]/u;

async function triggerPinAction(page: Page, locale: U16Locale): Promise<void> {
  const item = await openPinMenuItem(page, PIN_PATTERN[locale]);
  await item.click();
}

async function waitFirstAlertBanner(page: Page, tag: string): Promise<U16StageBanner> {
  await expect.poll(async () => (await readStageRoleBanners(page, "alert")).length, {
    message: `${tag}: 出现 role="alert" 横幅`, timeout: 5_000,
  }).toBeGreaterThan(0);
  const banner = (await readStageRoleBanners(page, "alert"))[0];
  if (banner === undefined) throw new Error(`missing alert banner for ${tag}`);
  return banner;
}

async function assertErrorBannerAndDismiss(page: Page, locale: U16Locale, tag: string): Promise<void> {
  const banner = await waitFirstAlertBanner(page, tag);
  const layout = await readConversationLayout(page);

  expect.soft(banner.box.top, `${tag}: 出错横幅位于页头下方`).toBeGreaterThanOrEqual(layout.headerBox.bottom - 1);
  expect.soft(banner.box.bottom, `${tag}: 出错横幅位于消息滚动区上方`).toBeLessThanOrEqual(layout.scrollBox.top + 2);
  expect.soft(banner.box.height, `${tag}: 出错横幅应为细条而非整屏遮挡`).toBeLessThan(120);

  const hasCoral = isCoralRed(banner.fg) || isCoralRed(banner.textFg) || isCoralRed(banner.bg);
  expect.soft(hasCoral, `${tag}: 出错横幅视觉为偏红珊瑚色系（fg=${JSON.stringify(banner.textFg)} bg=${JSON.stringify(banner.bg)}）`).toBe(true);
  expect.soft(isAmberTone(banner.textFg) || isAmberTone(banner.bg), `${tag}: 出错横幅不是琥珀色系`).toBe(false);
  if (locale === "en") expect.soft(banner.text, `${tag}: 英文出错横幅不含汉字`).not.toMatch(HAN_RE);

  expect.soft(layout.ownerVisible && layout.aiVisible, `${tag}: 已有对话消息仍可见`).toBe(true);
  if (layout.ownerBox !== null) expect.soft(boxesOverlap(banner.box, layout.ownerBox), `${tag}: 出错横幅不遮挡主人消息`).toBe(false);
  if (layout.aiBox !== null) expect.soft(boxesOverlap(banner.box, layout.aiBox), `${tag}: 出错横幅不遮挡 AI 回复`).toBe(false);

  const dismissLabel = DISMISS_LABEL[locale];
  const dismissBtn = banner.buttons.find((b) => b.text === dismissLabel);
  expect(dismissBtn, `${tag}: 横幅带「${dismissLabel}」按钮`).toBeDefined();
  if (dismissBtn !== undefined) {
    expect.soft(dismissBtn.box.left, `${tag}: 「${dismissLabel}」按钮位于横幅右侧`).toBeGreaterThanOrEqual(banner.box.left + banner.box.width / 2);
  }
  await page.locator('[role="alert"] button').filter({ hasText: dismissLabel }).filter({ visible: true }).first().click();
  await expect.poll(async () => (await readStageRoleBanners(page, "alert")).length, {
    message: `${tag}: 点「${dismissLabel}」后出错横幅立即消失`, timeout: 3_000,
  }).toBe(0);
}

async function trigger426ThroughReloadGuard(page: Page, locale: U16Locale): Promise<U16StageBanner> {
  await routePinError(page, 426, "CONTRACT_VERSION_MISMATCH");
  const firstItem = await openPinMenuItem(page, PIN_PATTERN[locale]);
  await Promise.all([page.waitForEvent("load", { timeout: 8_000 }), firstItem.click()]);
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]')
    .filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await expandCollapsedProjects(page);
  await openU16Conversation(page, U16_IDLE_AGENT_ID);
  await triggerPinAction(page, locale);
  return waitFirstAlertBanner(page, "426 版本不符");
}

it.each([
  { label: "390×844 手机中文，500 报错", tag: "390×844 中文 500", locale: "zh-CN" as const, status: 500 as const, code: "INTERNAL_ERROR" as const },
  { label: "390×844 手机英文，429 限流", tag: "390×844 英文 429", locale: "en" as const, status: 429 as const, code: "RATE_LIMITED" as const },
])("#653 验收 2（$label）：对话页页头正下方珊瑚红细横幅、消息不被遮挡、右侧「知道了」/ Dismiss 点击立即消失", async ({ tag, locale, status, code }) => {
  expect.hasAssertions();
  await withU16Board(async ({ openBoard }) => {
    const mobile = await openBoard({ viewport: U16_MOBILE, locale });
    await openU16Conversation(mobile, U16_IDLE_AGENT_ID);
    await routePinError(mobile, status, code);
    await triggerPinAction(mobile, locale);
    await assertErrorBannerAndDismiss(mobile, locale, tag);
    await mobile.context().close();
  });
});

it("#653 验收 2（1280×800 桌面中文，429 限流）：对话页页头正下方珊瑚红细横幅、消息不被遮挡、右侧「知道了」点击立即消失，左栏常开无横向溢出", async () => {
  await withU16Board(async ({ openBoard }) => {
    const desktopZh = await openBoard({ viewport: U16_DESKTOP, locale: "zh-CN" });
    await openU16Conversation(desktopZh, U16_IDLE_AGENT_ID);
    await routePinError(desktopZh, 429, "RATE_LIMITED");
    await triggerPinAction(desktopZh, "zh-CN");
    const sidebar = await readLeftColumnBox(desktopZh);
    const dLayout = await readConversationLayout(desktopZh);
    expect.soft(sidebar, "1280×800 限流出错时左栏常开").not.toBeNull();
    expect.soft(dLayout.headerBox.left, "1280×800 主区在左栏右侧").toBeGreaterThanOrEqual((sidebar?.right ?? Number.POSITIVE_INFINITY) - 1);
    expect.soft(dLayout.scrollWidth, "1280×800 出错横幅无横向溢出").toBeLessThanOrEqual(dLayout.clientWidth + 1);
    await assertErrorBannerAndDismiss(desktopZh, "zh-CN", "1280×800 中文 429");
    await desktopZh.context().close();
  });
});

it("#653 验收 2（390×844 手机中文，426 CONTRACT_VERSION_MISMATCH）：渲染同款页头下方细横幅，不压在页头之上", async () => {
  await withU16Board(async ({ openBoard }) => {
    const mobile = await openBoard({ viewport: U16_MOBILE, locale: "zh-CN" });
    await openU16Conversation(mobile, U16_IDLE_AGENT_ID);
    const mBanner = await trigger426ThroughReloadGuard(mobile, "zh-CN");
    await injectSafeAreaInsets(mobile, U15_SAFE_TOP_PX, U15_SAFE_BOTTOM_PX);
    const mLayout = await readConversationLayout(mobile);
    const mBannerAfter = (await readStageRoleBanners(mobile, "alert"))[0] ?? mBanner;

    expect.soft(mBannerAfter.box.top, "390×844 426 横幅位于页头下方而非压在页头之上").toBeGreaterThanOrEqual(mLayout.headerBox.bottom - 1);
    expect.soft(mBannerAfter.box.bottom, "390×844 426 横幅位于消息滚动区上方").toBeLessThanOrEqual(mLayout.scrollBox.top + 2);
    expect.soft(mBannerAfter.box.height, "390×844 426 横幅应为细条").toBeLessThan(120);
    expect.soft(mLayout.headerBox.top, `390×844 426 时页头顶边（${mLayout.headerBox.top.toFixed(1)}px）仍在 59–79px`).toBeGreaterThanOrEqual(U15_SAFE_TOP_PX - 0.5);
    expect.soft(mLayout.headerBox.top, `390×844 426 时页头顶边（${mLayout.headerBox.top.toFixed(1)}px）仍在 59–79px`).toBeLessThanOrEqual(U15_SAFE_TOP_PX + 20 + 0.5);
    expect.soft(mLayout.ownerVisible && mLayout.aiVisible, "390×844 426 时已有对话消息仍可见").toBe(true);
    await mobile.context().close();
  });
});

it("#653 验收 2（1280×800 桌面中文，426 CONTRACT_VERSION_MISMATCH）：渲染同款页头下方细横幅，不压在页头之上，左栏常开无横向溢出", async () => {
  await withU16Board(async ({ openBoard }) => {
    const desktop = await openBoard({ viewport: U16_DESKTOP, locale: "zh-CN" });
    await openU16Conversation(desktop, U16_IDLE_AGENT_ID);
    const dBanner = await trigger426ThroughReloadGuard(desktop, "zh-CN");
    const dLayout = await readConversationLayout(desktop);
    const sidebar = await readLeftColumnBox(desktop);
    expect.soft(sidebar, "1280×800 426 时左栏常开").not.toBeNull();
    expect.soft(dBanner.box.top, "1280×800 426 横幅位于页头下方").toBeGreaterThanOrEqual(dLayout.headerBox.bottom - 1);
    expect.soft(dBanner.box.bottom, "1280×800 426 横幅位于消息滚动区上方").toBeLessThanOrEqual(dLayout.scrollBox.top + 2);
    expect.soft(dLayout.scrollWidth, "1280×800 426 时无横向溢出").toBeLessThanOrEqual(dLayout.clientWidth + 1);
    await desktop.context().close();
  });
});

it("#653 验收 3（390×844 手机中文，500 出错横幅态 #613 安全区与锁视口不回归）：页头顶边仍在 59–79px、底边 34–50px、不锁缩放", async () => {
  await withU16Board(async ({ openBoard }) => {
    const mobile = await openBoard({ viewport: U16_MOBILE, locale: "zh-CN" });
    await openU16Conversation(mobile, U16_IDLE_AGENT_ID);
    await assertViewportMetaUnlocked(mobile);
    await injectSafeAreaInsets(mobile, U15_SAFE_TOP_PX, U15_SAFE_BOTTOM_PX);
    await routePinError(mobile, 500, "INTERNAL_ERROR");
    await triggerPinAction(mobile, "zh-CN");
    const banner = await waitFirstAlertBanner(mobile, "390×844 安全区出错");

    await mobile.evaluate("window.scrollTo(0, 200)");
    const layout = await readConversationLayout(mobile);
    const gap = layout.innerHeight - layout.lastBottom;

    expect.soft(layout.scrollHeight, "出错横幅时 390×844 锁视口 scrollHeight <= innerHeight + 1").toBeLessThanOrEqual(layout.innerHeight + 1);
    expect.soft(layout.scrollWidth, "出错横幅时 390×844 无横向溢出").toBeLessThanOrEqual(layout.clientWidth + 1);
    expect.soft(layout.scrollY, "出错横幅时 390×844 文档不纵向滚动").toBeLessThanOrEqual(1);
    expect.soft(layout.headerBox.top, `出错横幅时页头顶边（${layout.headerBox.top.toFixed(1)}px）仍在 59–79px`).toBeGreaterThanOrEqual(U15_SAFE_TOP_PX - 0.5);
    expect.soft(layout.headerBox.top, `出错横幅时页头顶边（${layout.headerBox.top.toFixed(1)}px）仍在 59–79px`).toBeLessThanOrEqual(U15_SAFE_TOP_PX + 20 + 0.5);
    expect.soft(banner.box.top, "出错横幅在页头下方而非顶在页头上面").toBeGreaterThanOrEqual(layout.headerBox.bottom - 1);
    expect.soft(gap, `出错横幅时底部内容离屏底（${gap.toFixed(1)}px）在 34–50px`).toBeGreaterThanOrEqual(U15_SAFE_BOTTOM_PX - 0.5);
    expect.soft(gap, `出错横幅时底部内容离屏底（${gap.toFixed(1)}px）在 34–50px`).toBeLessThanOrEqual(U15_SAFE_BOTTOM_PX + 16 + 0.5);

    await mobile.locator('[role="alert"] button').filter({ hasText: "知道了" }).filter({ visible: true }).first().click();
    await expect.poll(async () => (await readStageRoleBanners(mobile, "alert")).length, { timeout: 3_000 }).toBe(0);
    await mobile.context().close();
  });
});
