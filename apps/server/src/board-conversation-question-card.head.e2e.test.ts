import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { expect, it } from "vitest";
import { measureCardHead, type CardHead, type CardUnderTest } from "./board-conversation-question-card-test-fixture.ts";
import {
  LOGIN,
  LOGIN_QUESTION_ID,
  openConversation,
  withQuestionsBoard,
  type BoardLocale,
  type FixtureAi,
} from "./board-conversation-questions-test-fixture.ts";

// #432 验收标准 4（卡头），按 #645 U8 / #646 U9 同步：
// 批准与选择题均已迁入底部无卡头面板，对话流问题卡片仅保留去登录（login）。
// 卡头 = 卡里装着等待时长、又不含卡身（登录提示）的最大那个框。
// 「同一行」按「卡头里每样东西都落在同一条横带上」判：最低的上沿仍高于最高的下沿。
const EDGE_TOLERANCE_PX = 0.5;
/** Every waiting time the board prints (dictionary `board.duration_*`). */
const WAITING_TIME: Readonly<Record<BoardLocale, RegExp>> = {
  "zh-CN": /不到 1 分钟|\d+ 天(?: \d+ 小时)?|\d+ 小时(?: \d+ 分钟)?|\d+ 分钟/u,
  en: /< 1m|\d+d(?: \d+h)?|\d+h(?: \d+m)?|\d+m\b/u,
};

interface CardInConversation {
  readonly ai: FixtureAi;
  readonly card: CardUnderTest;
}

function describeItems(head: CardHead): string {
  return head.items.map((item) => `${item.what}@${item.top.toFixed(1)}–${item.bottom.toFixed(1)}`).join("，");
}

function loginCards(): readonly CardInConversation[] {
  return [
    {
      ai: LOGIN,
      card: {
        id: LOGIN_QUESTION_ID,
        agentName: LOGIN.name,
        machine: LOCAL_MACHINE_CODE,
        bodyTestId: `question-login-notice-${LOGIN_QUESTION_ID}`,
      },
    },
  ];
}

it.each(["zh-CN", "en"] as const)(
  "#432 验收标准 4（卡头，按 #645 U8 / #646 U9 同步）：对话页里去登录卡片，卡头元素同一行、有 AI 名和电脑、等待时长靠右不超过卡头右内边距（%s）",
  async (locale) => {
    await withQuestionsBoard(locale, () => Promise.resolve(), async ({ page }) => {
      for (const { ai, card } of loginCards()) {
        const view = await openConversation(page, ai);
        await view.getByTestId(`question-card-${card.id}`).waitFor({ state: "visible" });
        await page.mouse.move(1279, 799);
        const head = await measureCardHead(page, card, WAITING_TIME[locale]);
        const where = `${locale} ${ai.name} 对话里的卡 ${card.id}`;
        expect(head.text, `${where}：卡头里有 AI 名`).toContain(card.agentName);
        expect(head.text, `${where}：卡头里有电脑`).toContain(card.machine);

        const lowestTop = Math.max(...head.items.map((item) => item.top));
        const highestBottom = Math.min(...head.items.map((item) => item.bottom));
        expect(lowestTop, `${where}：卡头里的元素在同一行（${describeItems(head)}）`).toBeLessThan(highestBottom);

        const gap = head.headRight - head.headBorderRight - head.waitingTimeRight;
        expect(gap, `${where}：等待时长没有伸出卡头`).toBeGreaterThanOrEqual(-EDGE_TOLERANCE_PX);
        expect(gap, `${where}：等待时长右沿到卡头右沿 ${gap.toFixed(1)}px，不超过卡头右内边距 ${String(head.headPaddingRight)}px`)
          .toBeLessThanOrEqual(head.headPaddingRight + EDGE_TOLERANCE_PX);
      }
    });
  },
);
