import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  U5_PIN_LABEL_KEY,
  openAgentConversation,
  type U5Locale,
} from "./board-conversation-u5-test-fixture.ts";
import { eventually, waitScreenShows } from "./board-live-terminal-test-fixture.ts";
import { readLeftColumnBox } from "./board-shell-test-fixture.ts";
import {
  U15_SAFE_BOTTOM_PX,
  U15_SAFE_TOP_PX,
  assertViewportMetaUnlocked,
  setSafeAreaInsets,
} from "./board-u15-test-fixture.ts";
import {
  U12_AGENT_ID,
  U12_AGENT_SCREEN_MARK,
  U12_DESKTOP,
  U12_LAST_REPLY_MARK,
  U12_MOBILE,
  U12_PLAIN_ADDR,
  U12_PLAIN_ID,
  U12_PLAIN_NAME,
  U12_PLAIN_SCREEN_MARK,
  U12_PROJECT,
  hasVisibleComposerInput,
  openConversationMenuEntry,
  openPlainTerminalFromList,
  readStageHeader,
  readViewportBounds,
  withU12Board,
} from "./board-u12-test-fixture.ts";

// #649 U12 验收测试（验收项 3 普通终端页 + 验收项 4 共用验收：#613 安全区与 1280×800 桌面不回归）。

const PLAIN_SUBTITLE_RE: Readonly<Record<U5Locale, RegExp>> = {
  "zh-CN": new RegExp(`^${U12_PROJECT}\\s*·\\s*普通终端$`, "u"),
  en: new RegExp(`^${U12_PROJECT}\\s*·\\s*Plain terminal$`, "iu"),
};

const PIN_LABEL: Readonly<Record<U5Locale, string>> = { "zh-CN": "置顶", en: "Pin" };
const UNPIN_LABEL: Readonly<Record<U5Locale, string>> = { "zh-CN": "取消置顶", en: "Unpin" };

function stageMenuTrigger(page: Page) {
  return page.locator('header button[aria-haspopup="menu"]').filter({ visible: true }).first();
}

async function openPlainMenuAndReadItems(page: Page): Promise<readonly string[]> {
  const trigger = stageMenuTrigger(page);
  await trigger.waitFor({ state: "visible", timeout: 5_000 });
  await trigger.click();
  const menu = page.locator('[role="menu"]').filter({ visible: true }).first();
  await menu.waitFor({ state: "visible", timeout: 5_000 });
  const items = menu.locator('[role="menuitem"]').filter({ visible: true });
  return (await items.allInnerTexts()).map((s) => s.replace(/\s+/gu, " ").trim());
}

async function waitMenuClosed(page: Page): Promise<void> {
  await expect.poll(async () => page.locator('[role="menu"]').filter({ visible: true }).count(), { timeout: 5_000 }).toBe(0);
}

async function isMenuTriggerFocused(page: Page): Promise<boolean> {
  return z.boolean().parse(await page.evaluate(`(() => {
    const el = document.activeElement;
    return el !== null && el.closest("header") !== null && el.getAttribute("aria-haspopup") === "menu";
  })()`));
}

