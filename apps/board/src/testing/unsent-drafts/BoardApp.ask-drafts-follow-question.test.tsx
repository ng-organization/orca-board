// @vitest-environment happy-dom
// 答题卡填了一半（翻到第几题、勾着哪几项、自由回答里的字）跟着那道题走：卡片暂时不在屏上，再露出来时原样还在；
// 换一道题不带上一道的；没交成不清，交成了才清。电脑、手机两种视图跑同一张表。
// 改前：填的东西存在卡片自己身上，卡片一卸掉（被更早的卡顶掉、翻历史会话、切到别的 AI）就没了。
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { advancePastDockCardSwapGuard } from "../conversation/board-questions-test-fixture.ts";
import {
  CODER_ID,
  HELPER_ID,
  VIEWPORTS,
  makeApprovalCard,
  registerDraftBoardHooks,
} from "../conversation/composer-draft-test-fixture.tsx";
import {
  backToCurrentSession,
  enterView,
  leaveView,
  makeTwoStepCard,
  mountUnsentBoard,
  openPreviousSession,
  readAskCard,
  readComposer,
  signInAgain,
  signOut,
  typeInAskCard,
  type AskCardState,
  type UnsentBoard,
} from "./unsent-drafts-test-fixture.tsx";

const QID = "q:unsentask00001";
const OTHER_QID = "q:unsentask00002";
const APPROVAL_QID = "q:unsentappr0001";
/** 比 QID 那道题（10:05）更早问的，会把它顶下去。 */
const EARLIER = "2026-12-20T10:01:00.000Z";
const FREE_TEXT = "先改看板，后台下午再说";
const BLANK: AskCardState = { step: "1", picked: [], freeText: "" };
const HALF_DONE: AskCardState = { step: "2", picked: ["Board"], freeText: FREE_TEXT };

registerDraftBoardHooks();
afterEach(() => { cleanup(); leaveView(); });

/** 第一题选「Later」，翻到第二题，勾「Board」，再打一句自由回答；不交。 */
async function fillHalf(board: UnsentBoard): Promise<void> {
  await screen.findByTestId(`ask-user-dock-${QID}`);
  board.press(within(screen.getByTestId(`ask-option-${QID}-0-1`)).getByRole("radio"));
  board.press(screen.getByTestId(`question-next-ask-${QID}`));
  board.press(within(await screen.findByTestId(`ask-option-${QID}-1-0`)).getByRole("checkbox"));
  typeInAskCard(QID, FREE_TEXT);
  expect(await readAskCard(QID)).toEqual(HALF_DONE);
}

/** 从第二题翻回第一题，选的也还在。 */
async function expectFirstStepKept(board: UnsentBoard): Promise<void> {
  board.press(screen.getByTestId(`question-prev-ask-${QID}`));
  expect(await readAskCard(QID)).toEqual({ step: "1", picked: ["Later"], freeText: "" });
}

interface Detour {
  readonly name: string;
  readonly go: (board: UnsentBoard) => Promise<void>;
}

const DETOURS: readonly Detour[] = [
  {
    name: "被更早的批准卡顶掉，批完再露出来",
    go: async (board) => {
      act(() => { board.popCards(makeApprovalCard(APPROVAL_QID, EARLIER)); });
      const allowOnce = await screen.findByTestId(`question-allow-once-${APPROVAL_QID}`);
      await advancePastDockCardSwapGuard();
      board.press(allowOnce);
      await screen.findByTestId(`ask-user-dock-${QID}`);
      await advancePastDockCardSwapGuard();
    },
  },
  {
    name: "翻到上一段历史会话再回来",
    go: async (board) => {
      await openPreviousSession(board);
      await waitFor(() => { expect(screen.queryByTestId("ask-user-dock")).toBeNull(); });
      await backToCurrentSession(board);
    },
  },
  {
    name: "切到别的 AI 再回来",
    go: async (board) => {
      await board.open(HELPER_ID);
      await waitFor(() => { expect(screen.queryByTestId("ask-user-dock")).toBeNull(); });
      expect(await readComposer(), "答题卡里的字不许跑到乙的输入框").toBe("");
      await board.open(CODER_ID);
    },
  },
];

