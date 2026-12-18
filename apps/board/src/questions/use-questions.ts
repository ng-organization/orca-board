import {
  ListQuestionsOutputSchema,
  type AgentId,
  type ListQuestionsOutput,
  type QuestionId,
  type SubmitQuestionAnswerPayload,
} from "@orca-board/contract";
import { useCallback, useEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import {
  classifyApiError,
  extractAlreadyResolvedStatus,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../shared/api/api-client.ts";
import {
  formatApprovalDecisionSummary,
  type QuestionStore,
  type QuestionStoreSnapshot,
} from "./question-store.ts";

export interface UseQuestionsControllerParams {
  readonly token: string | null;
  readonly questionsSyncTrigger: number;
  readonly apiBundle: BoardApiClientBundle;
  readonly questionStore: QuestionStore;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

export interface QuestionsController {
  readonly snapshot: QuestionStoreSnapshot;
  readonly refresh: () => void;
  readonly submitAnswer: (
    questionId: QuestionId,
    answer: SubmitQuestionAnswerPayload,
  ) => void;
  readonly dismissAgentFeedback: (agentId: AgentId) => void;
  readonly dismissListError: () => void;
  readonly clearPostDenyPrompt: (agentId: AgentId) => void;
}

interface QuestionsRuntimeRefs {
  token: string | null;
  requestSeq: number;
  inFlight: boolean;
  queued: boolean;
  onUnauthorized: () => void;
  onVersionMismatch: () => void;
}

type FetchListOutcome =
  | { readonly ok: true; readonly data: ListQuestionsOutput }
  | { readonly ok: false; readonly code: BoardApiErrorCode };

async function fetchQuestionsListSafe(
  apiBundle: BoardApiClientBundle,
): Promise<FetchListOutcome> {
  try {
    const raw = await apiBundle.client.questions.list();
    const parsed = ListQuestionsOutputSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, code: "INTERNAL_ERROR" };
    }
    return { ok: true, data: parsed.data };
  } catch (err: unknown) {
    return { ok: false, code: classifyApiError(err) };
  }
}

function isRefreshStale(state: QuestionsRuntimeRefs, seq: number): boolean {
  return state.token === null || state.requestSeq !== seq;
}

function shouldDrainMore(state: QuestionsRuntimeRefs): boolean {
  return state.queued && state.token !== null;
}

async function runSingleQuestionRefresh(
  apiBundle: BoardApiClientBundle,
  questionStore: QuestionStore,
  state: QuestionsRuntimeRefs,
): Promise<void> {
  if (state.token === null) return;
  const seq = state.requestSeq + 1;
  state.requestSeq = seq;
  const outcome = await fetchQuestionsListSafe(apiBundle);
  if (isRefreshStale(state, seq)) return;
  if (outcome.ok) {
    questionStore.replaceFromList(outcome.data);
    return;
  }
  if (outcome.code === "UNAUTHORIZED") {
    state.onUnauthorized();
    return;
  }
  if (outcome.code === "CONTRACT_VERSION_MISMATCH") {
    state.onVersionMismatch();
    return;
  }
  questionStore.setError(outcome.code);
}

async function drainRefreshLoop(
  apiBundle: BoardApiClientBundle,
  questionStore: QuestionStore,
  state: QuestionsRuntimeRefs,
): Promise<void> {
  try {
    let shouldContinue = true;
    while (shouldContinue) {
      state.queued = false;
      await runSingleQuestionRefresh(apiBundle, questionStore, state);
      shouldContinue = shouldDrainMore(state);
    }
  } finally {
    state.inFlight = false;
  }
}

type SubmitAnswerOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: BoardApiErrorCode;
      readonly resolvedStatus: "answered" | "cancelled" | null;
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
      resolvedStatus: extractAlreadyResolvedStatus(err),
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
  if (outcome.code === "QUESTION_ALREADY_RESOLVED") {
    questionStore.removeQuestion(questionId);
    questionStore.setFeedback({
      kind: outcome.resolvedStatus === "answered" ? "already_answered" : "withdrawn",
      questionId,
      agentId,
    });
    triggerRefresh();
    return;
  }
  if (outcome.code === "QUESTION_NOT_FOUND") {
    questionStore.removeQuestion(questionId);
    questionStore.setFeedback({ kind: "withdrawn", questionId, agentId });
    triggerRefresh();
    return;
  }
  questionStore.setFeedback({
    kind: "error",
    questionId,
    agentId,
    errorCode: outcome.code,
  });
}

