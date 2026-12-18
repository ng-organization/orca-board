import {
  ListQuestionsOutputSchema,
  QuestionIdSchema,
  Segment5BoardEventSchema,
  type AskUserQuestionItem,
  type ListQuestionsOutput,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  EMPTY_ASK_DRAFT,
  buildAskUserSubmitPayload,
  countUnansweredAskItems,
  toggleAskOptionInDraft,
  updateAskFreeTextInDraft,
} from "./ask-user-draft.ts";
import { createBoardStore } from "../agents/state/board-store.ts";
import {
  createQuestionStore,
  formatApprovalDecisionSummary,
  selectEarliestPendingApproval,
  selectEarliestPendingDockQuestion,
  selectEarliestPendingLoginQuestion,
} from "./question-store.ts";

function makeSampleList(): ListQuestionsOutput {
  const q1 = {
    id: "q:aaa111222333", questionNumber: 1, source: "hook", answerableOnBoard: true,
    kind: "approval", agentId: "m1:t1", agentName: "claude-a", provider: "claude_code",
    machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111",
    projectName: "alpha", isWorkerRole: false, askedAt: "2026-12-07T10:00:00.000Z",
    approval: { toolName: "Bash", summary: "Run tests", command: "pnpm test", inputPreview: null, suggestions: [] },
  };
  const q2 = {
    id: "q:bbb444555666", questionNumber: 2, source: "cli", answerableOnBoard: true,
    kind: "ask_user", agentId: "m1:t2", agentName: "planner-b", provider: "claude_code",
    machineCode: "m1", machineLabel: null, projectId: "repo:2222222222222222",
    projectName: "beta", isWorkerRole: false, askedAt: "2026-12-07T10:05:00.000Z",
    askUser: {
      items: [{ question: "Deploy now?", multiSelect: false, allowFreeText: true, options: [{ label: "Yes" }, { label: "Later" }] }],
    },
  };
  return ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-07T10:10:00.000Z",
    totalCount: 2,
    questions: [q1, q2],
    groups: [
      { projectId: "repo:1111111111111111", projectName: "alpha", oldestAskedAt: q1.askedAt, questions: [q1] },
      { projectId: "repo:2222222222222222", projectName: "beta", oldestAskedAt: q2.askedAt, questions: [q2] },
    ],
  });
}

it("tracks in-memory questions, per-agent decisions and post-deny state, scopes feedback per agent, and wipes on clearAll", () => {
  const store = createQuestionStore();
  const q1 = QuestionIdSchema.parse("q:aaa111222333");
  const q2 = QuestionIdSchema.parse("q:bbb444555666");

  store.replaceFromList(makeSampleList());
  expect(store.getSnapshot().questions).toHaveLength(2);
  expect(store.beginSubmitting(q1)).toBe(true);
  expect(store.beginSubmitting(q1)).toBe(false);
  expect(store.beginSubmitting(q2)).toBe(true);
  expect(store.getSnapshot().submittingIds.has(q1)).toBe(true);

  store.finishSubmitting(q1);
  expect(store.getSnapshot().submittingIds.has(q1)).toBe(false);
  expect(store.beginSubmitting(q1)).toBe(true);

  store.removeQuestion(q1);
  expect(store.getSnapshot().questions).toHaveLength(1);
  expect(store.getSnapshot().questions[0]?.id).toBe(q2);

  store.setFeedback({ kind: "already_answered", questionId: q1, agentId: "m1:t1" });
  store.setFeedback({ kind: "withdrawn", questionId: q2, agentId: "m1:t2" });
  expect(store.getSnapshot().feedbackByAgent["m1:t1"]).toEqual({ kind: "already_answered", questionId: q1, agentId: "m1:t1" });
  expect(store.getSnapshot().feedbackByAgent["m1:t2"]).toEqual({ kind: "withdrawn", questionId: q2, agentId: "m1:t2" });

  store.recordApprovalDecision("m1:t1", { id: q1, kind: "denied", summary: "pnpm test", sessionId: null, afterBlockId: null });
  store.setPostDenyPrompt("m1:t1", q1);
  expect(store.getSnapshot().decisionsByAgent["m1:t1"]).toEqual([{ id: q1, kind: "denied", summary: "pnpm test", sessionId: null, afterBlockId: null }]);
  expect(store.getSnapshot().postDenyByAgent["m1:t1"]).toBe(q1);

  store.setPostDenyPrompt("m1:t1", null);
  expect(store.getSnapshot().postDenyByAgent["m1:t1"]).toBeUndefined();

  store.dismissAgentFeedback("m1:t1");
  expect(store.getSnapshot().feedbackByAgent["m1:t1"]).toBeUndefined();
  expect(store.getSnapshot().feedbackByAgent["m1:t2"]).toEqual({ kind: "withdrawn", questionId: q2, agentId: "m1:t2" });

  store.dismissAgentFeedback("m1:t2");
  expect(store.getSnapshot().feedbackByAgent["m1:t2"]).toBeUndefined();

  store.clearAll();
  expect(store.getSnapshot().questions).toHaveLength(0);
  expect(store.getSnapshot().errorCode).toBeNull();
  expect(store.getSnapshot().submittingIds.size).toBe(0);
  expect(store.getSnapshot().decisionsByAgent).toEqual({});
  expect(store.getSnapshot().postDenyByAgent).toEqual({});
});

