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

// #430 验收标准 4（只显示自己的）、5（网页答不了的），按 #645 U8 / #646 U9 同步：
// 批准题与选择题均在各自对话底部区域（approval-dock-<id> / ask-user-dock-<id>）展示，登录题仍在对话流问题区（conversation-questions）。

const ANSWER_CONTROLS =
  '[data-testid^="question-allow"], [data-testid^="question-deny"], [data-testid^="ask-option-"], [data-testid^="question-submit-ask-"]';

async function questionCardIds(view: Locator): Promise<readonly string[]> {
  const cards = await view.locator('[data-testid^="question-card-"]').all();
  const ids = await Promise.all(cards.map((card) => card.getAttribute("data-testid")));
  return ids.map((id) => (id ?? "").slice("question-card-".length)).sort();
}

async function approvalDockIds(view: Locator): Promise<readonly string[]> {
  const docks = await view.locator('[data-testid^="approval-dock-"]').all();
  const ids = await Promise.all(docks.map((dock) => dock.getAttribute("data-testid")));
  return ids.map((id) => (id ?? "").slice("approval-dock-".length)).sort();
}

async function askUserDockIds(view: Locator): Promise<readonly string[]> {
  const docks = await view.locator('[data-testid^="ask-user-dock-"]').all();
  const ids = await Promise.all(docks.map((dock) => dock.getAttribute("data-testid")));
  return ids.map((id) => (id ?? "").slice("ask-user-dock-".length)).sort();
}

it("#430 验收标准 4（只显示自己的，按 #645 U8 / #646 U9 同步）：甲的对话只有甲的底部批准区、乙的对话只有乙的底部答题区；没有题的 AI 对话里两者都不出现", async () => {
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
    await alphaView.getByTestId(`approval-dock-${alphaId}`).waitFor({ state: "visible" });
    expect(await approvalDockIds(alphaView), "甲的对话里只有甲的底部批准区").toEqual([alphaId]);
    expect(await askUserDockIds(alphaView), "甲的对话里没有乙的底部答题区").toEqual([]);
    expect(await questionCardIds(alphaView), "甲的对话流里没有旧问题卡片").toEqual([]);

    const betaView = await openConversation(page, BETA);
    await betaView.getByTestId(`ask-user-dock-${betaId}`).waitFor({ state: "visible" });
    expect(await askUserDockIds(betaView), "乙的对话里只有乙的底部答题区").toEqual([betaId]);
    expect(await approvalDockIds(betaView), "乙的对话里没有甲的底部批准区").toEqual([]);
    expect(await questionCardIds(betaView), "乙的对话流里没有旧问题卡片").toEqual([]);

    const quietView = await openConversation(page, QUIET);
    expect(await quietView.getByTestId("conversation-questions").count(), "没有题的 AI，对话里没有问题区").toBe(0);
    expect(await approvalDockIds(quietView), "没有题的 AI，对话里没有底部批准区").toEqual([]);
    expect(await askUserDockIds(quietView), "没有题的 AI，对话里没有底部答题区").toEqual([]);
    expect(await questionCardIds(quietView), "没有题的 AI，对话里没有题").toEqual([]);
  });
});

it("#430 验收标准 5（网页答不了的，按 #645 U8 同步）：手动起的 AI 底部批准区显示回终端答提示与终端画面、要登录的显示去电脑登录提示，都没有允许、拒绝或选项可以点", async () => {
  await withQuestionsBoard("zh-CN", () => Promise.resolve(), async ({ page }) => {
    const manualView = await openConversation(page, MANUAL);
    const manualDock = manualView.getByTestId(`approval-dock-${MANUAL_QUESTION_ID}`);
    await manualDock.waitFor({ state: "visible" });
    expect(await manualDock.getByText("这个 AI 不是用 orca run 起的，请回终端答").isVisible(), "显示回终端答的提示").toBe(true);
    expect(await manualDock.getByText(MANUAL_SCREEN_MARK).isVisible(), "显示终端画面").toBe(true);
    expect(await manualDock.locator(ANSWER_CONTROLS).count(), "没有允许、拒绝或选项可以点").toBe(0);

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
