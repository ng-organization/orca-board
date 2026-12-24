import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  U5_DESKTOP,
  U5_LAST_REPLY_MARK,
  U5_MOBILE,
  U5_NAME_LABEL_KEY,
  U5_PIN_LABEL_KEY,
  U5_SCREEN_TEXT,
  conversationHeaderMenuTrigger,
  expandAllIn,
  openAgentConversation,
  withU5Board,
  type U5TerminalSpec,
} from "./board-conversation-u5-test-fixture.ts";
import { boxOf } from "./board-shell-test-fixture.ts";

// #642 验收测试（「⋯」菜单、四项联动、改名弹层与 F2 就地改名保留）：
// 键盘方向键/Enter/Esc 与焦点回归、点外面关、打开不穿透滚动、置顶/取消置顶双语切换、
// 终端画面与之前的对话联动、手机底部/电脑居中改名弹层（>=16px、留空恢复默认名）、左栏 F2 照留。

const MENU_TERMINALS: readonly U5TerminalSpec[] = [
  { address: "t1", name: null, project: "u5-repo", state: "working", provider: "claude-code", labels: { role: "liaison" } },
  { address: "t2", name: "peer-idle", project: "u5-repo", state: "idle", provider: "claude-code" },
];
const DEFAULT_NAME = "Claude Code · u5-repo";
const CUSTOM_NAME = "界面重做对接";
const F2_NAME = "列表快捷键改名";

const ActiveMenuItemSchema = z.object({
  role: z.string(),
  text: z.string(),
});

const RenameDialogMetricsSchema = z.object({
  fontSize: z.number(),
  dialogText: z.string(),
  pageScrollY: z.number(),
});

async function openMenuAndReadItems(page: Page): Promise<readonly string[]> {
  const trigger = conversationHeaderMenuTrigger(page);
  await trigger.waitFor({ state: "visible", timeout: 5_000 });
  await trigger.click();
  const menu = page.locator('[role="menu"]').filter({ visible: true }).first();
  await menu.waitFor({ state: "visible", timeout: 5_000 });
  const items = menu.locator('[role="menuitem"]').filter({ visible: true });
  await expect.poll(async () => items.count(), { message: "「⋯」菜单应包含四项", timeout: 3_000 }).toBe(4);
  return (await items.allInnerTexts()).map((s) => s.replace(/\s+/gu, " ").trim());
}

async function waitForMenuClosed(page: Page): Promise<void> {
  await expect.poll(
    async () => page.locator('[role="menu"]').filter({ visible: true }).count(),
    { message: "「⋯」菜单应关闭", timeout: 5_000 },
  ).toBe(0);
}

async function waitForDialogClosed(page: Page): Promise<void> {
  await expect.poll(
    async () => page.locator('[role="dialog"]').filter({ visible: true }).count(),
    { message: "改名弹层应关闭", timeout: 5_000 },
  ).toBe(0);
}

async function readActiveMenuItem(page: Page): Promise<z.infer<typeof ActiveMenuItemSchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const el = document.activeElement;
    if (el === null) return { role: "", text: "" };
    return {
      role: el.getAttribute("role") ?? "",
      text: (el.textContent ?? "").replace(/\\s+/g, " ").trim(),
    };
  })()`);
  return ActiveMenuItemSchema.parse(raw);
}

async function readFocusIsMenuTrigger(page: Page): Promise<boolean> {
  return z.boolean().parse(await page.evaluate(`(() => {
    const el = document.activeElement;
    const header = document.querySelector('[data-testid="conversation-view"] header');
    return el !== null && header !== null && header.contains(el) && el.getAttribute("aria-haspopup") === "menu";
  })()`));
}

async function readHeaderHeading(page: Page): Promise<string> {
  return z.string().parse(await page.evaluate(`(() => {
    const header = document.querySelector('[data-testid="conversation-view"] header');
    const heading = header?.querySelector("h1, h2, h3, [role='heading']") ?? null;
    return (heading?.textContent ?? "").replace(/\\s+/g, " ").trim();
  })()`));
}

async function readRenameDialogMetrics(page: Page): Promise<z.infer<typeof RenameDialogMetricsSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    });
    const dialog = dialogs[dialogs.length - 1] ?? null;
    if (dialog === null) throw new Error("missing rename dialog");
    const input = dialog.querySelector('input[type="text"], input:not([type])');
    if (input === null) throw new Error("missing rename input");
    return {
      fontSize: parseFloat(getComputedStyle(input).fontSize),
      dialogText: (dialog.innerText ?? "").replace(/\\s+/g, " ").trim(),
      pageScrollY: window.scrollY,
    };
  })()`);
  return RenameDialogMetricsSchema.parse(raw);
}