/** 打开甲，甲弹出两道题的答题卡，填一半。 */
async function startHalfDone(view: (typeof VIEWPORTS)[number]): Promise<UnsentBoard> {
  const board = mountUnsentBoard(view);
  await board.open(CODER_ID);
  act(() => { board.popCards(makeTwoStepCard(QID)); });
  await fillHalf(board);
  return board;
}

describe.each(VIEWPORTS)("$name $width×$height", (view) => {
  beforeEach(() => { enterView(view); });

  it.each(DETOURS)("填了一半，$name：翻到第几题、勾的、打的字都还在", async ({ go }) => {
    const board = await startHalfDone(view);
    await go(board);
    expect(await readAskCard(QID)).toEqual(HALF_DONE);
    await expectFirstStepKept(board);
  });

  it("同一个 AI 又来一道更早的题：新露出来的卡是空白的；答完它，原来那道填的还在", async () => {
    const board = await startHalfDone(view);
    act(() => { board.popCards(makeTwoStepCard(OTHER_QID, EARLIER)); });
    expect(await readAskCard(OTHER_QID), "换了一道题，不带上一道的").toEqual(BLANK);

    act(() => { board.dropCard(OTHER_QID); });
    expect(await readAskCard(QID)).toEqual(HALF_DONE);
    await advancePastDockCardSwapGuard();
    await expectFirstStepKept(board);
  });

  it("人在乙那儿时，甲那道题在别处答掉了、甲又问了新的一题：新题是空白的，旧的字哪儿都不冒出来", async () => {
    const board = await startHalfDone(view);
    await board.open(HELPER_ID);
    act(() => { board.dropCard(QID); board.popCards(makeTwoStepCard(OTHER_QID)); });
    await board.open(CODER_ID);
    expect(await readAskCard(OTHER_QID)).toEqual(BLANK);

    act(() => { board.dropCard(OTHER_QID); board.resumeAgent(CODER_ID); });
    await waitFor(() => { expect(screen.queryByTestId("ask-user-dock")).toBeNull(); });
    expect(await readComposer()).toBe("");
    expect(screen.queryByDisplayValue(FREE_TEXT)).toBeNull();
  });

  it("交了但没交成：切到乙再回来，填的都还在；再交一次交成了，服务器收到的一样不少", async () => {
    const board = await startHalfDone(view);
    board.server.nextAnswerError = { status: 503, code: "BACKEND_UNAVAILABLE", data: { params: {}, retryable: true, aiHint: "retry_with_backoff" } };
    board.press(screen.getByTestId(`question-submit-ask-${QID}`));
    await waitFor(() => { expect(board.server.answerCalls).toHaveLength(1); });
    await board.open(HELPER_ID);
    await board.open(CODER_ID);
    expect(await readAskCard(QID)).toEqual(HALF_DONE);

    const submit = screen.getByTestId(`question-submit-ask-${QID}`);
    await waitFor(() => { expect(submit.hasAttribute("disabled")).toBe(false); });
    board.press(submit);
    await waitFor(() => { expect(screen.queryByTestId("ask-user-dock")).toBeNull(); });
    expect(board.server.answerCalls[1]).toEqual({
      questionId: QID,
      body: { answer: { kind: "ask_user", answers: [
        { question: "Ship this change now?", selectedLabels: ["Later"] },
        { question: "Which parts should change?", selectedLabels: ["Board"], freeText: FREE_TEXT },
      ] } },
    });
  });

  it("退出登录再登录，那道题还等着：卡片是空白的", async () => {
    const board = await startHalfDone(view);
    await signOut(board);
    await signInAgain(board);
    await board.open(CODER_ID);
    expect(await readAskCard(QID)).toEqual(BLANK);
  });
});