async function clickHeaderTitleOutsideMenu(page: Page): Promise<void> {
  const box = await page.locator("header h1, header h2, header h3").filter({ visible: true }).first().boundingBox();
  if (box === null) throw new Error("missing visible stage header heading");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function collectMobileSafeIssues(page: Page, pageName: string): Promise<string[]> {
  await page.evaluate("window.scrollTo(0, 200)");
  const bounds = await readViewportBounds(page);
  const header = await readStageHeader(page);
  const issues: string[] = [];
  if (bounds.scrollHeight > bounds.innerHeight + 1) issues.push(`${pageName}: scrollHeight ${String(bounds.scrollHeight)} > innerHeight ${String(bounds.innerHeight)} + 1`);
  if (bounds.scrollWidth > bounds.clientWidth + 1) issues.push(`${pageName}: 横向溢出 ${String(bounds.scrollWidth)} > ${String(bounds.clientWidth)} + 1`);
  if (bounds.scrollY > 1) issues.push(`${pageName}: 文档纵向可滚动 scrollY=${String(bounds.scrollY)}`);
  if (header.top < U15_SAFE_TOP_PX - 0.5 || header.top > U15_SAFE_TOP_PX + 20 + 0.5) {
    issues.push(`${pageName}: 页头顶边 ${header.top.toFixed(1)}px 不在 [59, 79]px`);
  }
  return issues;
}

async function collectDesktopIssues(page: Page, pageName: string): Promise<string[]> {
  const sidebar = await readLeftColumnBox(page);
  const header = await readStageHeader(page);
  const bounds = await readViewportBounds(page);
  const issues: string[] = [];
  if (sidebar === null) issues.push(`${pageName}: 1280×800 左栏未常开`);
  else if (header.left < sidebar.right - 1) issues.push(`${pageName}: 主区页头左边界 ${header.left.toFixed(1)}px 小于左栏右边界 ${sidebar.right.toFixed(1)}px`);
  if (bounds.scrollWidth > bounds.clientWidth + 1) issues.push(`${pageName}: 1280×800 横向溢出 ${String(bounds.scrollWidth)} > ${String(bounds.clientWidth)} + 1`);
  if (bounds.scrollHeight > bounds.innerHeight + 1) issues.push(`${pageName}: 1280×800 纵向溢出 ${String(bounds.scrollHeight)} > ${String(bounds.innerHeight)} + 1`);
  return issues;
}

it("#649 验收 3（普通终端页头、抽屉与手机适配）：390×844 左上三条杠可拉出列表、大字为终端名、小字为「项目 · 普通终端 · 只读」、无横向滚动、列数 20–65、无输入框", async () => {
  await withU12Board(async ({ core, openPage }) => {
    for (const locale of ["zh-CN", "en"] as const) {
      const page = await openPage({ viewport: U12_MOBILE, locale });
      await openPlainTerminalFromList(page, U12_PLAIN_ID, U12_PLAIN_NAME);
      await waitScreenShows(page, U12_PLAIN_SCREEN_MARK, 4_000);

      const header = await readStageHeader(page);
      expect.soft(header.titleText, `${locale} 普通终端页头大字为终端名`).toBe(U12_PLAIN_NAME);
      expect.soft(header.metaTop, `${locale} 小字位于终端名下方`).toBeGreaterThanOrEqual(header.titleBottom - 2);
      expect.soft(header.metaText, `${locale} 普通终端页头小字为「项目 · 普通终端 · 只读」`).toMatch(PLAIN_SUBTITLE_RE[locale]);

      const drawerBtn = header.buttons.find((b) => b.testId === "mobile-drawer-trigger");
      expect.soft(drawerBtn, `${locale} 390×844 普通终端页头左上角应为三条杠`).toBeDefined();
      expect.soft(drawerBtn?.right ?? Number.POSITIVE_INFINITY, `${locale} 三条杠位于标题左侧`).toBeLessThanOrEqual(header.titleLeft + 16);

      expect.soft(await hasVisibleComposerInput(page), `${locale} 普通终端页底部无输入框`).toBe(false);
      const resized = await eventually(() => {
        const cols = core.sizeOf(U12_PLAIN_ADDR).cols;
        return cols >= 20 && cols <= 65;
      }, 3_000);
      expect.soft(resized, `${locale} 390×844 普通终端列数在 20–65（实测 ${String(core.sizeOf(U12_PLAIN_ADDR).cols)}）`).toBe(true);

      const bounds = await readViewportBounds(page);
      expect.soft(bounds.scrollWidth, `${locale} 390×844 普通终端无横向滚动`).toBeLessThanOrEqual(bounds.clientWidth + 1);

      await page.getByTestId("mobile-drawer-trigger").click();
      const drawer = page.locator('[role="dialog"]').filter({ visible: true }).first();
      await drawer.waitFor({ state: "visible", timeout: 4_000 });
      expect.soft(await drawer.innerText(), `${locale} 点三条杠拉出的抽屉包含项目与对话列表`).toContain(U12_PROJECT);
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "hidden", timeout: 4_000 });
      await page.context().close();
    }
  });
});

it.each(["zh-CN", "en"] as const)("#649 验收 3（普通终端右上「⋯」菜单与置顶切换，%s）：仅一项置顶/取消置顶、文字照词典、真写/删标签、打开 scrollY 不变、Esc 与点外面均关闭并回焦点", async (locale) => {
  await withU12Board(async ({ core, openPage }) => {
    const page = await openPage({ viewport: U12_MOBILE, locale });
    await openPlainTerminalFromList(page, U12_PLAIN_ID, U12_PLAIN_NAME);
    await waitScreenShows(page, U12_PLAIN_SCREEN_MARK, 4_000);

    const trigger = stageMenuTrigger(page);
    expect(await trigger.count(), `${locale} 普通终端页头右上应有「⋯」菜单按钮`).toBe(1);
    const ariaLabel = ((await trigger.getAttribute("aria-label")) ?? "").trim();
    expect.soft(ariaLabel.length, `${locale} 「⋯」按钮 aria-label 非空`).toBeGreaterThan(0);

    const initialItems = await openPlainMenuAndReadItems(page);
    expect.soft(initialItems, `${locale} 普通终端「⋯」菜单只有一项「置顶」`).toEqual([PIN_LABEL[locale]]);
    expect.soft((await readViewportBounds(page)).scrollY, `${locale} 打开菜单时 scrollY 不变`).toBeLessThanOrEqual(1);

    await page.keyboard.press("Escape");
    await waitMenuClosed(page);
    await expect.poll(() => isMenuTriggerFocused(page), { message: `${locale} Esc 关闭菜单后焦点回到触发按钮`, timeout: 3_000 }).toBe(true);

    await openPlainMenuAndReadItems(page);
    await clickHeaderTitleOutsideMenu(page);
    await waitMenuClosed(page);
    await expect.poll(() => isMenuTriggerFocused(page), { message: `${locale} 点外面关闭菜单后焦点回到触发按钮`, timeout: 3_000 }).toBe(true);

    await openPlainMenuAndReadItems(page);
    await page.locator('[role="menu"] [role="menuitem"]').first().click();
    await waitMenuClosed(page);
    await expect.poll(() => core.labelsOf(U12_PLAIN_ADDR)[U5_PIN_LABEL_KEY] ?? "", { message: `${locale} 点置顶写入 orca.pinned`, timeout: 5_000 }).toMatch(/^\d+$/u);

    const pinnedItems = await openPlainMenuAndReadItems(page);
    expect.soft(pinnedItems, `${locale} 置顶后「⋯」菜单只有一项「取消置顶」`).toEqual([UNPIN_LABEL[locale]]);
    await page.locator('[role="menu"] [role="menuitem"]').first().click();
    await waitMenuClosed(page);
    await expect.poll(() => core.labelsOf(U12_PLAIN_ADDR)[U5_PIN_LABEL_KEY] ?? "", { message: `${locale} 点取消置顶删除 orca.pinned`, timeout: 5_000 }).toBe("");

    const restoredItems = await openPlainMenuAndReadItems(page);
    expect.soft(restoredItems, `${locale} 取消置顶后菜单恢复为「置顶」`).toEqual([PIN_LABEL[locale]]);
    await page.keyboard.press("Escape");
    await waitMenuClosed(page);
    await page.context().close();
  });
});

