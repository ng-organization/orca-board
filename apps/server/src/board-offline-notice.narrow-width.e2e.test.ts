import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import type { OfflineProxy } from "./board-offline-proxy-test-fixture.ts";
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

// #574 验收标准第 4 条：390px、360px 宽，中英两种语言，掐断事件流出现离线提示时——
// - 列表（没选 AI 时 project-list 里的每一行）：提示的框不压到任何一行，每行正中点下去点到的是这一行，每行的打开按钮点得动；
// - 发话框（打开一个 AI 后的 composer-textarea、composer-send-button）：同上，输入框点得动；
// - 整页没有横向滚动，提示整个在屏幕宽度以内；提示的字走两份词典：中文提示里有汉字，英文提示里一个汉字也没有，两种都写着 Tailscale。
const HAN = /\p{Script=Han}/u;
const LOCALES = ["zh-CN", "en"] as const;
const LIST_ROWS = '[data-testid="project-list"] [role="treeitem"]';
const COMPOSER_PARTS = '[data-testid="composer-textarea"], [data-testid="composer-send-button"]';

async function showNotice(page: Page, proxy: OfflineProxy, stage: string): Promise<void> {
  await goOffline(page, proxy, 2);
  await expect.poll(async () => (await readOfflineNotices(page)).length, {
    message: `${stage}：断开 2 分钟后页面上出现离线提示（看得见的 role=status，字里有 Tailscale）`, timeout: 5_000,
  }).toBeGreaterThan(0);
  await page.clock.resume();
}

async function expectNotBlocking(page: Page, selector: string, expectedCount: number, stage: string): Promise<void> {
  const coverage = await readCoverage(page, selector);
  expect.soft(coverage.checked, `${stage}：量到的东西个数`).toBe(expectedCount);
  expect.soft(coverage.problems, `${stage}：离线提示不压、不挡`).toEqual([]);
  expect.soft(await horizontalOverflow(page), `${stage}：整页没有横向滚动`).toBeLessThanOrEqual(1);
  const width = page.viewportSize()?.width ?? 0;
  for (const notice of await readOfflineNotices(page)) {
    expect.soft(notice.box.left, `${stage}：提示左沿在屏幕里`).toBeGreaterThanOrEqual(-0.5);
    expect.soft(notice.box.right, `${stage}：提示右沿在屏幕里`).toBeLessThanOrEqual(width + 0.5);
  }
}

async function expectDictionary(page: Page, locale: (typeof LOCALES)[number], stage: string): Promise<void> {
  const text = await readNoticeText(page);
  expect.soft(text, `${stage}：提示里有检查 Tailscale 的话`).toContain("Tailscale");
  expect.soft(HAN.test(text), `${stage}：提示照界面语言走词典（中文界面有汉字、英文界面没有汉字；实际：${text}）`).toBe(locale === "zh-CN");
}

async function checkList(page: Page, proxy: OfflineProxy, locale: (typeof LOCALES)[number], tag: string): Promise<void> {
  await showNotice(page, proxy, `${tag} 列表`);
  await expectDictionary(page, locale, `${tag} 列表`);
  await expectNotBlocking(page, LIST_ROWS, STARTING_TERMINALS.length, `${tag} 列表`);
  for (const id of STARTING_TERMINALS) {
    await page.getByTestId("project-list").getByTestId(`agent-open-${id}`).click({ trial: true, timeout: 2_000 });
  }
  await goOnline(page, proxy);
  await expect.poll(() => readOfflineNotices(page), { message: `${tag} 列表：连回来后离线提示消失`, timeout: 10_000 }).toEqual([]);
}

async function checkComposer(page: Page, proxy: OfflineProxy, locale: (typeof LOCALES)[number], tag: string): Promise<void> {
  await openAi(page, STARTING_TERMINALS[0]);
  await showNotice(page, proxy, `${tag} 发话框`);
  await expectDictionary(page, locale, `${tag} 发话框`);
  await expectNotBlocking(page, COMPOSER_PARTS, 2, `${tag} 发话框`);
  await page.getByTestId("composer-textarea").click({ trial: true, timeout: 2_000 });
  await goOnline(page, proxy);
}

it.each([
  { width: 390, height: 844 },
  { width: 360, height: 740 },
])("#574 验收 4 $width px 宽（中、英）：离线提示不挡发话框和列表，没有横向滚动，提示走两份词典", async (viewport) => {
  await withOfflineBoard(async ({ proxy, openBoard }) => {
    for (const locale of LOCALES) {
      const tag = `${String(viewport.width)}px ${locale}`;
      const page = await openBoard({ viewport, locale });
      await checkList(page, proxy, locale, tag);
      await checkComposer(page, proxy, locale, tag);
      await expect.poll(() => readOfflineNotices(page), { message: `${tag} 发话框：连回来后离线提示消失`, timeout: 10_000 }).toEqual([]);
      await page.context().close();
    }
  });
});
