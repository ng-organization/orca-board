import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import {
  STARTING_TERMINALS,
  goOffline,
  goOnline,
  horizontalOverflow,
  openAi,
  readCoverage,
  readNoticeText,
  readOfflineNotices,
  withOfflineBoard,
} from "./board-offline-notice-test-fixture.ts";
import type { OfflineProxy } from "./board-offline-proxy-test-fixture.ts";
import { boxOf } from "./board-shell-test-fixture.ts";

// #574 / #653（U16 改写）：390px、360px 宽，中英两种语言，掐断事件流出现断网细横幅时——
// - 列表（没选 AI 时 project-list 里的每一行）：横幅位于列表页头下方，不压到任何一行，每行打开按钮点得动；
// - 对话页：横幅位于对话页头下方，不压消息和底部发话框，发话框置灰禁用（恢复后重新可用）；
// - 整页没有横向滚动，横幅完整在屏幕宽度以内，文案走中英两份词典。
const HAN = /\p{Script=Han}/u;
const LOCALES = ["zh-CN", "en"] as const;
const OFFLINE_NOTICE_ZH = "连接已断开，正在重连…";
const OFFLINE_NOTICE_EN = "Connection lost, reconnecting…";
const LIST_ROWS = '[data-testid="project-list"] [role="treeitem"]';
const COMPOSER_PARTS = '[data-testid="composer-textarea"], [data-testid="composer-send-button"]';

async function showNotice(page: Page, proxy: OfflineProxy, stage: string): Promise<void> {
  await goOffline(page, proxy, 2);
  await expect.poll(async () => (await readOfflineNotices(page)).length, {
    message: `${stage}：断开 2 分钟后页面上出现断网细横幅`, timeout: 5_000,
  }).toBe(1);
  await page.clock.resume();
}

async function expectNotBlocking(page: Page, selector: string, expectedCount: number, stage: string): Promise<void> {
  const coverage = await readCoverage(page, selector);
  expect.soft(coverage.checked, `${stage}：量到的东西个数`).toBe(expectedCount);
  expect.soft(coverage.problems, `${stage}：断网细横幅不压、不挡`).toEqual([]);
  expect.soft(await horizontalOverflow(page), `${stage}：整页没有横向滚动`).toBeLessThanOrEqual(1);
  const width = page.viewportSize()?.width ?? 0;
  for (const notice of await readOfflineNotices(page)) {
    expect.soft(notice.box.left, `${stage}：横幅左沿在屏幕里`).toBeGreaterThanOrEqual(-0.5);
    expect.soft(notice.box.right, `${stage}：横幅右沿在屏幕里`).toBeLessThanOrEqual(width + 0.5);
  }
}

async function expectDictionary(page: Page, locale: (typeof LOCALES)[number], stage: string): Promise<void> {
  const text = await readNoticeText(page);
  const expected = locale === "zh-CN" ? OFFLINE_NOTICE_ZH : OFFLINE_NOTICE_EN;
  expect.soft(text, `${stage}：断网横幅走词典`).toBe(expected);
  expect.soft(HAN.test(text), `${stage}：中文界面有汉字、英文界面无汉字（实际：${text}）`).toBe(locale === "zh-CN");
}

async function checkList(page: Page, proxy: OfflineProxy, locale: (typeof LOCALES)[number], tag: string): Promise<void> {
  await showNotice(page, proxy, `${tag} 列表`);
  await expectDictionary(page, locale, `${tag} 列表`);
  const listHeaderBox = await boxOf(page.getByTestId("sidebar-header").filter({ visible: true }).first());
  const notices = await readOfflineNotices(page);
  expect.soft(notices[0]?.box.top ?? 0, `${tag} 列表：断网细横幅位于列表页头下方`).toBeGreaterThanOrEqual(listHeaderBox.bottom - 1);
  await expectNotBlocking(page, LIST_ROWS, STARTING_TERMINALS.length, `${tag} 列表`);
  for (const id of STARTING_TERMINALS) {
    await page.getByTestId("project-list").getByTestId(`agent-open-${id}`).click({ trial: true, timeout: 2_000 });
  }
  await goOnline(page, proxy);
  await expect.poll(() => readOfflineNotices(page), { message: `${tag} 列表：连回来后断网细横幅消失`, timeout: 10_000 }).toEqual([]);
}

async function checkComposer(page: Page, proxy: OfflineProxy, locale: (typeof LOCALES)[number], tag: string): Promise<void> {
  await openAi(page, STARTING_TERMINALS[0]);
  await showNotice(page, proxy, `${tag} 发话框`);
  await expectDictionary(page, locale, `${tag} 发话框`);
  const convHeaderBox = await boxOf(page.getByTestId("conversation-view").locator("header").first());
  const notices = await readOfflineNotices(page);
  expect.soft(notices[0]?.box.top ?? 0, `${tag} 发话框：断网细横幅位于对话页头下方`).toBeGreaterThanOrEqual(convHeaderBox.bottom - 1);
  await expectNotBlocking(page, COMPOSER_PARTS, 2, `${tag} 发话框`);
  expect.soft(await page.getByTestId("composer-textarea").isDisabled(), `${tag} 发话框：断网时输入框置灰禁用`).toBe(true);
  expect.soft(await page.getByTestId("message-composer").locator(".composer-capsule").getByRole("button", { name: /加附件|add attachment/iu }).isDisabled(), `${tag} 发话框：断网时加附件按钮禁用`).toBe(true);
  expect.soft(await page.getByTestId("composer-send-button").isDisabled(), `${tag} 发话框：断网时发送键禁用`).toBe(true);
  expect.soft(await page.getByTestId("composer-lock-banner").count(), `${tag} 发话框：整站断网不显示锁住条`).toBe(0);
  await goOnline(page, proxy);
  await expect.poll(() => page.getByTestId("composer-textarea").isDisabled(), {
    message: `${tag} 发话框：连回来后输入框恢复可用`, timeout: 5_000,
  }).toBe(false);
}

it.each([
  { width: 390, height: 844 },
  { width: 360, height: 740 },
].flatMap((viewport) => LOCALES.map((locale) => ({ ...viewport, locale }))))("#574 验收 4（U16 细横幅）$width px 宽（$locale）：断网细横幅位于页头下方不挡列表与内容、无横向滚动、中英走词典且断网时发话框禁用", async ({ width, height, locale }) => {
  await withOfflineBoard(async ({ proxy, openBoard }) => {
    const tag = `${String(width)}px ${locale}`;
    const page = await openBoard({ viewport: { width, height }, locale });
    await checkList(page, proxy, locale, tag);
    await checkComposer(page, proxy, locale, tag);
    await expect.poll(() => readOfflineNotices(page), { message: `${tag} 发话框：连回来后断网细横幅消失`, timeout: 10_000 }).toEqual([]);
    await page.context().close();
  });
});
