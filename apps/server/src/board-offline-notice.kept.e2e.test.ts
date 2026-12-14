import { expect, it } from "vitest";
import {
  AI_LINE,
  OWNER_LINE,
  STARTING_TERMINALS,
  advanceOffline,
  goOffline,
  mentionsNumber,
  openAi,
  readNoticeText,
  readOfflineNotices,
  visibleTerminalIds,
  withOfflineBoard,
} from "./board-offline-notice-test-fixture.ts";

// #574 验收标准第 1 条（1280×800，中文）：掐断事件流后，左栏 AI 列表和打开着的对话都还在；出现离线提示，
// 写着离线多久，可控时钟往后拨时跟着变；提示里有检查 Tailscale 的话。
// 离线提示 = 看得见的 role="status" 元素、字里有「Tailscale」（见夹具说明）。离线多久只认数字：
// 断开 7 分钟时提示里有单独的「7」，42 分钟时有单独的「42」，不管写成「7 分钟」「7 min」还是「00:07」。
const WIDE = { width: 1280, height: 800 } as const;

it("#574 验收 1 断开后 AI 列表和打开的对话还在，出现写着离线多久（随时钟更新）并提示检查 Tailscale 的离线提示", async () => {
  await withOfflineBoard(async ({ proxy, openBoard }) => {
    const page = await openBoard({ viewport: WIDE, locale: "zh-CN" });
    await openAi(page, "m1:t1");
    const conversation = page.getByTestId("conversation-view");
    expect(await visibleTerminalIds(page), "断开前：左栏列出 3 个 AI").toEqual([...STARTING_TERMINALS]);
    expect(await readOfflineNotices(page), "连着的时候没有离线提示").toEqual([]);

    const cutAt = await goOffline(page, proxy, 7);
    await expect.poll(async () => (await readOfflineNotices(page)).length, {
      message: "断开 7 分钟：页面上出现离线提示（看得见的 role=status，字里有 Tailscale）", timeout: 5_000,
    }).toBeGreaterThan(0);
    await expect.poll(async () => mentionsNumber(await readNoticeText(page), 7), {
      message: "断开 7 分钟：离线提示写着离线 7（分钟）", timeout: 5_000,
    }).toBe(true);
    const atSeven = await readNoticeText(page);
    expect(atSeven, "离线提示写的是「离线」").toContain("离线");
    expect(atSeven, "离线提示里有检查 Tailscale 的话").toContain("Tailscale");
    expect(await visibleTerminalIds(page), "断开 7 分钟：左栏 3 个 AI 都还在").toEqual([...STARTING_TERMINALS]);
    expect(await conversation.getByText(OWNER_LINE).isVisible(), "断开 7 分钟：对话里主人的话还在").toBe(true);
    expect(await conversation.getByText(AI_LINE).isVisible(), "断开 7 分钟：对话里 AI 的话还在").toBe(true);

    await advanceOffline(page, cutAt, 42);
    await expect.poll(async () => mentionsNumber(await readNoticeText(page), 42), {
      message: `时钟拨到断开 42 分钟：离线提示跟着变成离线 42（分钟）（7 分钟时是「${atSeven}」）`, timeout: 5_000,
    }).toBe(true);
    expect(await readNoticeText(page), "42 分钟时提示里仍有检查 Tailscale 的话").toContain("Tailscale");
    expect(await visibleTerminalIds(page), "断开 42 分钟：左栏 3 个 AI 都还在").toEqual([...STARTING_TERMINALS]);
    expect(await conversation.getByText(OWNER_LINE).isVisible(), "断开 42 分钟：对话里主人的话还在").toBe(true);
    expect(await conversation.getByText(AI_LINE).isVisible(), "断开 42 分钟：对话里 AI 的话还在").toBe(true);
  });
});
