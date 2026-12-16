import { expect, it } from "vitest";
import { readDeliveryStates, readTokens, readVisibleMessageTexts } from "./board-conversation-style-measure-test-fixture.ts";
import { WIDE, withConversationBoard, type BoardLocale } from "./board-conversation-style-test-fixture.ts";

// #400 验收标准第 4、5 条：角色名只给读屏；送达状态挪到气泡外正下方，只有最后一条你的消息用强调色。
const ROLE_NAMES: Readonly<Record<BoardLocale, { readonly owner: string; readonly assistant: string }>> = {
  "zh-CN": { owner: "你", assistant: "AI" },
  en: { owner: "You", assistant: "AI" },
};
const FIRST_SENT = "please clear the stale cache directory first and then rerun the nightly build with the same flags as before.";
const LAST_SENT = "after the rerun, attach the full build log here so the morning review can compare both runs side by side.";

it("#400 第 4 条 角色名：中英文下，你的话和 AI 的回复里都看不到「你」「AI」（You、AI）字样", async () => {
  await withConversationBoard({ size: WIDE, locales: ["zh-CN", "en"] }, async ({ page }, locale) => {
    const names = ROLE_NAMES[locale];
    const messages = await readVisibleMessageTexts(page);
    expect(messages.filter((m) => m.speaker === "owner").length, "会话里你的话条数").toBe(2);
    expect(messages.filter((m) => m.speaker === "assistant").length, "会话里 AI 回复条数").toBe(11);
    const showing = messages.filter((m) => m.visibleText.includes(names.owner) || m.visibleText.includes(names.assistant));
    expect(showing.map((m) => `${m.id}: ${m.visibleText.slice(0, 60)}`), `${locale} 下看得到角色名的消息`).toEqual([]);
  });
});

it("#400 第 4 条 角色名：中英文下，读屏能读到每条消息是谁说的（防改坏）", async () => {
  await withConversationBoard({ size: WIDE, locales: ["zh-CN", "en"] }, async ({ page }, locale) => {
    const names = ROLE_NAMES[locale];
    const view = page.getByTestId("conversation-view");
    const read = async (prefix: string): Promise<string[]> =>
      Promise.all((await view.locator(`[data-testid^="${prefix}"]`).all()).map(async (block) => block.ariaSnapshot()));
    const owners = await read("block-owner-");
    const replies = await read("block-assistant-");
    expect(owners.length, "会话里你的话条数").toBe(2);
    expect(replies.length, "会话里 AI 回复条数").toBe(11);
    expect(owners.filter((s) => !s.includes(names.owner) || s.includes(names.assistant)), `${locale} 下读屏读不出「${names.owner}」的你的话`).toEqual([]);
    expect(replies.filter((s) => !s.includes(names.assistant) || s.includes(names.owner)), `${locale} 下读屏读不出「${names.assistant}」的 AI 回复`).toEqual([]);
  });
});

it("#400 第 5 条 元信息：送达状态在气泡外正下方、背景透明；最后一条你的消息的送达状态是强调色，更早的是 --color-text-muted", async () => {
  await withConversationBoard({ size: WIDE }, async ({ page, sendOwnerMessage }) => {
    const badges = page.getByTestId("conversation-view").locator('[data-testid^="delivery-badge-"]');
    await sendOwnerMessage(FIRST_SENT);
    await expect.poll(async () => badges.count(), { message: "第一条发出的话显示送达状态", timeout: 5_000 }).toBe(1);
    await sendOwnerMessage(LAST_SENT);
    const readShown = async (): Promise<boolean[]> => (await badges.allTextContents()).map((text) => text.includes("已读"));
    await expect.poll(readShown, { message: "两条发出的话都显示「已读」", timeout: 5_000 }).toEqual([true, true]);
    const tokens = await readTokens(page, ["--color-accent", "--color-accent-strong", "--color-text-muted"], []);
    const states = await readDeliveryStates(page);
    expect(states.length, "送达状态条数").toBe(2);
    for (const state of states) {
      const bubble = state.bubble;
      if (bubble === null) throw new Error(`${state.id}：这条你的话没有气泡（消息文字外面没有任何带底色的元素）`);
      expect(state.insideBubble, `${state.id} 送达状态在气泡里面`).toBe(false);
      expect(state.badge.top, `${state.id} 送达状态上沿不高于气泡下沿 ${String(bubble.bottom)}`).toBeGreaterThanOrEqual(bubble.bottom - 0.5);
      expect(state.badge.top - bubble.bottom, `${state.id} 送达状态紧贴气泡下方（间隔不超过它自己一行高 ${String(state.badge.height)}px）`).toBeLessThanOrEqual(state.badge.height);
      expect(state.badge.left, `${state.id} 送达状态左沿不出气泡左沿 ${String(bubble.left)}`).toBeGreaterThanOrEqual(bubble.left - 2);
      expect(state.badge.right, `${state.id} 送达状态右沿不出气泡右沿 ${String(bubble.right)}`).toBeLessThanOrEqual(bubble.right + 2);
      expect(state.badge.bottom, `${state.id} 送达状态在下一个消息块之上`).toBeLessThanOrEqual((state.nextBlockTop ?? Infinity) + 0.5);
      expect(state.painted, `${state.id} 送达状态及其外层带底色的元素`).toEqual([]);
    }
    const [earlier, last] = states;
    expect(earlier?.color, "更早那条你的消息的送达状态字色 = --color-text-muted").toBe(tokens["--color-text-muted"]);
    expect([tokens["--color-accent"], tokens["--color-accent-strong"]], "最后一条你的消息的送达状态字色 = 强调色（--color-accent 或 --color-accent-strong）").toContain(last?.color);
  });
});
