import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import {
  goOffline,
  goOnline,
  readOfflineNotices,
  settleRendering,
  visibleTerminalIds,
  withOfflineBoard,
} from "./board-offline-notice-test-fixture.ts";
import type { OfflineProxy } from "./board-offline-proxy-test-fixture.ts";

// #574 验收标准第 3 条（1280×800，中文）：收到 401 时不显示断网横幅。
// 先确认同一个页面断开时确实会出断网细横幅，再验证收到 401 后清掉 AI 列表回配对页，且时钟再拨 10 分钟也不出断网横幅。
const WIDE = { width: 1280, height: 800 } as const;

async function expectNoNoticeAfter401(page: Page, proxy: OfflineProxy, stage: string): Promise<void> {
  await expect.poll(() => proxy.unauthorizedEventReplies(), { message: `${stage}：后台对事件流回了 401`, timeout: 10_000 }).toBeGreaterThan(0);
  await expect.poll(() => visibleTerminalIds(page), { message: `${stage}：看板处理了 401（AI 列表被清掉）`, timeout: 5_000 }).toEqual([]);
  await expect.poll(() => readOfflineNotices(page), { message: `${stage}：收到 401 后没有断网横幅`, timeout: 5_000 }).toEqual([]);
  await page.clock.fastForward(10 * 60_000);
  await settleRendering(page);
  expect(await readOfflineNotices(page), `${stage}：收到 401 后时钟拨过 10 分钟，也不出断网横幅`).toEqual([]);
}

it("#574 验收 3 离线中凭证被作废、后台回来时收到 401：离线提示消失且不再出现", async () => {
  await withOfflineBoard(async ({ proxy, openBoard }) => {
    const page = await openBoard({ viewport: WIDE, locale: "zh-CN" });
    await goOffline(page, proxy, 3);
    await expect.poll(async () => (await readOfflineNotices(page)).length, {
      message: "对照：断开 3 分钟时页面上有断网细横幅", timeout: 5_000,
    }).toBeGreaterThan(0);

    proxy.rejectCredential();
    await goOnline(page, proxy);
    await expectNoNoticeAfter401(page, proxy, "后台回来时收到 401");
  });
});

it("#574 验收 3 连着时凭证被作废、事件流断开重连收到 401：不显示离线提示", async () => {
  await withOfflineBoard(async ({ proxy, openBoard }) => {
    const page = await openBoard({ viewport: WIDE, locale: "zh-CN" });
    await goOffline(page, proxy, 3);
    await expect.poll(async () => (await readOfflineNotices(page)).length, {
      message: "对照：断开 3 分钟时页面上有断网细横幅", timeout: 5_000,
    }).toBeGreaterThan(0);
    await goOnline(page, proxy);
    await expect.poll(() => readOfflineNotices(page), { message: "对照：连回来后断网细横幅消失", timeout: 10_000 }).toEqual([]);

    proxy.rejectCredential();
    proxy.dropEvents();
    await expectNoNoticeAfter401(page, proxy, "事件流断开重连时收到 401");
  });
});