function applySubmitSuccess(params: {
  readonly questionStore: QuestionStore;
  readonly questionId: QuestionId;
  readonly agentId: AgentId | null;
  readonly approvalSummary: string;
  readonly answer: SubmitQuestionAnswerPayload;
  readonly triggerRefresh: () => void;
}): void {
  const { questionStore, questionId, agentId, approvalSummary, answer, triggerRefresh } = params;
  questionStore.removeQuestion(questionId);
  if (agentId !== null) {
    questionStore.dismissAgentFeedback(agentId);
    if (answer.kind === "approval") {
      questionStore.recordApprovalDecision(agentId, {
        id: questionId,
        kind: answer.decision === "allow" ? "approved" : "denied",
        summary: approvalSummary,
      });
      questionStore.setPostDenyPrompt(agentId, answer.decision === "deny");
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
  readonly answer: SubmitQuestionAnswerPayload;
  readonly triggerRefresh: () => void;
}): Promise<void> {
  const { apiBundle, questionStore, state, questionId, agentId, approvalSummary, answer, triggerRefresh } = params;
  try {
    const outcome = await submitAnswerSafe(apiBundle, questionId, answer);
    if (state.token === null) return;
    if (outcome.ok) {
      applySubmitSuccess({ questionStore, questionId, agentId, approvalSummary, answer, triggerRefresh });
      return;
    }
    applySubmitFailure(outcome, questionId, agentId, questionStore, triggerRefresh, state);
  } finally {
    questionStore.finishSubmitting(questionId);
  }
}

function useQuestionsRefresh(
  apiBundle: BoardApiClientBundle,
  questionStore: QuestionStore,
  stateRef: RefObject<QuestionsRuntimeRefs>,
): () => void {
  return useCallback((): void => {
    const state = stateRef.current;
    if (state.token === null) return;
    if (state.inFlight) {
      state.queued = true;
      return;
    }
    state.inFlight = true;
    drainRefreshLoop(apiBundle, questionStore, state).catch((err: unknown) => {
      questionStore.setError(classifyApiError(err));
    });
  }, [apiBundle, questionStore, stateRef]);
}

export function useQuestionsController(
  params: UseQuestionsControllerParams,
): QuestionsController {
  const { token, questionsSyncTrigger, apiBundle, questionStore } = params;
  const snapshot = useSyncExternalStore(
    (listener) => questionStore.subscribe(listener),
    () => questionStore.getSnapshot(),
  );
  const stateRef = useRef<QuestionsRuntimeRefs>({
    token,
    requestSeq: 0,
    inFlight: false,
    queued: false,
    onUnauthorized: params.onUnauthorized,
    onVersionMismatch: params.onVersionMismatch,
  });

  useEffect(() => {
    stateRef.current.token = token;
    stateRef.current.onUnauthorized = params.onUnauthorized;
    stateRef.current.onVersionMismatch = params.onVersionMismatch;
  });

  const refresh = useQuestionsRefresh(apiBundle, questionStore, stateRef);

  useEffect(() => {
    if (token === null) {
      stateRef.current.requestSeq += 1;
      stateRef.current.queued = false;
      questionStore.clearAll();
      return;
    }
    if (questionsSyncTrigger > 0) refresh();
  }, [token, questionsSyncTrigger, questionStore, refresh]);

  const submitAnswer = useCallback(
    (questionId: QuestionId, answer: SubmitQuestionAnswerPayload): void => {
      const state = stateRef.current;
      if (state.token === null || !questionStore.beginSubmitting(questionId)) return;
      const target = questionStore.getSnapshot().questions.find((q) => q.id === questionId) ?? null;
      const agentId = target?.agentId ?? null;
      const approvalSummary = target !== null ? formatApprovalDecisionSummary(target) : "";
      executeSubmitAnswer({
        apiBundle, questionStore, state, questionId, agentId, approvalSummary, answer, triggerRefresh: refresh,
      }).catch((err: unknown) => {
        questionStore.setFeedback({ kind: "error", questionId, agentId, errorCode: classifyApiError(err) });
      });
    },
    [apiBundle, questionStore, refresh],
  );

  const dismissAgentFeedback = useCallback(
    (agentId: AgentId): void => { questionStore.dismissAgentFeedback(agentId); },
    [questionStore],
  );
  const dismissListError = useCallback((): void => { questionStore.setError(null); }, [questionStore]);
  const clearPostDenyPrompt = useCallback(
    (agentId: AgentId): void => { questionStore.setPostDenyPrompt(agentId, false); },
    [questionStore],
  );

  return { snapshot, refresh, submitAnswer, dismissAgentFeedback, dismissListError, clearPostDenyPrompt };
}
