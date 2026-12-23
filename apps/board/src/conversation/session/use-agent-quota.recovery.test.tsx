// @vitest-environment happy-dom
// 验收：账号额度没查到、没取到以后，打开详情、收到新用量、切回前台都重新取一次，好了页面自己变回来；不会一直取。
// 真的对话页，假的额度接口和假的钟，数得出取了几次。
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  quotaMatched, quotaUnavailable, renderQuotaPage, settle, type QuotaAnswer, type QuotaPage,
} from "../../testing/unknown-reason/account-quota-page-test-fixture.tsx";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const FROM_POOL = quotaUnavailable("timeout", { source: "account_pool" });
const TROUBLES: readonly { readonly trouble: string; readonly answer: QuotaAnswer }[] = [
  { trouble: "带标签的查了失败（account_pool）", answer: FROM_POOL },
  { trouble: "第一次就连不上", answer: "offline" },
  { trouble: "第一次就返回错误", answer: 500 },
];

/** 这件事做完，正好多取了几次。 */
async function asksDuring(page: QuotaPage, action: () => Promise<void>): Promise<number> {
  const before = page.asks();
  await action();
  return page.asks() - before;
}

it.each(TROUBLES)("[恢复][页面] $trouble，后来好了：打开详情就变回来，只多取一次", async ({ answer }) => {
  const page = await renderQuotaPage(answer);
  page.answer(quotaMatched(42));
  expect(await asksDuring(page, page.openDetails)).toBe(1);
  expect(page.quotaText()).toContain("42%");
  expect(page.quotaText()).not.toContain("查不到");
});

it.each(TROUBLES)("[恢复][页面] $trouble，后来好了：收到这段对话的新用量就变回来，只多取一次", async ({ answer }) => {
  const page = await renderQuotaPage(answer);
  await page.openDetails();
  page.answer(quotaMatched(42));
  expect(await asksDuring(page, page.reportUsage)).toBe(1);
  expect(page.quotaText()).toContain("42%");
});

it.each(TROUBLES)("[照旧][恢复][页面] $trouble，后来好了：切回前台就变回来", async ({ answer }) => {
  const page = await renderQuotaPage(answer);
  await page.openDetails();
  page.answer(quotaMatched(42));
  expect(await asksDuring(page, page.returnToForeground)).toBe(1);
  expect(page.quotaText()).toContain("42%");
});

it("[恢复][页面] 手上有旧结果、上次没取到：打开详情重新取，换成新的", async () => {
  const page = await renderQuotaPage(quotaMatched(42));
  page.answer("offline");
  await page.returnToForeground();
  page.answer(quotaMatched(58));
  expect(await asksDuring(page, page.openDetails)).toBe(1);
  expect(page.quotaText()).toContain("58%");
});

it("[恢复][页面] 好了以后不再跟着取：查到了账号池的，再开详情、再来新用量都不取", async () => {
  const page = await renderQuotaPage(FROM_POOL);
  page.answer(quotaMatched(42));
  await page.openDetails();
  expect(page.quotaText()).toContain("42%");
  await page.closeDetails();
  expect(await asksDuring(page, page.openDetails)).toBe(0);
  expect(await asksDuring(page, page.reportUsage)).toBe(0);
});

it.each(TROUBLES)("[照旧][页面] $trouble，一直没好：放着十分钟也不自己去取", async ({ answer }) => {
  const page = await renderQuotaPage(answer);
  await page.openDetails();
  expect(await asksDuring(page, () => settle(10 * 60_000))).toBe(0);
});

it("[页面] 一直没好：每打开一次详情只取一次", async () => {
  const page = await renderQuotaPage(FROM_POOL);
  const perOpen: number[] = [];
  for (let round = 0; round < 3; round += 1) {
    perOpen.push(await asksDuring(page, page.openDetails));
    await page.closeDetails();
  }
  expect(perOpen).toEqual([1, 1, 1]);
});
