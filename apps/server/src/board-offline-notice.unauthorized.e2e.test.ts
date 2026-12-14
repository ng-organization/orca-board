import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import type { OfflineProxy } from "./board-offline-proxy-test-fixture.ts";
import {
  goOffline,
  goOnline,
  readOfflineNotices,
  settleRendering,
  visibleTerminalIds,
  withOfflineBoard,
} from "./board-offline-notice-test-fixture.ts";

// #574 验收标准第 3 条（1280×800，中文）：收到 401 时不显示离线提示。只测看板这边：代理让后台收到一个它没发过的凭证，
// 由真的后台回 401（效果等于后台把看板的凭证作废了）。先确认同一个页面断开时确实会出离线提示（不然「没出提示」说明不了什么），
// 再看收到 401 之后：AI 列表被清掉（ADR 0014：401 时清掉内容、回配对页，用来判断看板已经处理完 401），
// 此时没有离线提示，时钟再往后拨 10 分钟也不出。分两种：离线时凭证被作废、后台回来时才收到 401；连着时凭证被作废、事件流一断重连就收到 401。
const WIDE = { width: 1280, height: 800 } as const;

async function expectNoNoticeAfter401(page: Page, proxy: OfflineProxy, stage: string): Promise<void> {
  await expect.poll(() => proxy.unauthorizedEventReplies(), { message: `${stage}：后台对事件流回了 401`, timeout: 10_000 }).toBeGreaterThan(0);
  await expect.poll(() => visibleTerminalIds(page), { message: `${stage}：看板处理了 401（AI 列表被清掉）`, timeout: 5_000 }).toEqual([]);
  await expect.poll(() => readOfflineNotices(page), { message: `${stage}：收到 401 后没有离线提示`, timeout: 5_000 }).toEqual([]);
  await page.clock.fastForward(10 * 60_000);
  await settleRendering(page);
  expect(await readOfflineNotices(page), `${stage}：收到 401 后时钟拨过 10 分钟，也不出离线提示`).toEqual([]);
}

it("#574 验收 3 离线中凭证被作废、后台回来时收到 401：离线提示消失且不再出现", async () => {
  await withOfflineBoard(async ({ proxy, openBoard }) => {
    const page = await openBoard({ viewport: WIDE, locale: "zh-CN" });
    await goOffline(page, proxy, 3);
    await expect.poll(async () => (await readOfflineNotices(page)).length, {
      message: "对照：断开 3 分钟时页面上有离线提示（看得见的 role=status，字里有 Tailscale）", timeout: 5_000,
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
      message: "对照：断开 3 分钟时页面上有离线提示（看得见的 role=status，字里有 Tailscale）", timeout: 5_000,
    }).toBeGreaterThan(0);
    await goOnline(page, proxy);
    await expect.poll(() => readOfflineNotices(page), { message: "对照：连回来后离线提示消失", timeout: 10_000 }).toEqual([]);

    proxy.rejectCredential();
    proxy.dropEvents();
    await expectNoNoticeAfter401(page, proxy, "事件流断开重连时收到 401");
  });
});