async function openRenameDialogFromMenu(page: Page): Promise<void> {
  await openMenuAndReadItems(page);
  await page.locator('[role="menu"] [role="menuitem"]').filter({ hasText: /^改名$|^Rename$/iu }).first().click();
  await page.locator('[role="dialog"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 5_000 });
}

async function assertRenameDialogGeometry(page: Page, mode: "mobile" | "desktop"): Promise<void> {
  const dialog = page.locator('[role="dialog"]').filter({ visible: true }).last();
  const box = await boxOf(dialog);
  if (mode === "mobile") {
    expect.soft(box.bottom, `手机改名弹层贴近底部（bottom=${box.bottom.toFixed(1)}px）`).toBeGreaterThanOrEqual(U5_MOBILE.height - 50);
    expect.soft(box.top, "手机改名弹层位于屏下半区而非居中靠顶").toBeGreaterThan(U5_MOBILE.height - box.bottom + 40);
    expect.soft(box.width, "手机改名弹层占满主要宽度").toBeGreaterThanOrEqual(340);
    return;
  }
  const leftGap = box.left;
  const rightGap = U5_DESKTOP.width - box.right;
  expect.soft(Math.abs(leftGap - rightGap), `电脑改名弹层水平居中（左 ${leftGap.toFixed(1)}px，右 ${rightGap.toFixed(1)}px）`).toBeLessThanOrEqual(40);
  expect.soft(U5_DESKTOP.height - box.bottom, "电脑改名弹层不贴底").toBeGreaterThan(80);
  expect.soft(box.width, "电脑改名弹层为居中卡片宽度").toBeLessThanOrEqual(560);
}

async function readMenuAriaLabel(page: Page): Promise<string> {
  return (await conversationHeaderMenuTrigger(page).getAttribute("aria-label", { timeout: 5_000 }))?.trim() ?? "";
}

/** Opens the AI's conversation and waits until its last reply is on screen. */
async function openLoadedConversation(page: Page): Promise<void> {
  await openAgentConversation(page, "m1:t1");
  await page.getByText(U5_LAST_REPLY_MARK).waitFor({ state: "visible", timeout: 8_000 });
}

async function navigateMenuToPinAndPressEnter(page: Page): Promise<void> {
  await openMenuAndReadItems(page);
  const visited: string[] = [];
  for (let step = 0; step < 5; step += 1) {
    await page.keyboard.press("ArrowDown");
    const active = await readActiveMenuItem(page);
    visited.push(active.text);
    if (active.role === "menuitem" && /^置顶$/u.test(active.text)) {
      await page.keyboard.press("Enter");
      return;
    }
  }
  throw new Error(`ArrowDown did not reach「置顶」menuitem, visited: ${JSON.stringify(visited)}`);
}

it("#642 验收（右上「⋯」菜单键盘与关闭行为）：方向键切焦点、Esc 关回焦点、点外面关、不穿透滚动、Enter 触发置顶", async () => {
  await withU5Board({ terminals: MENU_TERMINALS, withSession: true }, async ({ core, openPage }) => {
    const page = await openPage({ viewport: U5_MOBILE, locale: "zh-CN" });
    await openAgentConversation(page, "m1:t1");
    await page.getByText(U5_LAST_REPLY_MARK).waitFor({ state: "visible", timeout: 8_000 });

    const items = await openMenuAndReadItems(page);
    expect.soft(items, "菜单含四项：终端画面、之前的对话、置顶、改名").toEqual(["终端画面", "之前的对话", "置顶", "改名"]);
    expect.soft(z.number().parse(await page.evaluate("window.scrollY")), "打开菜单时底下页面 scrollY 不变").toBeLessThanOrEqual(1);

    await page.keyboard.press("ArrowDown");
    const firstActive = await readActiveMenuItem(page);
    await page.keyboard.press("ArrowDown");
    const secondActive = await readActiveMenuItem(page);
    expect.soft(firstActive.role, "ArrowDown 后焦点进入 menuitem").toBe("menuitem");
    expect.soft(secondActive.role, "再次 ArrowDown 后焦点仍在 menuitem").toBe("menuitem");
    expect.soft(secondActive.text, "方向键在菜单项之间切换").not.toBe(firstActive.text);

    await page.keyboard.press("Escape");
    await waitForMenuClosed(page);
    await expect.poll(() => readFocusIsMenuTrigger(page), { message: "按 Esc 关菜单后焦点回到「⋯」按钮", timeout: 3_000 }).toBe(true);

    await openMenuAndReadItems(page);
    await page.mouse.click(24, Math.round(U5_MOBILE.height / 2));
    await waitForMenuClosed(page);

    await navigateMenuToPinAndPressEnter(page);
    await waitForMenuClosed(page);
    await expect.poll(() => core.labelsOf("t1")[U5_PIN_LABEL_KEY] ?? "", { message: "Enter 触发「置顶」写入 orca.pinned", timeout: 5_000 }).toMatch(/^\d+$/u);
  });
});

it("#642 验收（菜单四项联动，中文）：置顶变取消置顶再恢复、之前的对话与终端画面正常进入", async () => {
  await withU5Board({ terminals: MENU_TERMINALS, withSession: true }, async ({ core, openPage }) => {
    const zhPage = await openPage({ viewport: U5_DESKTOP, locale: "zh-CN" });
    await openLoadedConversation(zhPage);
    expect.soft((await readMenuAriaLabel(zhPage)).length, "中文「⋯」按钮 aria-label 非空").toBeGreaterThan(0);

    await openMenuAndReadItems(zhPage);
    await zhPage.locator('[role="menu"] [role="menuitem"]').filter({ hasText: /^置顶$/u }).first().click();
    await waitForMenuClosed(zhPage);
    await expect.poll(() => core.labelsOf("t1")[U5_PIN_LABEL_KEY] ?? "", { timeout: 5_000 }).toMatch(/^\d+$/u);

    const afterPinItems = await openMenuAndReadItems(zhPage);
    expect.soft(afterPinItems, "置顶后菜单该项变为「取消置顶」").toContain("取消置顶");
    await zhPage.locator('[role="menu"] [role="menuitem"]').filter({ hasText: /^取消置顶$/u }).first().click();
    await waitForMenuClosed(zhPage);
    await expect.poll(() => core.labelsOf("t1")[U5_PIN_LABEL_KEY] ?? "", { timeout: 5_000 }).toBe("");
    const afterUnpinItems = await openMenuAndReadItems(zhPage);
    expect.soft(afterUnpinItems, "取消置顶后菜单恢复「置顶」").toContain("置顶");

    await zhPage.locator('[role="menu"] [role="menuitem"]').filter({ hasText: /^之前的对话$/u }).first().click();
    await waitForMenuClosed(zhPage);
    await zhPage.getByTestId("sessions-drawer").waitFor({ state: "visible", timeout: 5_000 });
    await zhPage.getByTestId("conversation-subpage-back").click();
    await zhPage.getByTestId("sessions-drawer").waitFor({ state: "hidden", timeout: 5_000 });

    await openMenuAndReadItems(zhPage);
    await zhPage.locator('[role="menu"] [role="menuitem"]').filter({ hasText: /^终端画面$/u }).first().click();
    await waitForMenuClosed(zhPage);
    const termView = zhPage.getByTestId("terminal-screen-view");
    await termView.waitFor({ state: "visible", timeout: 5_000 });
    await expect.poll(async () => termView.innerText(), { message: "终端画面显示终端内容", timeout: 5_000 }).toContain(U5_SCREEN_TEXT);
    await zhPage.context().close();
  });
});

it("#642 验收（菜单双语切换，英文）：英文 Pin/Unpin 与 aria-label 随语言切换", async () => {
  await withU5Board({ terminals: MENU_TERMINALS, withSession: true }, async ({ core, openPage }) => {
    const zhPage = await openPage({ viewport: U5_DESKTOP, locale: "zh-CN" });
    await openLoadedConversation(zhPage);
    const zhAria = await readMenuAriaLabel(zhPage);
    expect.soft(zhAria.length, "中文「⋯」按钮 aria-label 非空").toBeGreaterThan(0);
    await zhPage.context().close();

    const enPage = await openPage({ viewport: U5_DESKTOP, locale: "en" });
    await openAgentConversation(enPage, "m1:t1");
    const enAria = await readMenuAriaLabel(enPage);
    expect.soft(enAria.length, "英文「⋯」按钮 aria-label 非空").toBeGreaterThan(0);
    expect.soft(enAria, "「⋯」按钮 aria-label 走词典随语言切换").not.toBe(zhAria);
    const enBefore = await openMenuAndReadItems(enPage);
    expect.soft(enBefore.some((t) => /^Pin$/iu.test(t)), `英文菜单含 Pin（实测 ${JSON.stringify(enBefore)}）`).toBe(true);
    await enPage.locator('[role="menu"] [role="menuitem"]').filter({ hasText: /^Pin$/iu }).first().click();
    await waitForMenuClosed(enPage);
    await expect.poll(() => core.labelsOf("t1")[U5_PIN_LABEL_KEY] ?? "", { timeout: 5_000 }).toMatch(/^\d+$/u);
    const enAfter = await openMenuAndReadItems(enPage);
    expect.soft(enAfter.some((t) => /^Unpin$/iu.test(t)), `英文置顶后菜单变为 Unpin（实测 ${JSON.stringify(enAfter)}）`).toBe(true);
    await enPage.context().close();
  });
});

it("#642 验收（改名弹层，手机）：底部弹出、字号>=16px、Esc 与点外面关闭", async () => {
  await withU5Board({ terminals: MENU_TERMINALS, withSession: true }, async ({ openPage }) => {
    const mobile = await openPage({ viewport: U5_MOBILE, locale: "zh-CN" });
    await openAgentConversation(mobile, "m1:t1");
    await openRenameDialogFromMenu(mobile);
    await assertRenameDialogGeometry(mobile, "mobile");

    const mobMetrics = await readRenameDialogMetrics(mobile);
    expect.soft(mobMetrics.fontSize, `手机改名输入框字号（${String(mobMetrics.fontSize)}px）>= 16px`).toBeGreaterThanOrEqual(16);
    expect.soft(mobMetrics.dialogText, "改名弹层含「留空恢复默认名」提示").toMatch(/留空.*默认/u);
    expect.soft(mobMetrics.dialogText, "改名弹层含「取消」与「保存」").toMatch(/取消.*保存|保存.*取消/u);
    expect.soft(mobMetrics.pageScrollY, "打开改名弹层时底下页面 scrollY 不变").toBeLessThanOrEqual(1);

    await mobile.keyboard.press("Escape");
    await waitForDialogClosed(mobile);
    await expect.poll(() => readFocusIsMenuTrigger(mobile), { message: "按 Esc 关改名弹层后焦点回「⋯」按钮", timeout: 3_000 }).toBe(true);

    await openRenameDialogFromMenu(mobile);
    await mobile.mouse.click(Math.round(U5_MOBILE.width / 2), 90);
    await waitForDialogClosed(mobile);
    await mobile.context().close();
  });
});

it("#642 验收（改名弹层，电脑）：居中、字号>=16px、保存与留空恢复默认名", async () => {
  await withU5Board({ terminals: MENU_TERMINALS, withSession: true }, async ({ core, openPage }) => {
    const desktop = await openPage({ viewport: U5_DESKTOP, locale: "zh-CN" });
    await openAgentConversation(desktop, "m1:t1");
    await openRenameDialogFromMenu(desktop);
    await assertRenameDialogGeometry(desktop, "desktop");
    const deskMetrics = await readRenameDialogMetrics(desktop);
    expect.soft(deskMetrics.fontSize, `电脑改名输入框字号（${String(deskMetrics.fontSize)}px）>= 16px`).toBeGreaterThanOrEqual(16);

    const dialog = desktop.locator('[role="dialog"]').filter({ visible: true }).last();
    const input = dialog.locator('input[type="text"], input:not([type])').first();
    await input.fill(CUSTOM_NAME);
    await dialog.getByRole("button", { name: /^保存$/u }).click();
    await waitForDialogClosed(desktop);
    await expect.poll(() => readHeaderHeading(desktop), { message: "保存新名后页头更新", timeout: 5_000 }).toBe(CUSTOM_NAME);
    await expect.poll(async () => desktop.locator("aside.board-sidebar").innerText(), { message: "保存新名后左栏更新", timeout: 5_000 }).toContain(CUSTOM_NAME);
    expect.soft(core.labelsOf("t1")[U5_NAME_LABEL_KEY], "后端写入 orca.name 标签").toBe(CUSTOM_NAME);

    await openRenameDialogFromMenu(desktop);
    const dialog2 = desktop.locator('[role="dialog"]').filter({ visible: true }).last();
    await dialog2.locator('input[type="text"], input:not([type])').first().fill("");
    await dialog2.getByRole("button", { name: /^保存$/u }).click();
    await waitForDialogClosed(desktop);
    await expect.poll(() => readHeaderHeading(desktop), { message: "留空保存后页头恢复默认名", timeout: 5_000 }).toBe(DEFAULT_NAME);
    await expect.poll(async () => desktop.locator("aside.board-sidebar").innerText(), { message: "留空保存后左栏恢复默认名", timeout: 5_000 }).toContain(DEFAULT_NAME);
    expect.soft(core.labelsOf("t1")[U5_NAME_LABEL_KEY], "留空保存后清除 orca.name 标签").toBeUndefined();
    await desktop.context().close();
  });
});

it("#642 验收（左栏 F2 就地改名照留）：电脑 1280×800 在左栏行按 F2 就地输入并回车，左栏与对话页头同步更新", async () => {
  await withU5Board({ terminals: MENU_TERMINALS }, async ({ core, openPage }) => {
    const page = await openPage({ viewport: U5_DESKTOP, locale: "zh-CN" });
    await openAgentConversation(page, "m1:t1");
    const sidebar = page.locator("aside.board-sidebar");
    await expandAllIn(sidebar);

    const row = sidebar.locator('[role="treeitem"][data-terminal-id="m1:t1"]').first();
    await row.focus();
    await page.keyboard.press("F2");

    const inlineInput = sidebar.locator("input").filter({ visible: true }).first();
    await inlineInput.waitFor({ state: "visible", timeout: 3_000 });
    await inlineInput.fill(F2_NAME);
    await inlineInput.press("Enter");

    await expect.poll(() => readHeaderHeading(page), { message: "F2 就地改名后对话页头更新", timeout: 5_000 }).toBe(F2_NAME);
    await expect.poll(async () => sidebar.innerText(), { message: "F2 就地改名后左栏更新", timeout: 5_000 }).toContain(F2_NAME);
    expect(core.labelsOf("t1")[U5_NAME_LABEL_KEY], "F2 就地改名写入 orca.name").toBe(F2_NAME);
  });
});
