// @vitest-environment happy-dom
// 验收测试：#868 标准 1、2。对话页输入框里打了真实草稿还没发，AI 弹出 ask_user 答题卡（单选 / 多选）把输入框换掉；
// 答完提交、或答题卡从队列消失（AI 撤回）以后，输入框重新出现，原来的字一字不差还在。手机 390×844、电脑 1280×800 都测。
// 改前：输入框的字只存在输入框自己身上，答题卡一出来输入框整个卸掉，字跟着没了。
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CODER_ID,
  VIEWPORTS,
  findComposerTextarea,
  makeAskCard,
  mountDraftBoard,
  openAgent,
  readComposerAfterCards,
  registerDraftBoardHooks,
  setViewport,
  type DraftBoard,
} from "./composer-draft-test-fixture.tsx";

/** 标准 1 点名的那种真实草稿：中文、全角标点、中英混排、不加空格的加粗。不含回车（回车会直接发出去）。 */
const REAL_DRAFT = "**结论。**后文接着测 API 接口，再看「全角标点」：逗号，顿号、问号？叹号！还有 PR 868 的 mixed 中英 text（括号）……";

const QID_SINGLE = "q:draft868single";
const QID_MULTI = "q:draft868multi1";

registerDraftBoardHooks();

/** 打开 claude-coder，在输入框里一个字一个字打进草稿（不发）。 */
async function typeDraftIntoCoder(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await openAgent(CODER_ID);
  const textarea = await findComposerTextarea();
  await user.type(textarea, REAL_DRAFT);
  expect(textarea.value).toBe(REAL_DRAFT);
}

async function answerAskCard(user: ReturnType<typeof userEvent.setup>, board: DraftBoard, qid: string, optionCount: number): Promise<void> {
  await screen.findByTestId(`ask-user-dock-${qid}`);
  for (let i = 0; i < optionCount; i += 1) await user.click(screen.getByTestId(`ask-option-${qid}-0-${String(i)}`));
  const submit = screen.getByTestId(`question-submit-ask-${qid}`);
  await waitFor(() => { expect(submit.hasAttribute("disabled")).toBe(false); });
  await user.click(submit);
  await waitFor(() => { expect(board.server.answerCalls.map((c) => c.questionId)).toEqual([qid]); });
}

describe.each(VIEWPORTS)("$name $width×$height", (viewport) => {
  beforeEach(() => { setViewport(viewport); });

  it("标准 1：单选题答题卡——打了真实草稿没发，AI 弹出 ask_user 单选题，选一项提交答完后，输入框重新出现、原来的字一字不差", async () => {
    const user = userEvent.setup();
    const board = mountDraftBoard();
    await typeDraftIntoCoder(user);

    board.popCards(makeAskCard(QID_SINGLE, false));
    await answerAskCard(user, board, QID_SINGLE, 1);
    board.resumeAgent(CODER_ID);

    expect(await readComposerAfterCards(), "composer draft must survive the card").toBe(REAL_DRAFT);
  });

  it("标准 1：单选题答题卡——打了真实草稿没发，AI 弹出 ask_user 单选题后又撤回（答题卡从队列消失），输入框原来的字一字不差", async () => {
    const user = userEvent.setup();
    const board = mountDraftBoard();
    await typeDraftIntoCoder(user);

    board.popCards(makeAskCard(QID_SINGLE, false));
    await screen.findByTestId(`ask-user-dock-${QID_SINGLE}`);
    board.dropCard(QID_SINGLE);
    board.resumeAgent(CODER_ID);

    expect(await readComposerAfterCards(), "composer draft must survive the card").toBe(REAL_DRAFT);
    expect(board.server.answerCalls).toEqual([]);
  });

  it("标准 1：单选题答题卡——在答题卡的自由回答框里另打了字再提交，输入框回来后仍是原来的草稿（不被自由回答的字顶掉）", async () => {
    const user = userEvent.setup();
    const board = mountDraftBoard();
    await typeDraftIntoCoder(user);

    board.popCards(makeAskCard(QID_SINGLE, false));
    const freeText = await screen.findByTestId(`ask-freetext-${QID_SINGLE}-0`);
    fireEvent.change(freeText, { target: { value: "先按现状来" } });
    const submit = screen.getByTestId(`question-submit-ask-${QID_SINGLE}`);
    await waitFor(() => { expect(submit.hasAttribute("disabled")).toBe(false); });
    await user.click(submit);
    await waitFor(() => { expect(board.server.answerCalls).toHaveLength(1); });
    board.resumeAgent(CODER_ID);

    expect(await readComposerAfterCards(), "composer draft must survive the card").toBe(REAL_DRAFT);
  });

  it("标准 2：多选题答题卡——打了真实草稿没发，AI 弹出 ask_user 多选题，勾两项提交答完后，输入框原来的字一字不差", async () => {
    const user = userEvent.setup();
    const board = mountDraftBoard();
    await typeDraftIntoCoder(user);

    board.popCards(makeAskCard(QID_MULTI, true));
    await answerAskCard(user, board, QID_MULTI, 2);
    board.resumeAgent(CODER_ID);

    expect(await readComposerAfterCards(), "composer draft must survive the card").toBe(REAL_DRAFT);
  });

  it("标准 2：多选题答题卡——打了真实草稿没发，AI 弹出 ask_user 多选题后又撤回（卡片消失），输入框原来的字一字不差", async () => {
    const user = userEvent.setup();
    const board = mountDraftBoard();
    await typeDraftIntoCoder(user);

    board.popCards(makeAskCard(QID_MULTI, true));
    await screen.findByTestId(`ask-user-dock-${QID_MULTI}`);
    board.dropCard(QID_MULTI);
    board.resumeAgent(CODER_ID);

    expect(await readComposerAfterCards(), "composer draft must survive the card").toBe(REAL_DRAFT);
  });
});
