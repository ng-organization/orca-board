// @vitest-environment happy-dom
import { AgentIdSchema, QuestionIdSchema, type AgentId, type QuestionId } from "@orca-board/contract";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardApiClient } from "../shared/api/api-client.ts";
import { questionFocus, useQuestionFocusEndsOnLeave } from "./question-focus.ts";
import { createQuestionStore, selectEarliestPendingDockQuestion } from "../questions/question-store.ts";
import { useQuestionsController } from "../questions/use-questions.ts";

const PUBLISHER = AgentIdSchema.parse("m1:t1");
const COPYWRITER = AgentIdSchema.parse("m1:t2");
const EARLIER = QuestionIdSchema.parse("q:aaa111222333");
const ALERTED = QuestionIdSchema.parse("q:bbb444555666");

afterEach(cleanup);

function pending(id: QuestionId, minute: number) {
  return {
    id, questionNumber: minute, source: "hook", answerableOnBoard: true, kind: "ask_user", agentId: PUBLISHER, agentName: "发布工人",
    provider: "claude_code", machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111", projectName: "alpha", isWorkerRole: false,
    askedAt: `2026-12-23T09:0${String(minute)}:00.000Z`,
    askUser: { items: [{ question: "今晚发？", multiSelect: false, allowFreeText: false, options: [{ label: "发" }] }] },
  };
}

const BOTH = [pending(EARLIER, 1), pending(ALERTED, 2)];
const EARLIER_ONLY = [pending(EARLIER, 1)];

/** 看板的问题列表：每次去拉都停住，由测试决定什么时候回来、回来什么。 */
function openBoard(visible: AgentId | null = PUBLISHER) {
  const requests: Array<(response: Response) => void> = [];
  const apiBundle = createBoardApiClient({
    baseUrl: "http://board.test", getToken: () => "tok",
    fetch: () => new Promise<Response>((resolve) => { requests.push(resolve); }),
  });
  const questionStore = createQuestionStore();
  const ignore = (): void => undefined;
  const view = renderHook(({ agentId }: { readonly agentId: AgentId | null }) => {
    useQuestionFocusEndsOnLeave(agentId);
    return useQuestionsController({ token: "tok", questionsSyncTrigger: 1, apiBundle, questionStore, onUnauthorized: ignore, onVersionMismatch: ignore });
  }, { initialProps: { agentId: visible } });
  let answered = 0;
  return {
    show: (agentId: AgentId) => { view.rerender({ agentId }); },
    refresh: () => { act(() => { view.result.current.refresh(); }); },
    shownCard: () => selectEarliestPendingDockQuestion(view.result.current.snapshot.questions, PUBLISHER)?.id ?? null,
    errorCode: () => view.result.current.snapshot.errorCode,
    /** 最早一个还没回来的列表请求，现在回来。 */
    listArrives: async (questions: readonly ReturnType<typeof pending>[]): Promise<void> => {
      await waitFor(() => { expect(requests.length).toBeGreaterThan(answered); });
      const body = { serverTime: "2026-12-23T09:10:00.000Z", totalCount: questions.length, questions, groups: [] };
      const before = questionStore.getSnapshot().questions;
      requests[answered]?.(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
      answered += 1;
      await waitFor(() => { expect(questionStore.getSnapshot().questions).not.toBe(before); });
    },
  };
}

function tapAlert(questionId: QuestionId | null = ALERTED): void {
  act(() => { questionFocus.followAlert({ agentId: PUBLISHER, focus: "waiting", questionId }); });
}

it("列表晚到：点提醒之前就去拉的那份旧列表里没有它，不当成找不到；新列表一到就停在它上", async () => {
  const board = openBoard();
  tapAlert();
  await board.listArrives(EARLIER_ONLY);
  expect(board.shownCard()).toBe(EARLIER);

  await board.listArrives(BOTH);
  expect(board.shownCard()).toBe(ALERTED);
});

it.each([
  { what: "已经答过，另一道还等着", list: EARLIER_ONLY, shown: EARLIER },
  { what: "找不到，一道都没有", list: [], shown: null },
])("$what：照平常挑，不报错，指定作废", async ({ list, shown }) => {
  const board = openBoard();
  await board.listArrives(list);
  tapAlert();
  await board.listArrives(list);

  expect(board.shownCard()).toBe(shown);
  expect(board.errorCode()).toBeNull();
  expect(questionFocus.getSnapshot()).toBeNull();
});

it("指定的那道答完：回到平常的挑法", async () => {
  const board = openBoard();
  await board.listArrives(BOTH);
  tapAlert();
  expect(board.shownCard()).toBe(ALERTED);

  board.refresh();
  await board.listArrives(EARLIER_ONLY);
  expect(board.shownCard()).toBe(EARLIER);
  expect(questionFocus.getSnapshot()).toBeNull();
});

it("用户自己换到别的 AI：指定作废，再回来也照平常挑；从别的 AI 点提醒过来不算换走", async () => {
  const board = openBoard(COPYWRITER);
  await board.listArrives(BOTH);
  tapAlert();
  board.show(PUBLISHER);
  expect(board.shownCard()).toBe(ALERTED);

  board.show(COPYWRITER);
  board.show(PUBLISHER);
  expect(board.shownCard()).toBe(EARLIER);
});

it("点「等你」的提醒，开着的对话回到最新处，带不带问题号都一样；别的提醒不动它", () => {
  const showLatest = vi.fn();
  const unsubscribe = questionFocus.subscribeShowLatest(showLatest);
  tapAlert();
  tapAlert(null);
  questionFocus.followAlert({ agentId: PUBLISHER, focus: "new_reply", questionId: null });
  unsubscribe();

  expect(showLatest).toHaveBeenCalledTimes(2);
  expect(questionFocus.getSnapshot()).toBeNull();
});