it("selects earliest pending approval per agent and formats decision summary fallback", () => {
  const parsed = ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-07T10:10:00.000Z",
    totalCount: 3,
    questions: [
      {
        id: "q:second222222", questionNumber: 3, source: "hook", answerableOnBoard: true,
        kind: "approval", agentId: "m1:t1", agentName: "claude-a", provider: "claude_code",
        machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111",
        projectName: "alpha", isWorkerRole: false, askedAt: "2026-12-07T10:02:00.000Z",
        approval: { toolName: "Write", summary: null, command: null, inputPreview: "notes.md", suggestions: [] },
      },
      {
        id: "q:first1111111", questionNumber: 1, source: "hook", answerableOnBoard: true,
        kind: "approval", agentId: "m1:t1", agentName: "claude-a", provider: "claude_code",
        machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111",
        projectName: "alpha", isWorkerRole: false, askedAt: "2026-12-07T10:01:00.000Z",
        approval: { toolName: "Bash", summary: "Run lint", command: "pnpm lint", inputPreview: null, suggestions: [] },
      },
      {
        id: "q:fallback3333", questionNumber: 4, source: "observed", answerableOnBoard: false,
        kind: "approval", agentId: "m1:t9", agentName: "agy-b", provider: "agy",
        machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111",
        projectName: "alpha", isWorkerRole: false, askedAt: "2026-12-07T10:03:00.000Z",
        approval: { toolName: "permission", summary: "Approve", command: null, inputPreview: null, suggestions: [] },
      },
    ],
    groups: [],
  });

  const [qSecond, qFirst, qFallback] = parsed.questions;
  if (qSecond === undefined || qFirst === undefined || qFallback === undefined) throw new Error("missing sample questions");
  expect(selectEarliestPendingApproval(parsed.questions, "m1:t1")?.id).toBe("q:first1111111");
  expect(selectEarliestPendingApproval(parsed.questions, "m1:t8")).toBeNull();
  expect(selectEarliestPendingDockQuestion(parsed.questions, "m1:t1")?.id).toBe("q:first1111111");
  expect(formatApprovalDecisionSummary(qFirst)).toBe("pnpm lint");
  expect(formatApprovalDecisionSummary(qSecond)).toBe("notes.md");
  expect(formatApprovalDecisionSummary(qFallback)).toBe("permission");
});