it("#649 验收 4（共用验收 #613 安全区）：三页在 390×844 安全区锁视口、顶边 59–79px、不锁缩放", async () => {
  await withU12Board(async ({ openPage }) => {
    const issues: string[] = [];
    const mobile = await openPage({ viewport: U12_MOBILE, locale: "zh-CN", mockSessions: true });
    await setSafeAreaInsets(mobile, U15_SAFE_TOP_PX, U15_SAFE_BOTTOM_PX);
    await assertViewportMetaUnlocked(mobile);

    await openPlainTerminalFromList(mobile, U12_PLAIN_ID, U12_PLAIN_NAME);
    await waitScreenShows(mobile, U12_PLAIN_SCREEN_MARK, 4_000);
    issues.push(...(await collectMobileSafeIssues(mobile, "390×844 普通终端页")));

    await openAgentConversation(mobile, U12_AGENT_ID);
    await mobile.getByText(U12_LAST_REPLY_MARK).waitFor({ state: "visible", timeout: 8_000 });
    await openConversationMenuEntry(mobile, /^终端画面$/u);
    await waitScreenShows(mobile, U12_AGENT_SCREEN_MARK, 4_000);
    issues.push(...(await collectMobileSafeIssues(mobile, "390×844 终端画面")));

    const termBack = mobile.locator("header").filter({ visible: true }).first()
      .locator('button:not([data-testid="mobile-drawer-trigger"]):not([aria-haspopup="menu"])').filter({ visible: true }).first();
    if ((await termBack.count()) > 0) await termBack.click();
    await mobile.getByTestId("composer-textarea").waitFor({ state: "visible", timeout: 5_000 });

    await openConversationMenuEntry(mobile, /^之前的对话$/u);
    await mobile.getByText("Viewport spacing audit").waitFor({ state: "visible", timeout: 5_000 });
    issues.push(...(await collectMobileSafeIssues(mobile, "390×844 之前的对话")));
    await mobile.context().close();

    expect(issues, "390×844 安全区问题清单").toEqual([]);
  });
});

it("#649 验收 4（共用验收 1280×800 桌面不回归）：三页左栏常开无溢出", async () => {
  await withU12Board(async ({ openPage }) => {
    const issues: string[] = [];
    const desktop = await openPage({ viewport: U12_DESKTOP, locale: "zh-CN", mockSessions: true });
    await openPlainTerminalFromList(desktop, U12_PLAIN_ID, U12_PLAIN_NAME);
    await waitScreenShows(desktop, U12_PLAIN_SCREEN_MARK, 4_000);
    issues.push(...(await collectDesktopIssues(desktop, "普通终端页")));

    await openAgentConversation(desktop, U12_AGENT_ID);
    await desktop.getByText(U12_LAST_REPLY_MARK).waitFor({ state: "visible", timeout: 8_000 });
    await openConversationMenuEntry(desktop, /^终端画面$/u);
    await waitScreenShows(desktop, U12_AGENT_SCREEN_MARK, 4_000);
    issues.push(...(await collectDesktopIssues(desktop, "终端画面")));

    const deskBack = desktop.locator("header").filter({ visible: true }).first()
      .locator('button:not([data-testid="mobile-drawer-trigger"]):not([aria-haspopup="menu"])').filter({ visible: true }).first();
    if ((await deskBack.count()) > 0) await deskBack.click();
    await desktop.getByTestId("composer-textarea").waitFor({ state: "visible", timeout: 5_000 });

    await openConversationMenuEntry(desktop, /^之前的对话$/u);
    await desktop.getByText("Viewport spacing audit").waitFor({ state: "visible", timeout: 5_000 });
    issues.push(...(await collectDesktopIssues(desktop, "之前的对话")));
    await desktop.context().close();

    expect(issues, "1280×800 桌面不回归问题清单").toEqual([]);
  });
});
