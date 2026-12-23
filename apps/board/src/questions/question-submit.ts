import type {
  AgentId,
  ObservedScreenMismatchReason,
  QuestionId,
  SubmitQuestionAnswerPayload,
} from "@orca-board/contract";
import {
  classifyApiError,
  extractAlreadyResolvedStatus,
  extractInternalErrorDetail,
  extractObservedScreenMismatchReason,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
  type InternalErrorDetail,
} from "../shared/api/api-client.ts";
import {
  formatApprovalDecisionSummary,
  type ApprovalDecisionAnchor,
  type QuestionStore,
} from "./question-store.ts";

export interface QuestionsRuntimeRefs {
  token: string | null;
  requestSeq: number;
  inFlight: boolean;
  queued: boolean;
  onUnauthorized: () => void;
  onVersionMismatch: () => void;
}

type SubmitAnswerOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: BoardApiErrorCode;
      readonly detail: InternalErrorDetail | null;
      readonly resolvedStatus: "answered" | "cancelled" | null;
      readonly mismatchReason: ObservedScreenMismatchReason | null;
    };

async function submitAnswerSafe(
  apiBundle: BoardApiClientBundle,
  questionId: QuestionId,
  answer: SubmitQuestionAnswerPayload,
): Promise<SubmitAnswerOutcome> {
  try {
    await apiBundle.client.questions.answer({ questionId, answer });
    return { ok: true };
  } catch (err: unknown) {
    return {
      ok: false,
      code: classifyApiError(err),
      detail: extractInternalErrorDetail(err),
      resolvedStatus: extractAlreadyResolvedStatus(err),
      mismatchReason: extractObservedScreenMismatchReason(err),
    };
  }
}

function applySubmitFailure(
  outcome: Exclude<SubmitAnswerOutcome, { readonly ok: true }>,
  questionId: QuestionId,
  agentId: AgentId | null,
  questionStore: QuestionStore,
  triggerRefresh: () => void,
  state: QuestionsRuntimeRefs,
): void {
  if (outcome.code === "UNAUTHORIZED") {
    state.onUnauthorized();
    return;
  }
  if (outcome.code === "CONTRACT_VERSION_MISMATCH") {
    state.onVersionMismatch();
    return;
  }
  if (outcome.code === "QUESTION_ALREADY_RESOLVED" || outcome.code === "QUESTION_NOT_FOUND") {
    questionStore.removeQuestion(questionId);
    if (agentId !== null) {
      questionStore.setPostDenyPrompt(agentId, null);
    }
    const kind =
      outcome.code === "QUESTION_ALREADY_RESOLVED" && outcome.resolvedStatus === "answered"
        ? "already_answered"
        : "withdrawn";
    questionStore.setFeedback({ kind, questionId, agentId });
    triggerRefresh();
    return;
  }
  questionStore.setFeedback({
    kind: "error",
    questionId,
    agentId,
    errorCode: outcome.code,
    ...(outcome.detail !== null ? { errorDetail: outcome.detail } : {}),
    ...(outcome.mismatchReason !== null ? { mismatchReason: outcome.mismatchReason } : {}),
  });
  // The old card stays until the new list replaces it, so the message box does not flash up in between.
  if (outcome.code === "QUESTION_CHANGED") triggerRefresh();
}

function applySubmitSuccess(params: {
  readonly questionStore: QuestionStore;
  readonly questionId: QuestionId;
  readonly agentId: AgentId | null;
  readonly approvalSummary: string;
  readonly approvalAnchor: ApprovalDecisionAnchor;
  readonly answer: SubmitQuestionAnswerPayload;
  readonly triggerRefresh: () => void;
}): void {
  const { questionStore, questionId, agentId, approvalSummary, approvalAnchor, answer, triggerRefresh } = params;
  questionStore.removeQuestion(questionId);
  if (agentId !== null) {
    questionStore.dismissAgentFeedback(agentId);
    if (answer.kind === "approval") {
      questionStore.recordApprovalDecision(agentId, {
        id: questionId,
        kind: answer.decision === "allow" ? "approved" : "denied",
        summary: approvalSummary,
        sessionId: approvalAnchor.sessionId,
        afterBlockId: approvalAnchor.afterBlockId,
      });
      questionStore.setPostDenyPrompt(agentId, answer.decision === "deny" ? questionId : null);
    } else {
      questionStore.setPostDenyPrompt(agentId, null);
    }
  }
  triggerRefresh();
}

async function executeSubmitAnswer(params: {
  readonly apiBundle: BoardApiClientBundle;
  readonly questionStore: QuestionStore;
  readonly state: QuestionsRuntimeRefs;
  readonly questionId: QuestionId;
  readonly agentId: AgentId | null;
  readonly approvalSummary: string;
  readonly approvalAnchor: ApprovalDecisionAnchor;
  readonly answer: SubmitQuestionAnswerPayload;
  readonly triggerRefresh: () => void;
}): Promise<void> {
  const {
    apiBundle, questionStore, state, questionId, agentId,
    approvalSummary, approvalAnchor, answer, triggerRefresh,
  } = params;
  try {
    const outcome = await submitAnswerSafe(apiBundle, questionId, answer);
    if (state.token === null) return;
    if (outcome.ok) {
      applySubmitSuccess({
        questionStore, questionId, agentId, approvalSummary, approvalAnchor, answer, triggerRefresh,
      });
      return;
    }
    applySubmitFailure(outcome, questionId, agentId, questionStore, triggerRefresh, state);
  } finally {
    questionStore.finishSubmitting(questionId);
  }
}

export function dispatchSubmitAnswer(params: {
  readonly apiBundle: BoardApiClientBundle;
  readonly questionStore: QuestionStore;
  readonly state: QuestionsRuntimeRefs;
  readonly questionId: QuestionId;
  readonly answer: SubmitQuestionAnswerPayload;
  readonly approvalAnchor: ApprovalDecisionAnchor;
  readonly triggerRefresh: () => void;
}): void {
  const { apiBundle, questionStore, state, questionId, answer, approvalAnchor, triggerRefresh } = params;
  if (state.token === null || !questionStore.beginSubmitting(questionId)) return;
  const target = questionStore.getSnapshot().questions.find((q) => q.id === questionId) ?? null;
  const agentId = target?.agentId ?? null;
  const approvalSummary = target !== null ? formatApprovalDecisionSummary(target) : "";
  executeSubmitAnswer({
    apiBundle, questionStore, state, questionId, agentId, approvalSummary, approvalAnchor, answer, triggerRefresh,
  }).catch((err: unknown) => {
    const detail = extractInternalErrorDetail(err);
    questionStore.setFeedback({
      kind: "error",
      questionId,
      agentId,
      errorCode: classifyApiError(err),
      ...(detail !== null ? { errorDetail: detail } : {}),
    });
  });
}
