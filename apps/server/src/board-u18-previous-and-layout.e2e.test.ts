import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { conversationHeaderMenuTrigger } from "./board-conversation-u5-test-fixture.ts";
import { readLeftColumnBox } from "./board-shell-test-fixture.ts";
import {
  U18_LONG_ASK_ID,
  U18_LONG_ASK_TITLE,
  makeLongAskUserQuestion,
  readLockGeometry,
  readLongAskKeyboardGeometry,
  setU18SafeAndVisualViewport,
  withReplacedQuestions,
  type U18LockGeometry,
} from "./board-u18-inspect-test-fixture.ts";
import {
  U18_AGENTS,
  U18_DESKTOP,
  U18_KEYBOARD_HEIGHT,
  U18_MOBILE,
  U18_OLD_SESSION_REPLY,
  U18_SAFE_BOTTOM_PX,
  U18_SAFE_TOP_PX,
  openU18Agent,
  routeU18QuestionsAndReload,
  withU18Board,
} from "./board-u18-test-fixture.ts";

// #654 U18 验收测试（验收 3：看之前的对话与回到当前对话 + 共用验收 #613 安全区 & 桌面 1280×800 +
// 390×844 软键盘弹起 520px 时长选项底部就地答题区完整留在可视区内）。

async function switchToPreviousSession(page: Page): Promise<void> {
  const trigger = conversationHeaderMenuTrigger(page);
  await trigger.waitFor({ state: "visible", timeout: 5_000 });
  await trigger.click();
  const menu = page.locator('[role="menu"]').filter({ visible: true }).first();
  await menu.waitFor({ state: "visible", timeout: 5_000 });
  await menu.locator('[role="menuitem"]').filter({ hasText: /^之前的对话$/u }).first().click();
  await menu.waitFor({ state: "hidden", timeout: 5_000 });

  const oldBtn = page.locator("li button, [role='listitem'] button")
    .filter({ hasText: /Previous audit session/u }).first();
  await oldBtn.waitFor({ state: "visible", timeout: 5_000 });
  await oldBtn.click();
  await page.getByText(U18_OLD_SESSION_REPLY).waitFor({ state: "visible", timeout: 6_000 });
}

function assertMobileSafeArea613(geo: U18LockGeometry, tag: string): void {
  expect.soft(geo.scrollHeight, `${tag}: 锁视口 scrollHeight <= innerHeight + 1`).toBeLessThanOrEqual(geo.innerHeight + 1);
  expect.soft(geo.scrollWidth, `${tag}: 无横向溢出`).toBeLessThanOrEqual(geo.clientWidth + 1);
  expect.soft(geo.scrollY, `${tag}: 不发生外层文档纵向滚动`).toBeLessThanOrEqual(1);
  expect.soft(geo.headerBox.top, `${tag}: 页头顶边在 59–79px`).toBeGreaterThanOrEqual(U18_SAFE_TOP_PX - 0.5);
  expect.soft(geo.headerBox.top, `${tag}: 页头顶边在 59–79px`).toBeLessThanOrEqual(U18_SAFE_TOP_PX + 20.5);
  expect.soft(geo.viewportMeta, `${tag}: 不锁缩放`).not.toMatch(/user-scalable\s*=\s*(?:no|0)|maximum-scale\s*=\s*1(?:\.0+)?(?:\b|,|$)/iu);
  if (geo.lockBannerBox !== null) {
    const bottomGap = geo.innerHeight - geo.lockBannerBox.bottom;
    expect.soft(bottomGap, `${tag}: 底部只读说明离屏底（${bottomGap.toFixed(1)}px）在 34–50px`).toBeGreaterThanOrEqual(U18_SAFE_BOTTOM_PX - 0.5);
    expect.soft(bottomGap, `${tag}: 底部只读说明离屏底（${bottomGap.toFixed(1)}px）在 34–50px`).toBeLessThanOrEqual(U18_SAFE_BOTTOM_PX + 16.5);
  }
}