it("selects earliest pending dock question ignoring login, and prioritizes machine-wide login over single-AI login", () => {
  const base = { source: "hook", answerableOnBoard: true, agentId: "m1:t1", agentName: "claude-a", provider: "claude_code", machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111", projectName: "alpha", isWorkerRole: false } as const;
  const parsed = ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-07T10:10:00.000Z", totalCount: 5, groups: [],
    questions: [
      { ...base, id: "q:login0000000", questionNumber: 1, source: "observed", answerableOnBoard: false, kind: "login", askedAt: "2026-12-07T10:00:00.000Z", login: { scope: "agent", reason: "Expired" } },
      { ...base, id: "q:approval2222", questionNumber: 3, kind: "approval", askedAt: "2026-12-07T10:02:00.000Z", approval: { toolName: "Bash", summary: "Run test", command: "pnpm test", inputPreview: null, suggestions: [] } },
      { ...base, id: "q:askuser11111", questionNumber: 2, kind: "ask_user", askedAt: "2026-12-07T10:01:00.000Z", askUser: { items: [{ question: "Mode?", multiSelect: false, allowFreeText: false, options: [{ label: "Fast" }] }] } },
      { id: "q:login_m1_all", questionNumber: 4, source: "observed", answerableOnBoard: false, kind: "login", agentId: null, agentName: null, provider: null, machineCode: "m1", machineLabel: "dev-1", projectId: null, projectName: null, isWorkerRole: false, askedAt: "2026-12-07T10:03:00.000Z", login: { scope: "machine", reason: "Machine auth" } },
      { id: "q:login_m2_all", questionNumber: 5, source: "observed", answerableOnBoard: false, kind: "login", agentId: null, agentName: null, provider: null, machineCode: "m2", machineLabel: "dev-2", projectId: null, projectName: null, isWorkerRole: false, askedAt: "2026-12-07T09:59:00.000Z", login: { scope: "machine", reason: "Other machine" } },
    ],
  });
  expect(selectEarliestPendingDockQuestion(parsed.questions, "m1:t1")?.id).toBe("q:askuser11111");
  expect(selectEarliestPendingLoginQuestion(parsed.questions, "m1:t1", "m1")?.id).toBe("q:login_m1_all");
  expect(selectEarliestPendingLoginQuestion(parsed.questions, "m1:t9", "m1")?.id).toBe("q:login_m1_all");
  expect(selectEarliestPendingLoginQuestion(parsed.questions.filter((q) => q.id !== "q:login_m1_all"), "m1:t1", "m1")?.id).toBe("q:login0000000");
  expect(selectEarliestPendingLoginQuestion(parsed.questions, "m3:t1", "m3")).toBeNull();
});

it("validates multi-question ask_user drafts for single-select, multi-select, and free text", () => {
  const items: readonly AskUserQuestionItem[] = [
    { question: "Pick database", multiSelect: false, allowFreeText: true, options: [{ label: "SQLite" }, { label: "Postgres" }] },
    { question: "Pick targets", multiSelect: true, allowFreeText: true, options: [{ label: "Linux" }, { label: "macOS" }] },
  ];
  expect(countUnansweredAskItems(items, {})).toBe(2);
  expect(buildAskUserSubmitPayload(items, {})).toBeNull();

  let d0 = toggleAskOptionInDraft(EMPTY_ASK_DRAFT, "SQLite", false);
  expect(d0.selectedLabels).toEqual(["SQLite"]);
  d0 = updateAskFreeTextInDraft(d0, "DuckDB", false);
  expect(d0.selectedLabels).toEqual([]);
  expect(d0.freeText).toBe("DuckDB");

  let d1 = toggleAskOptionInDraft(EMPTY_ASK_DRAFT, "Linux", true);
  d1 = toggleAskOptionInDraft(d1, "macOS", true);
  d1 = updateAskFreeTextInDraft(d1, "BSD", true);

  const drafts = { 0: d0, 1: d1 };
  expect(countUnansweredAskItems(items, drafts)).toBe(0);
  expect(buildAskUserSubmitPayload(items, drafts)).toEqual({
    kind: "ask_user",
    answers: [
      { question: "Pick database", selectedLabels: [], freeText: "DuckDB" },
      { question: "Pick targets", selectedLabels: ["Linux", "macOS"], freeText: "BSD" },
    ],
  });
});

it("bumps questionsSyncTrigger on questions_changed and SSE reconnect to connected", () => {
  const board = createBoardStore();
  board.setConnectionState("connecting");
  expect(board.getSnapshot().questionsSyncTrigger).toBe(0);
  board.setConnectionState("connected");
  expect(board.getSnapshot().questionsSyncTrigger).toBe(1);

  const snap = Segment5BoardEventSchema.parse({ kind: "snapshot", seq: 3, serverTime: "2026-12-07T10:10:00.000Z", reason: "initial", projects: [] });
  expect(board.applyEvent(snap)).toBe("applied");
  expect(board.getSnapshot().questionsSyncTrigger).toBe(2);

  const changed = Segment5BoardEventSchema.parse({ kind: "questions_changed", seq: 3, serverTime: "2026-12-07T10:10:01.000Z", pendingCount: 4, changeKind: "registered", questionId: "q:aaa111222333" });
  expect(board.applyEvent(changed)).toBe("applied");
  expect(board.getSnapshot().lastAppliedDurableSeq).toBe(3);
  expect(board.getSnapshot().questionsSyncTrigger).toBe(3);

  board.setConnectionState("reconnecting");
  board.setConnectionState("connected");
  expect(board.getSnapshot().questionsSyncTrigger).toBe(4);
});

