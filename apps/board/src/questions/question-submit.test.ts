import { ListQuestionsOutputSchema, QuestionIdSchema } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { createBoardApiClient } from "../shared/api/api-client.ts";
import { createQuestionStore } from "./question-store.ts";
import { dispatchSubmitAnswer, type QuestionsRuntimeRefs } from "./question-submit.ts";

function makeAskQuestion(id: string, agentId: string, questionNumber: number) {
  return {
    id,
    questionNumber,
    source: "hook" as const,
    answerableOnBoard: true,
    kind: "ask_user" as const,
    agentId,
    agentName: "claude-a",
    provider: "claude_code" as const,
    machineCode: "m1",
    machineLabel: null,
    projectId: "repo:1111111111111111",
    projectName: "alpha",
    isWorkerRole: false,
    askedAt: "2026-12-07T10:01:00.000Z",
    askUser: {
      items: [{ question: "Mode?", multiSelect: false, allowFreeText: false, options: [{ label: "Fast" }] }],
    },
  };
}

it("clears postDenyPrompt for the agent when ask_user succeeds or resolves with 409/404", async () => {
  const store = createQuestionStore();
  const qAsk = QuestionIdSchema.parse("q:ccc777888999");
  const runtimeRefs: QuestionsRuntimeRefs = {
    token: "tok",
    requestSeq: 0,
    inFlight: false,
    queued: false,
    onUnauthorized: () => undefined,
    onVersionMismatch: () => undefined,
  };
  const answer = { kind: "ask_user" as const, answers: [{ question: "Mode?", selectedLabels: ["Fast"] }] };
  const jsonHeaders = { "content-type": "application/json" };
  const outcomes: Array<() => Response> = [
    () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: jsonHeaders }),
    () =>
      new Response(
        JSON.stringify({ defined: true, code: "QUESTION_ALREADY_RESOLVED", status: 409, message: "resolved", data: { params: { status: "answered" } } }),
        { status: 409, headers: jsonHeaders },
      ),
    () =>
      new Response(
        JSON.stringify({ defined: true, code: "QUESTION_NOT_FOUND", status: 404, message: "missing", data: {} }),
        { status: 404, headers: jsonHeaders },
      ),
  ];

  for (const [index, makeResponse] of outcomes.entries()) {
    store.replaceFromList(
      ListQuestionsOutputSchema.parse({
        serverTime: "2026-12-07T10:10:04.000Z",
        totalCount: 1,
        questions: [makeAskQuestion(qAsk, "m1:t1", index + 1)],
        groups: [],
      }),
    );
    const clearSpy = vi.spyOn(store, "setPostDenyPrompt");
    const apiBundle = createBoardApiClient({
      baseUrl: "http://127.0.0.1:47130",
      getToken: () => "tok",
      fetch: () => Promise.resolve(makeResponse()),
    });
    dispatchSubmitAnswer({
      apiBundle,
      questionStore: store,
      state: runtimeRefs,
      questionId: qAsk,
      answer,
      approvalAnchor: { sessionId: null, afterBlockId: null },
      triggerRefresh: () => undefined,
    });
    await vi.waitFor(() => {
      expect(clearSpy).toHaveBeenCalledWith("m1:t1", null);
    });
    clearSpy.mockRestore();
  }
});