it("#654 U18 验收 3（看之前的对话与回到当前对话 + 390×844 安全区）", async () => {
  await withU18Board(async ({ openPage }) => {
    const mobile = await openPage({ viewport: U18_MOBILE, locale: "zh-CN", mockPreviousSessions: true });
    try {
      await setU18SafeAndVisualViewport(mobile, { top: U18_SAFE_TOP_PX, bottom: U18_SAFE_BOTTOM_PX });

      await openU18Agent(mobile, U18_AGENTS.loginQuestion);
      const loginGeo = await readLockGeometry(mobile, U18_AGENTS.loginQuestion.reason);
      expect.soft(loginGeo.composerTextareaCount, "手机要登录态无输入框").toBe(0);
      expect.soft(loginGeo.lockBannerCount, "手机要登录态显示底部只读说明").toBe(1);
      assertMobileSafeArea613(loginGeo, "390×844 要登录");

      await openU18Agent(mobile, U18_AGENTS.idle);
      await mobile.getByTestId("composer-textarea").waitFor({ state: "visible", timeout: 5_000 });
      await switchToPreviousSession(mobile);

      const prevGeo = await readLockGeometry(mobile);
      expect.soft(prevGeo.composerTextareaCount, "看之前的对话时底部无输入框").toBe(0);
      expect.soft(prevGeo.lockBannerCount, "看之前的对话时底部换成锁住条").toBe(1);
      expect.soft(prevGeo.lockBannerText.trim(), "看之前的对话时底部只留「回到当前对话」").toBe("回到当前对话");
      expect.soft(await mobile.getByTestId("conversation-header-meta").innerText(), "看之前的对话时页头写明只读").toMatch(/第\s*1\s*次对话[\s\S]*只读$/u);
      assertMobileSafeArea613(prevGeo, "390×844 之前的对话");

      const backBtn = mobile.getByTestId("back-to-current-session-button");
      expect.soft(await backBtn.isVisible(), "显示「回到当前对话」按钮").toBe(true);
      await backBtn.click();

      const restoredTextarea = mobile.getByTestId("composer-textarea");
      await restoredTextarea.waitFor({ state: "visible", timeout: 5_000 });
      const backGeo = await readLockGeometry(mobile);
      expect.soft(backGeo.lockBannerCount, "回到当前对话后锁住说明消失").toBe(0);
      await restoredTextarea.fill("returned-to-current-draft");
      expect.soft(await restoredTextarea.inputValue(), "回到当前对话后可正常打字").toBe("returned-to-current-draft");
    } finally {
      await mobile.context().close();
    }
  });
});

it("#654 U18 验收 3（看之前的对话与安全区的桌面对照：1280×800 不回归）", async () => {
  await withU18Board(async ({ openPage }) => {
    const desktop = await openPage({ viewport: U18_DESKTOP, locale: "zh-CN", mockPreviousSessions: true });
    try {
      await openU18Agent(desktop, U18_AGENTS.loginQuestion);
      const sidebar = await readLeftColumnBox(desktop);
      const dLoginGeo = await readLockGeometry(desktop);
      expect.soft(sidebar, "1280×800 桌面左栏常开").not.toBeNull();
      expect.soft(dLoginGeo.headerBox.left, "1280×800 对话区在左栏右侧").toBeGreaterThanOrEqual((sidebar?.right ?? Number.POSITIVE_INFINITY) - 1);
      expect.soft(dLoginGeo.composerTextareaCount, "1280×800 要登录态无输入框").toBe(0);
      expect.soft(dLoginGeo.scrollWidth, "1280×800 要登录态无横向溢出").toBeLessThanOrEqual(dLoginGeo.clientWidth + 1);
      expect.soft(dLoginGeo.scrollHeight, "1280×800 要登录态无纵向溢出").toBeLessThanOrEqual(dLoginGeo.innerHeight + 1);

      await openU18Agent(desktop, U18_AGENTS.idle);
      await switchToPreviousSession(desktop);
      const dPrevGeo = await readLockGeometry(desktop);
      expect.soft(dPrevGeo.composerTextareaCount, "1280×800 之前的对话无输入框").toBe(0);
      expect.soft(dPrevGeo.scrollWidth, "1280×800 之前的对话无横向溢出").toBeLessThanOrEqual(dPrevGeo.clientWidth + 1);
      expect.soft(dPrevGeo.scrollHeight, "1280×800 之前的对话无纵向溢出").toBeLessThanOrEqual(dPrevGeo.innerHeight + 1);
    } finally {
      await desktop.context().close();
    }
  });
});

