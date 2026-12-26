import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  AGY_ASK_AGENT_ID,
  withAgyAskPhoneBoard,
} from "./agy-ask-question-2031-test-fixture.ts";
import { IPHONE } from "./board-wide-layout-scrollbar-test-fixture.ts";

function makeAgyConversation(questionsValue: unknown): readonly Readonly<Record<string, unknown>>[] {
  return [
    {
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      created_at: "2026-12-20T09:00:00.000Z",
      content: "<USER_REQUEST>检查发版前的配置项</USER_REQUEST>",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: "2026-12-20T09:00:05.000Z",
      content: "需要你先定发布顺序。",
      tool_calls: [
        {
          id: "agy_tc_ask_2031",
          name: "ask_question",
          args: { questions: questionsValue },
        },
      ],
    },
  ];
}

async function expectVisibleInPhoneViewport(
  target: Locator,
  what: string,
): Promise<void> {
  await target.waitFor({ state: "visible" });
  const box = await target.boundingBox();
  const { width, height } = IPHONE.context.viewport;
  expect(
    box !== null &&
      box.x >= 0 &&
      box.x + box.width <= width &&
      box.y >= 0 &&
      box.y + box.height <= height,
    `${what}应完整落在手机视口内：${JSON.stringify(box)}`,
  ).toBe(true);
}

async function readHasHorizontalOverflow(page: Page): Promise<boolean> {
  return z
    .boolean()
    .parse(
      await page.evaluate(
        "document.documentElement.scrollWidth > document.documentElement.clientWidth",
      ),
    );
}

it("#2031 手机宽度 390×844：agy 文字写法 ask_question 算进「等你」，打开对话看得到题目与选项", async () => {
  const questionText = "这次更新先在预发试一轮还是直接发正式？";
  const optionA = "先在预发试一轮";
  const optionB = "直接发正式";
  const conversation = makeAgyConversation(
    JSON.stringify([
      {
        question: questionText,
        is_multi_select: false,
        options: [optionA, optionB],
      },
    ]),
  );

  await withAgyAskPhoneBoard(conversation, async (phone) => {
    await expect
      .poll(
        () => phone.page.getByTestId("waiting-count").innerText(),
        { message: "首页汇总应把 agy 算进等你", timeout: 5_000 },
      )
      .toContain("1 个等你");

    const questions = await phone.listQuestions();
    const askItem = questions.find((q) => q.agentId === AGY_ASK_AGENT_ID);
    expect(askItem).toMatchObject({
      kind: "ask_user",
      source: "observed",
      askUser: {
        items: [
          {
            question: questionText,
            multiSelect: false,
            options: [{ label: optionA }, { label: optionB }],
          },
        ],
      },
    });
    const questionId = askItem?.id ?? "";

    await phone.openAgentConversation();
    const dock = phone.page.getByTestId(`ask-user-dock-${questionId}`);
    await expectVisibleInPhoneViewport(dock.getByText(questionText), "题目");
    await expectVisibleInPhoneViewport(dock.getByText(optionA, { exact: true }), "选项一");
    await expectVisibleInPhoneViewport(dock.getByText(optionB, { exact: true }), "选项二");
    expect(await readHasHorizontalOverflow(phone.page), "手机宽度不应横向溢出").toBe(false);
  });
});

it("#2031 守门（手机宽度 390×844）：agy questions 文字不是合法 JSON 时不出题卡和可点选项", async () => {
  const broken = "[{\"question\":\"残缺的题目\",\"options\":[\"选一\"";
  await withAgyAskPhoneBoard(makeAgyConversation(broken), async (phone) => {
    const questions = await phone.listQuestions();
    const item = questions.find((q) => q.agentId === AGY_ASK_AGENT_ID);
    expect(item?.answerableOnBoard).toBe(false);
    expect(item?.kind).not.toBe("ask_user");

    await phone.openAgentConversation();
    const view = phone.page.getByTestId("conversation-view").filter({ visible: true });
    await view
      .locator('[data-testid^="approval-dock-"], [data-testid^="ask-user-dock-"]')
      .first()
      .waitFor({ state: "visible" });
    expect(await view.getByTestId("ask-user-dock").count()).toBe(0);
    expect(await view.locator('[data-testid^="ask-option-"]').count()).toBe(0);
    expect(await view.locator('[data-testid^="question-allow-"]').count()).toBe(0);
    expect(await view.locator('input[type="radio"], input[type="checkbox"]').count()).toBe(0);
  });
});
