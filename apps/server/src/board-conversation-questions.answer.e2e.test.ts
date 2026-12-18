import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import {
  ALPHA,
  BETA,
  inboxWasEverShown,
  issueHookToken,
  openConversation,
  recordAnswerPosts,
  withQuestionsBoard,
  type FixtureAi,
} from "./board-conversation-questions-test-fixture.ts";
import { registerSeg5Question, waitSeg5QuestionOnce } from "./board-seg5-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #430 验收标准 1、2（按 #645 U8 / #646 U9 同步：批准题与选择题均由底部就地面板替换发话框作答）。

const APPROVAL = {
  source: "hook",
  kind: "approval",
  approval: { toolName: "Bash", summary: "Run the alpha build", command: "pnpm run build:alpha", inputPreview: null, suggestions: [] },
} as const;

const BRANCH_ITEM = {
  question: "Which branch should the beta fix go to?", multiSelect: false, allowFreeText: false,
  options: [{ label: "main" }, { label: "release-2026-12" }],
};
const CHECKS_ITEM = {
  question: "Which checks should run before merging?", multiSelect: true, allowFreeText: false,
  options: [{ label: "lint" }, { label: "e2e" }],
};
const ASK_TWO = { source: "hook", kind: "ask_user", askUser: { items: [BRANCH_ITEM, CHECKS_ITEM] } } as const;

interface Box { readonly top: number; readonly bottom: number }

async function readBox(locator: Locator): Promise<Box> {
  const box = await locator.boundingBox();
  if (box === null) throw new Error("element has no box on screen");
  return { top: box.y, bottom: box.y + box.height };
}

async function expectStillOnConversation(page: Page, ai: FixtureAi): Promise<void> {
  const view = page.getByTestId("conversation-view");
  expect(await view.getByRole("heading", { name: ai.name, exact: true }).isVisible(), `还停在 ${ai.name} 的对话页`).toBe(true);
  expect(await page.getByTestId(`agent-row-${ai.agentId}`).getAttribute("aria-selected"), `左栏选中的还是 ${ai.name}`).toBe("true");
  expect(await page.getByTestId("question-inbox-view").count(), "集中答页现在不在屏上").toBe(0);
  expect(await inboxWasEverShown(page), "集中答页从打开看板起一次都没出现过").toBe(false);
}

async function answerApprovalInConversation(
  page: Page,
  server: RunningServer,
  questionId: string,
  click: (dock: Locator) => Promise<void>,
): Promise<{ readonly status: string; readonly answer?: unknown }> {
  const dock = page.getByTestId("conversation-view").getByTestId(`approval-dock-${questionId}`);
  await dock.waitFor({ state: "visible" });
  const hookWait = waitSeg5QuestionOnce(server, issueHookToken(server, ALPHA), questionId);
  await click(dock);
  const result = await hookWait;
  await dock.waitFor({ state: "detached" });
  return result;
}

it("#430 验收标准 1（批准题就地答·允许，按 #645 U8 底部批准区同步）：底部批准区在消息列表之后并占输入框位置；点允许后发出 {kind:approval,decision:allow}，批准区收起恢复输入框，全程停在这个对话页", async () => {
  let questionId = "";
  await withQuestionsBoard("zh-CN", async (server) => {
    questionId = await registerSeg5Question(server, issueHookToken(server, ALPHA), APPROVAL);
  }, async ({ page, server }) => {
    const posts = recordAnswerPosts(page);
    const view = await openConversation(page, ALPHA);
    const dock = view.getByTestId(`approval-dock-${questionId}`);
    await dock.waitFor({ state: "visible" });
    expect(await page.getByTestId("composer-textarea").count(), "等批准时底部批准区占输入框位置").toBe(0);

    const lastReply = await readBox(view.getByText(ALPHA.lastReply ?? ""));
    const dockBox = await readBox(dock);
    expect(dockBox.top, "底部批准区的上沿不高于最后一条消息的下沿（在消息列表之后）").toBeGreaterThanOrEqual(lastReply.bottom - 1);

    const result = await answerApprovalInConversation(page, server, questionId, async (shown) => {
      await shown.getByTestId(`question-allow-once-${questionId}`).click();
    });
    expect(result.status, "后台收到了答案").toBe("answered");
    expect(posts, "发到后台的请求：一次，内容为 {kind:approval,decision:allow}").toEqual([
      { questionId, body: { answer: { kind: "approval", decision: "allow" } } },
    ]);
    await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
    await expectStillOnConversation(page, ALPHA);
  });
});