it("#654 U18 验收 3（390×844 软键盘弹起 520px 时，长选项底部就地答题区完整收在可视区内）", async () => {
  await withU18Board(async ({ openPage }) => {
    const mobile = await openPage({ viewport: U18_MOBILE, locale: "zh-CN" });
    try {
      await setU18SafeAndVisualViewport(mobile, { top: U18_SAFE_TOP_PX, bottom: U18_SAFE_BOTTOM_PX });
      await routeU18QuestionsAndReload(mobile, (base) =>
        withReplacedQuestions(base, [makeLongAskUserQuestion(1)]),
      );
      await setU18SafeAndVisualViewport(mobile, { top: U18_SAFE_TOP_PX, bottom: U18_SAFE_BOTTOM_PX });

      await openU18Agent(mobile, U18_AGENTS.idle);
      const view = mobile.getByTestId("conversation-view");
      await view.getByText(U18_LONG_ASK_TITLE, { exact: true }).waitFor({ state: "visible", timeout: 6_000 });

      const otherInput = view.getByTestId(`ask-freetext-${U18_LONG_ASK_ID}-0`);
      await otherInput.scrollIntoViewIfNeeded();
      await otherInput.click();
      await setU18SafeAndVisualViewport(mobile, {
        top: U18_SAFE_TOP_PX,
        bottom: U18_SAFE_BOTTOM_PX,
        vvHeight: U18_KEYBOARD_HEIGHT,
      });

      const openGeo = await readLongAskKeyboardGeometry(mobile, `question-submit-ask-${U18_LONG_ASK_ID}`);
      expect.soft(openGeo.headerBox.top, "软键盘 520px 下页头顶边留在可视区内").toBeGreaterThanOrEqual(0);
      expect.soft(openGeo.headerBox.bottom, "软键盘 520px 下页头底边不越出 520px").toBeLessThanOrEqual(U18_KEYBOARD_HEIGHT);
      expect.soft(openGeo.dockBox.top, "软键盘 520px 下答题区顶边位于页头下方").toBeGreaterThanOrEqual(openGeo.headerBox.bottom - 1);
      expect.soft(openGeo.dockBox.bottom, `软键盘 520px 下答题区底边（${openGeo.dockBox.bottom.toFixed(1)}px）不超过 520px`).toBeLessThanOrEqual(U18_KEYBOARD_HEIGHT + 1);
      expect.soft(openGeo.otherInputBox, "软键盘 520px 下「其他」输入框可见").not.toBeNull();
      expect.soft(openGeo.otherInputBox?.top ?? -1, "软键盘 520px 下「其他」输入框顶边在可视区内").toBeGreaterThanOrEqual(0);
      expect.soft(openGeo.otherInputBox?.bottom ?? Number.POSITIVE_INFINITY, "软键盘 520px 下「其他」输入框底边不超过 520px").toBeLessThanOrEqual(U18_KEYBOARD_HEIGHT + 1);
      expect.soft(openGeo.submitBox, "软键盘 520px 下提交按钮可见").not.toBeNull();
      expect.soft(openGeo.submitBox?.top ?? -1, "软键盘 520px 下提交按钮顶边在可视区内").toBeGreaterThanOrEqual(0);
      expect.soft(openGeo.submitBox?.bottom ?? Number.POSITIVE_INFINITY, `软键盘 520px 下提交按钮底边（${(openGeo.submitBox?.bottom ?? -1).toFixed(1)}px）不超过 520px`).toBeLessThanOrEqual(U18_KEYBOARD_HEIGHT + 1);
      expect.soft(openGeo.shellHeight, "软键盘 520px 下外壳高度收在 520px 内").toBeLessThanOrEqual(U18_KEYBOARD_HEIGHT + 2);
      expect.soft(openGeo.scrollWidth, "软键盘 520px 下无横向溢出").toBeLessThanOrEqual(openGeo.clientWidth + 1);
      expect.soft(openGeo.scrollY, "软键盘 520px 下无页面外层滚动").toBeLessThanOrEqual(1);

      await mobile.evaluate("if (document.activeElement instanceof HTMLElement) document.activeElement.blur()");
      await setU18SafeAndVisualViewport(mobile, {
        top: U18_SAFE_TOP_PX,
        bottom: U18_SAFE_BOTTOM_PX,
        vvHeight: U18_MOBILE.height,
      });
      const closedGeo = await readLongAskKeyboardGeometry(mobile, `question-submit-ask-${U18_LONG_ASK_ID}`);
      expect.soft(Math.abs(closedGeo.shellHeight - U18_MOBILE.height), "键盘收起后外壳高度恢复 844px").toBeLessThanOrEqual(2);
      expect.soft(closedGeo.scrollY, "键盘收起后页面 scrollY 归零").toBeLessThanOrEqual(1);
    } finally {
      await mobile.context().close();
    }
  });
});
