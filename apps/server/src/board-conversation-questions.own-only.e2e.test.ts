import type { Locator } from "playwright-core";
import { expect, it } from "vitest";
import {
  ALPHA,
  BETA,
  LOGIN,
  LOGIN_QUESTION_ID,
  MANUAL,
  MANUAL_QUESTION_ID,
  MANUAL_SCREEN_MARK,
  QUIET,
  issueHookToken,
  openConversation,
  withQuestionsBoard,
} from "./board-conversation-questions-test-fixture.ts";
import { registerSeg5Question } from "./board-seg5-test-fixture.ts";

// #430 验收标准 4（只显示自己的）、5（网页答不了的）。
// 对话里的问题区用 data-testid="conversation-questions"：放在对话页（conversation-view）里，装着这个 AI 的题；
// 这个 AI 没有题时整块不出现。

const ANSWER_CONTROLS =
  '[data-testid^="question-allow"], [data-testid^="question-deny"], [data-testid^="ask-option-"], [data-testid^="question-submit-ask-"]';

async function questionCardIds(view: Locator): Promise<readonly string[]> {
  const cards = await view.locator('[data-testid^="question-card-"]').all();
  const ids = await Promise.all(cards.map((card) => card.getAttribute("data-testid")));
  return ids.map((id) => (id ?? "").slice("question-card-".length)).sort();
}

it("#430 验收标准 4（只显示自己的）：甲的对话只有甲的题、乙的对话只有乙的题；没有题的 AI 对话里没有问题区", async () => {
  let alphaId = "";
  let betaId = "";
  await withQuestionsBoard("zh-CN", async (server) => {
    alphaId = await registerSeg5Question(server, issueHookToken(server, ALPHA), {
      source: "hook",
      kind: "approval",
      approval: { toolName: "Bash", summary: "Alpha only", command: "echo ALPHA_ONLY_430", inputPreview: null, suggestions: [] },
    });
    betaId = await registerSeg5Question(server, issueHookToken(server, BETA), {
      source: "hook",
      kind: "ask_user",
      askUser: { items: [{ question: "Beta only?", multiSelect: false, allowFreeText: false, options: [{ label: "Yes" }, { label: "No" }] }] },
    });
  }, async ({ page }) => {
    const alphaView = await openConversation(page, ALPHA);
    await alphaView.getByTestId("conversation-questions").getByTestId(`question-card-${alphaId}`).waitFor({ state: "visible" });
    expect(await questionCardIds(alphaView), "甲的对话里只有甲的题（没有乙的、也没有别的 AI 的）").toEqual([alphaId]);

    const betaView = await openConversation(page, BETA);
    await betaView.getByTestId("conversation-questions").getByTestId(`question-card-${betaId}`).waitFor({ state: "visible" });
    expect(await questionCardIds(betaView), "乙的对话里只有乙的题（没有甲的、也没有别的 AI 的）").toEqual([betaId]);

    const quietView = await openConversation(page, QUIET);
    expect(await quietView.getByTestId("conversation-questions").count(), "没有题的 AI，对话里没有问题区").toBe(0);
    expect(await questionCardIds(quietView), "没有题的 AI，对话里没有题").toEqual([]);
  });
});

it("#430 验收标准 5（网页答不了的）：没装钩子的 AI 对话里显示回终端答的提示和终端画面、要登录的显示去电脑登录的提示，都没有允许、拒绝或选项可以点", async () => {
  await withQuestionsBoard("zh-CN", () => Promise.resolve(), async ({ page }) => {
    const manualView = await openConversation(page, MANUAL);
    const manualCard = manualView.getByTestId("conversation-questions").getByTestId(`question-card-${MANUAL_QUESTION_ID}`);
    await manualCard.waitFor({ state: "visible" });
    expect(await manualCard.getByText("这个 AI 未挂载单次钩子，请回到对应终端直接批准或回答。").isVisible(), "显示回终端答的提示").toBe(true);
    expect(await manualCard.getByText(MANUAL_SCREEN_MARK).isVisible(), "显示终端画面").toBe(true);
    expect(await manualCard.locator(ANSWER_CONTROLS).count(), "没有允许、拒绝或选项可以点").toBe(0);

    const loginView = await openConversation(page, LOGIN);
    const loginCard = loginView.getByTestId("conversation-questions").getByTestId(`question-card-${LOGIN_QUESTION_ID}`);
    await loginCard.waitFor({ state: "visible" });
    expect(
      await loginCard.getByText("这个 AI 正在等登录，请回到电脑 m1 的终端完成登录。看板不会代输密码，也不转发登录链接。").isVisible(),
      "显示回电脑终端登录的提示（照集中答页现在的）",
    ).toBe(true);
    expect(await loginCard.locator(ANSWER_CONTROLS).count(), "没有允许、拒绝或选项可以点").toBe(0);
  });
});
