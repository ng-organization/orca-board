// @vitest-environment happy-dom
// 题号一样、题面换了也要分得开。认题要连题面一起认：
// 题号一样、题面换了，上一道填的不许带过去；题面没变，被顶掉再露出来，填的还在。电脑、手机两种视图跑同一张表。
// 改前：卡片只按题号认，屏幕上直接换成第二道题时，第一道勾的、打的字、翻到第几题全留在第二道上。
// 认出来的题后台一律不给自由回答，所以勾选用认出来的题，自由回答用同样造法的普通题（题号一样、题面不一样）。
import type { AskUserQuestionItem, PendingQuestion } from "@orca-board/contract";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { advancePastDockCardSwapGuard } from "../conversation/board-questions-test-fixture.ts";
import {
  CODER_ID,
  HELPER_ID,
  VIEWPORTS,
  makeApprovalCard,
  makeAskCard,
  registerDraftBoardHooks,
} from "../conversation/composer-draft-test-fixture.tsx";
import {
  enterView,
  getAskCard,
  leaveView,
  makeTwoStepCard,
  mountUnsentBoard,
  readAskCard,
  typeInAskCard,
  withFirstQuestion,
  type AskCardState,
  type UnsentBoard,
} from "./unsent-drafts-test-fixture.tsx";

const OBSERVED_QID = "q:unsentsameid0";
const HOOK_QID = "q:unsentsameid1";
const APPROVAL_QID = "q:unsentappr0002";
const EARLIER = "2026-12-20T10:01:00.000Z";
const SECOND_QUESTION = "Delete the old branch too?";

/** 从对话记录里认出来的单题卡：选项两道题都一样，只有题面不同。 */
function makeObservedCard(): PendingQuestion {
  const item: AskUserQuestionItem = {
    header: "Plan", question: "Ship this change now?", multiSelect: false, allowFreeText: false, options: [{ label: "Yes" }, { label: "No" }],
  };
  return { ...makeAskCard(OBSERVED_QID, false), source: "observed", askUser: { items: [item] } };
}

interface Filling {
  readonly name: string;
  readonly first: PendingQuestion;
  readonly fill: (board: UnsentBoard) => Promise<void>;
  readonly filled: AskCardState;
  /** 一样没填的样子；只有一题的卡不写题号，读出来是空的。 */
  readonly blank: AskCardState;
}

const FILLINGS: readonly Filling[] = [
  {
    name: "勾了一项",
    first: makeObservedCard(),
    fill: async (board) => {
      board.press(within(await screen.findByTestId(`ask-option-${OBSERVED_QID}-0-1`)).getByRole("radio"));
    },
    filled: { step: "", picked: ["No"], freeText: "" },
    blank: { step: "", picked: [], freeText: "" },
  },
  {
    name: "翻到第二题打了自由回答",
    first: makeTwoStepCard(HOOK_QID),
    fill: async (board) => {
      board.press(within(await screen.findByTestId(`ask-option-${HOOK_QID}-0-1`)).getByRole("radio"));
      board.press(screen.getByTestId(`question-next-ask-${HOOK_QID}`));
      await screen.findByTestId(`ask-option-${HOOK_QID}-1-0`);
      typeInAskCard(HOOK_QID, "先别删，留到明天");
    },
    filled: { step: "2", picked: [], freeText: "先别删，留到明天" },
    blank: { step: "1", picked: [], freeText: "" },
  },
];

registerDraftBoardHooks();
afterEach(() => { cleanup(); leaveView(); });

describe.each(VIEWPORTS)("$name $width×$height", (view) => {
  beforeEach(() => { enterView(view); });

  async function startFilled(filling: Filling): Promise<UnsentBoard> {
    const board = mountUnsentBoard(view);
    await board.open(CODER_ID);
    act(() => { board.popCards(filling.first); });
    await filling.fill(board);
    expect(await readAskCard(filling.first.id)).toEqual(filling.filled);
    return board;
  }

  /** 第一道没了，同一个题号换成第二道。 */
  function swapQuestion(board: UnsentBoard, first: PendingQuestion): void {
    act(() => {
      board.dropCard(first.id);
      board.popCards(withFirstQuestion(first, SECOND_QUESTION));
    });
  }

  it.each(FILLINGS)("第一道$name，屏幕上直接换成同题号的第二道：第二道是空白的", async (filling) => {
    const board = await startFilled(filling);
    swapQuestion(board, filling.first);
    await waitFor(() => { expect(getAskCard(filling.first.id), "换了题面就是另一道题").toEqual(filling.blank); });
    expect(screen.getByText(SECOND_QUESTION)).toBeTruthy();
  });

  it.each(FILLINGS)("第一道$name，人在乙那儿时换成同题号的第二道：回来第二道是空白的", async (filling) => {
    const board = await startFilled(filling);
    await board.open(HELPER_ID);
    swapQuestion(board, filling.first);
    await board.open(CODER_ID);
    await waitFor(() => { expect(getAskCard(filling.first.id), "换了题面就是另一道题").toEqual(filling.blank); });
    expect(screen.getByText(SECOND_QUESTION)).toBeTruthy();
  });

  it.each(FILLINGS)("第一道$name，题面没变，被更早的批准卡顶掉再露出来：填的还在", async (filling) => {
    const board = await startFilled(filling);
    act(() => { board.popCards(makeApprovalCard(APPROVAL_QID, EARLIER)); });
    const allowOnce = await screen.findByTestId(`question-allow-once-${APPROVAL_QID}`);
    await advancePastDockCardSwapGuard();
    board.press(allowOnce);
    expect(await readAskCard(filling.first.id)).toEqual(filling.filled);
  });
});
