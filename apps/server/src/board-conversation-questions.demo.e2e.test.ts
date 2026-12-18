import { expect, it } from "vitest";
import {
  ALPHA,
  BETA,
  inboxWasEverShown,
  issueHookToken,
  openConversation,
  withQuestionsBoard,
} from "./board-conversation-questions-test-fixture.ts";
import { registerSeg5Question, waitSeg5QuestionOnce } from "./board-seg5-test-fixture.ts";

// #430 验收标准 3（演示场景）：同一个看板上 AI 甲 1 道批准、AI 乙一条选择题里 2 道；
// 分别打开甲、乙的对话就能全部答完，全程不打开集中答页。

it("#430 验收标准 3（演示场景）：甲 1 道批准 + 乙一次问 2 道，分别在甲、乙的对话里答完，集中答页全程没出现", async () => {
  let approvalId = "";
  let askId = "";
  await withQuestionsBoard("zh-CN", async (server) => {
    approvalId = await registerSeg5Question(server, issueHookToken(server, ALPHA), {
      source: "hook",
      kind: "approval",
      approval: { toolName: "Bash", summary: "Clean the nightly cache", command: "rm -rf .cache/nightly", inputPreview: null, suggestions: [] },
    });
    askId = await registerSeg5Question(server, issueHookToken(server, BETA), {
      source: "hook",
      kind: "ask_user",
      askUser: {
        items: [
          { question: "Keep the old lock file?", multiSelect: false, allowFreeText: false, options: [{ label: "Keep" }, { label: "Replace" }] },
          { question: "Who reviews the fix?", multiSelect: false, allowFreeText: false, options: [{ label: "Reviewer A" }, { label: "Reviewer B" }] },
        ],
      },
    });
  }, async ({ page, server }) => {
    const alphaView = await openConversation(page, ALPHA);
    const approvalDock = alphaView.getByTestId(`approval-dock-${approvalId}`);
    await approvalDock.waitFor({ state: "visible" });
    const alphaWait = waitSeg5QuestionOnce(server, issueHookToken(server, ALPHA), approvalId);
    await approvalDock.getByTestId(`question-allow-once-${approvalId}`).click();
    expect((await alphaWait).status, "甲的批准在甲的对话里答完").toBe("answered");
    await approvalDock.waitFor({ state: "detached" });

    const betaView = await openConversation(page, BETA);
    const askDock = betaView.getByTestId(`ask-user-dock-${askId}`);
    await askDock.waitFor({ state: "visible" });
    await askDock.getByTestId(`ask-option-${askId}-0-0`).click();
    await askDock.getByTestId(`question-next-ask-${askId}`).click();
    await askDock.getByTestId(`ask-option-${askId}-1-1`).click();
    const betaWait = waitSeg5QuestionOnce(server, issueHookToken(server, BETA), askId);
    await askDock.getByTestId(`question-submit-ask-${askId}`).click();
    expect(await betaWait, "乙的 2 题在乙的对话底部就地答完").toMatchObject({
      status: "answered",
      answer: {
        kind: "ask_user",
        answers: [
          { question: "Keep the old lock file?", selectedLabels: ["Keep"] },
          { question: "Who reviews the fix?", selectedLabels: ["Reviewer B"] },
        ],
      },
    });
    await askDock.waitFor({ state: "detached" });

    expect(await inboxWasEverShown(page), "集中答页从打开看板起一次都没出现过").toBe(false);
    expect(await page.getByTestId("conversation-view").isVisible(), "答完还在对话页").toBe(true);
  });
});