it("#430 验收标准 1（批准题就地答·拒绝，按 #645 U8 底部批准区同步）：点拒绝后发出 {kind:approval,decision:deny}，批准区收起恢复输入框，全程停在这个对话页", async () => {
  let questionId = "";
  await withQuestionsBoard("zh-CN", async (server) => {
    questionId = await registerSeg5Question(server, issueHookToken(server, ALPHA), APPROVAL);
  }, async ({ page, server }) => {
    const posts = recordAnswerPosts(page);
    await openConversation(page, ALPHA);
    const result = await answerApprovalInConversation(page, server, questionId, async (shown) => {
      await shown.getByTestId(`question-deny-${questionId}`).click();
    });
    expect(result.status, "后台收到了答案").toBe("answered");
    expect(posts, "发到后台的请求：一次，内容为 {kind:approval,decision:deny}").toEqual([
      { questionId, body: { answer: { kind: "approval", decision: "deny" } } },
    ]);
    await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
    await expectStillOnConversation(page, ALPHA);
  });
});

it("#430 验收标准 2（一次问 2 题，按 #646 U9 底部逐题就地答同步）：底部答题区逐题显示选项；只答 1 题发不出去；两题都选了点一次就发出，两题的选择都在；发完恢复输入框", async () => {
  let questionId = "";
  await withQuestionsBoard("zh-CN", async (server) => {
    questionId = await registerSeg5Question(server, issueHookToken(server, BETA), ASK_TWO);
  }, async ({ page, server }) => {
    const posts = recordAnswerPosts(page);
    const view = await openConversation(page, BETA);
    const dock = view.getByTestId(`ask-user-dock-${questionId}`);
    await dock.waitFor({ state: "visible" });
    expect(await page.getByTestId("composer-textarea").count(), "待回答问题时底部答题区占输入框位置").toBe(0);

    expect(await dock.getByText(BRANCH_ITEM.question).isVisible(), "第 1 题的题目显示").toBe(true);
    for (const optIndex of BRANCH_ITEM.options.keys()) {
      expect(await dock.getByTestId(`ask-option-${questionId}-0-${String(optIndex)}`).isVisible(), `第 1 题选项 ${String(optIndex + 1)} 显示`).toBe(true);
    }
    const next = dock.getByTestId(`question-next-ask-${questionId}`);
    expect(await next.isDisabled(), "第 1 题未选时下一题按钮禁用").toBe(true);
    await dock.getByTestId(`ask-option-${questionId}-0-1`).click();
    await next.click();

    expect(await dock.getByText(CHECKS_ITEM.question).isVisible(), "第 2 题的题目显示").toBe(true);
    for (const optIndex of CHECKS_ITEM.options.keys()) {
      expect(await dock.getByTestId(`ask-option-${questionId}-1-${String(optIndex)}`).isVisible(), `第 2 题选项 ${String(optIndex + 1)} 显示`).toBe(true);
    }
    const submit = dock.getByTestId(`question-submit-ask-${questionId}`);
    expect(await submit.isDisabled(), "只答第 1 题时提交按钮按不下").toBe(true);
    await submit.click({ force: true });

    await dock.getByTestId(`ask-option-${questionId}-1-0`).click();
    await dock.getByTestId(`ask-option-${questionId}-1-1`).click();
    expect(await submit.isDisabled(), "两题都选了以后提交按钮能按").toBe(false);
    const hookWait = waitSeg5QuestionOnce(server, issueHookToken(server, BETA), questionId);
    await submit.click();
    const result = await hookWait;
    await dock.waitFor({ state: "detached" });
    await page.getByTestId("composer-textarea").waitFor({ state: "visible" });

    const expectedAnswer = {
      kind: "ask_user",
      answers: [
        { question: BRANCH_ITEM.question, selectedLabels: ["release-2026-12"] },
        { question: CHECKS_ITEM.question, selectedLabels: ["lint", "e2e"] },
      ],
    };
    expect(result, "后台收到的答案里两题的选择都在").toMatchObject({ status: "answered", answer: expectedAnswer });
    expect(posts, "只答 1 题时没发出任何请求；两题都选了点一次只发出一次，两题的选择都在").toEqual([
      { questionId, body: { answer: expectedAnswer } },
    ]);
    await expectStillOnConversation(page, BETA);
  });
});
