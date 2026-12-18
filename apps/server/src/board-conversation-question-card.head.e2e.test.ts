import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { expect, it } from "vitest";
import { measureCardHead, type CardHead, type CardUnderTest } from "./board-conversation-question-card-test-fixture.ts";
import {
  ALPHA,
  BETA,
  LOGIN,
  LOGIN_QUESTION_ID,
  issueHookToken,
  openConversation,
  withQuestionsBoard,
  type BoardLocale,
  type FixtureAi,
} from "./board-conversation-questions-test-fixture.ts";
import { registerSeg5Question } from "./board-seg5-test-fixture.ts";

// #432 验收标准 4（卡头），按 #645 U8 同步：批准已迁入底部无卡头批准区，对话流问题卡片保留提问（ask_user）与去登录（login）。
// 卡头 = 卡里装着等待时长、又不含卡身（选项、登录提示）的最大那个框。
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

function cardsOf(alphaAskId: string, betaAskId: string): readonly CardInConversation[] {
  const card = (ai: FixtureAi, id: string, bodyTestId: string): CardInConversation => ({
    ai, card: { id, agentName: ai.name, machine: LOCAL_MACHINE_CODE, bodyTestId },
  });
  return [
    card(ALPHA, alphaAskId, `ask-option-${alphaAskId}-0-0`),
    card(BETA, betaAskId, `ask-option-${betaAskId}-0-0`),
    card(LOGIN, LOGIN_QUESTION_ID, `question-login-notice-${LOGIN_QUESTION_ID}`),
  ];
}

it.each(["zh-CN", "en"] as const)(
  "#432 验收标准 4（卡头，按 #645 U8 同步）：对话页里提问与去登录卡片，卡头元素同一行、有 AI 名和电脑、等待时长靠右不超过卡头右内边距（%s）",
  async (locale) => {
    let alphaAskId = "";
    let betaAskId = "";
    await withQuestionsBoard(locale, async (server) => {
      alphaAskId = await registerSeg5Question(server, issueHookToken(server, ALPHA), {
        source: "hook", kind: "ask_user",
        askUser: { items: [{ question: "Run the style probe?", multiSelect: false, allowFreeText: true, options: [{ label: "Yes" }, { label: "Skip" }] }] },
      });
      betaAskId = await registerSeg5Question(server, issueHookToken(server, BETA), {
        source: "hook", kind: "ask_user",
        askUser: { items: [{ question: "Which rollout plan should we take?", multiSelect: false, allowFreeText: false, options: [{ label: "Ship behind a flag" }, { label: "Wait a week" }] }] },
      });
    }, async ({ page }) => {
      for (const { ai, card } of cardsOf(alphaAskId, betaAskId)) {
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
