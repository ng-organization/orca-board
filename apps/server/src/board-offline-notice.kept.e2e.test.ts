import { expect, it } from "vitest";
import {
  AI_LINE,
  OWNER_LINE,
  STARTING_TERMINALS,
  advanceOffline,
  goOffline,
  openAi,
  readNoticeText,
  readOfflineNotices,
  visibleTerminalIds,
  withOfflineBoard,
} from "./board-offline-notice-test-fixture.ts";
import { boxOf } from "./board-shell-test-fixture.ts";

// #574 / #653（U16 改写，1280×800，中文）：掐断事件流后，左栏 AI 列表和打开着的对话都还在；
// 对话页页头正下方出现「连接已断开，正在重连…」细横幅，底部发话框置灰禁用且不出现锁住说明条。
const WIDE = { width: 1280, height: 800 } as const;
const OFFLINE_NOTICE_ZH = "连接已断开，正在重连…";

it("#574 验收 1（U16 细横幅）：断开后 AI 列表和打开的对话还在，页头下方显示重连细横幅且底部输入框置灰禁用", async () => {
  await withOfflineBoard(async ({ proxy, openBoard }) => {
    const page = await openBoard({ viewport: WIDE, locale: "zh-CN" });
    await openAi(page, "m1:t1");
    const conversation = page.getByTestId("conversation-view");
    expect(await visibleTerminalIds(page), "断开前：左栏列出 3 个 AI").toEqual([...STARTING_TERMINALS]);
    expect(await readOfflineNotices(page), "连着的时候没有断网横幅").toEqual([]);
    expect(await page.getByTestId("composer-textarea").isDisabled(), "连着的时候输入框可用").toBe(false);

    const cutAt = await goOffline(page, proxy, 7);
    await expect.poll(async () => (await readOfflineNotices(page)).length, {
      message: "断开 7 分钟：页面上出现断网细横幅", timeout: 5_000,
    }).toBe(1);
    const notices = await readOfflineNotices(page);
    const headerBox = await boxOf(conversation.locator("header").first());
    const scrollBox = await boxOf(page.getByTestId("conversation-scroll"));
    expect(await readNoticeText(page), "断网细横幅文案").toBe(OFFLINE_NOTICE_ZH);
    expect(notices[0]?.box.top ?? 0, "断网细横幅位于对话页头下方").toBeGreaterThanOrEqual(headerBox.bottom - 1);
    expect(notices[0]?.box.bottom ?? 0, "断网细横幅位于消息滚动区上方").toBeLessThanOrEqual(scrollBox.top + 2);
    expect(await visibleTerminalIds(page), "断开 7 分钟：左栏 3 个 AI 都还在").toEqual([...STARTING_TERMINALS]);
    expect(await conversation.getByText(OWNER_LINE).isVisible(), "断开 7 分钟：对话里主人的话还在").toBe(true);
    expect(await conversation.getByText(AI_LINE).isVisible(), "断开 7 分钟：对话里 AI 的话还在").toBe(true);
    expect(await page.getByTestId("composer-textarea").isDisabled(), "断开时输入框置灰禁用").toBe(true);
    expect(await page.getByTestId("message-composer").locator(".composer-capsule").getByRole("button", { name: /加附件|add attachment/iu }).isDisabled(), "断开时加附件按钮禁用").toBe(true);
    expect(await page.getByTestId("composer-send-button").isDisabled(), "断开时发送键禁用").toBe(true);
    expect(await page.getByTestId("composer-lock-banner").count(), "整站断网不出锁住说明条").toBe(0);

    await advanceOffline(page, cutAt, 42);
    expect(await readNoticeText(page), "42 分钟时细横幅保持重连提示").toBe(OFFLINE_NOTICE_ZH);
    expect(await visibleTerminalIds(page), "断开 42 分钟：左栏 3 个 AI 都还在").toEqual([...STARTING_TERMINALS]);
    expect(await conversation.getByText(OWNER_LINE).isVisible(), "断开 42 分钟：对话里主人的话还在").toBe(true);
    expect(await conversation.getByText(AI_LINE).isVisible(), "断开 42 分钟：对话里 AI 的话还在").toBe(true);
    expect(await page.getByTestId("composer-textarea").isDisabled(), "42 分钟时输入框仍禁用").toBe(true);
  });
});