function makeStoreApproval(id: string, agentId: string, questionNumber: number) {
  return {
    id, questionNumber, source: "hook" as const, answerableOnBoard: true, kind: "approval" as const,
    agentId, agentName: "claude-a", provider: "claude_code" as const, machineCode: "m1", machineLabel: null,
    projectId: "repo:1111111111111111", projectName: "alpha", isWorkerRole: false, askedAt: "2026-12-07T10:00:00.000Z",
    approval: { toolName: "Bash", summary: "Run tests", command: "pnpm test", inputPreview: null, suggestions: [] },
  };
}

function makeStoreAskUser(id: string, agentId: string, questionNumber: number) {
  return {
    id, questionNumber, source: "hook" as const, answerableOnBoard: true, kind: "ask_user" as const,
    agentId, agentName: "claude-a", provider: "claude_code" as const, machineCode: "m1", machineLabel: null,
    projectId: "repo:1111111111111111", projectName: "alpha", isWorkerRole: false, askedAt: "2026-12-07T10:01:00.000Z",
    askUser: { items: [{ question: "Mode?", multiSelect: false, allowFreeText: false, options: [{ label: "Fast" }] }] },
  };
}

function parseQuestionsList(questions: readonly unknown[], serverTime = "2026-12-07T10:10:00.000Z"): ListQuestionsOutput {
  return ListQuestionsOutputSchema.parse({ serverTime, totalCount: questions.length, questions, groups: [] });
}

it("clears postDenyByAgent when queued or new approvals exist for the same agent and keeps it when other agents receive approvals", () => {
  const store = createQuestionStore();
  const q1 = QuestionIdSchema.parse("q:aaa111222333");
  const q2 = QuestionIdSchema.parse("q:ccc777888999");
  const qOtherAgent = QuestionIdSchema.parse("q:ddd000111222");

  store.replaceFromList(parseQuestionsList([makeStoreApproval(q1, "m1:t1", 1), makeStoreApproval(q2, "m1:t1", 2)]));
  store.removeQuestion(q1);
  store.setPostDenyPrompt("m1:t1", q1);
  expect(store.getSnapshot().postDenyByAgent["m1:t1"]).toBeUndefined();

  store.removeQuestion(q2);
  store.setPostDenyPrompt("m1:t1", q2);
  expect(store.getSnapshot().postDenyByAgent["m1:t1"]).toBe(q2);

  store.replaceFromList(parseQuestionsList([makeStoreApproval(qOtherAgent, "m1:t2", 3)], "2026-12-07T10:10:05.000Z"));
  expect(store.getSnapshot().postDenyByAgent["m1:t1"]).toBe(q2);

  store.replaceFromList(parseQuestionsList([makeStoreApproval(q1, "m1:t1", 4)], "2026-12-07T10:10:10.000Z"));
  expect(store.getSnapshot().postDenyByAgent["m1:t1"]).toBeUndefined();
});

it("clears postDenyByAgent for approval + ask_user mixed queue and arriving ask_user", () => {
  const store = createQuestionStore();
  const qApproval1 = QuestionIdSchema.parse("q:aaa111222333");
  const qApproval2 = QuestionIdSchema.parse("q:bbb444555666");
  const qAskSameAgent = QuestionIdSchema.parse("q:ccc777888999");
  const qAskOtherAgent = QuestionIdSchema.parse("q:ddd000111222");

  store.replaceFromList(parseQuestionsList([makeStoreApproval(qApproval1, "m1:t1", 1), makeStoreAskUser(qAskSameAgent, "m1:t1", 2)]));
  store.removeQuestion(qApproval1);
  store.setPostDenyPrompt("m1:t1", qApproval1);
  expect(store.getSnapshot().postDenyByAgent["m1:t1"]).toBeUndefined();

  store.replaceFromList(parseQuestionsList([makeStoreApproval(qApproval2, "m1:t1", 3)], "2026-12-07T10:10:01.000Z"));
  store.removeQuestion(qApproval2);
  store.setPostDenyPrompt("m1:t1", qApproval2);
  expect(store.getSnapshot().postDenyByAgent["m1:t1"]).toBe(qApproval2);

  store.replaceFromList(parseQuestionsList([makeStoreAskUser(qAskOtherAgent, "m1:t2", 4)], "2026-12-07T10:10:02.000Z"));
  expect(store.getSnapshot().postDenyByAgent["m1:t1"]).toBe(qApproval2);

  store.replaceFromList(parseQuestionsList([makeStoreAskUser(qAskSameAgent, "m1:t1", 5)], "2026-12-07T10:10:03.000Z"));
  expect(store.getSnapshot().postDenyByAgent["m1:t1"]).toBeUndefined();
});
