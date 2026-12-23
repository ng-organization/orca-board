import {
  ListQuestionsOutputSchema,
  type AgentId,
  type ListQuestionsOutput,
  type QuestionId,
  type SubmitQuestionAnswerPayload,
} from "@orca-board/contract";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type RefObject } from "react";
import {
  classifyApiError,
  extractInternalErrorDetail,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
  type InternalErrorDetail,
} from "../shared/api/api-client.ts";
import { subscribeForegroundReturn } from "../shared/api/foreground-wake.ts";
import { applyQuestionFocus, questionFocus } from "../alerts/question-focus.ts";
import {
  type ApprovalDecisionAnchor,
  type QuestionStore,
  type QuestionStoreSnapshot,
} from "./question-store.ts";
import {
  dispatchSubmitAnswer,
  type QuestionsRuntimeRefs,
} from "./question-submit.ts";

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
    approvalAnchor?: ApprovalDecisionAnchor,
  ) => void;
  readonly dismissAgentFeedback: (agentId: AgentId) => void;
  readonly dismissListError: () => void;
  readonly clearPostDenyPrompt: (agentId: AgentId) => void;
}

type FetchListOutcome =
  | { readonly ok: true; readonly data: ListQuestionsOutput }
  | { readonly ok: false; readonly code: BoardApiErrorCode; readonly detail: InternalErrorDetail | null };

async function fetchQuestionsListSafe(
  apiBundle: BoardApiClientBundle,
): Promise<FetchListOutcome> {
  try {
    const raw = await apiBundle.client.questions.list();
    const parsed = ListQuestionsOutputSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, code: "INTERNAL_ERROR", detail: null };
    }
    return { ok: true, data: parsed.data };
  } catch (err: unknown) {
    return { ok: false, code: classifyApiError(err), detail: extractInternalErrorDetail(err) };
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
  const focusAtRequest = questionFocus.getSnapshot();
  const outcome = await fetchQuestionsListSafe(apiBundle);
  if (isRefreshStale(state, seq)) return;
  if (outcome.ok) {
    questionStore.replaceFromList(outcome.data);
    questionFocus.settle(focusAtRequest, outcome.data.questions);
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
  questionStore.setError(outcome.code, outcome.detail);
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
      questionStore.setError(classifyApiError(err), extractInternalErrorDetail(err));
    });
  }, [apiBundle, questionStore, stateRef]);
}

/** Shows the question a tapped alert named, asking for a new list when the present one does not hold it yet. */
function useFocusedSnapshot(questionStore: QuestionStore, token: string | null, refresh: () => void): QuestionStoreSnapshot {
  const snapshot = useSyncExternalStore(
    (listener) => questionStore.subscribe(listener),
    () => questionStore.getSnapshot(),
  );
  const focus = useSyncExternalStore(
    (listener) => questionFocus.subscribe(listener),
    () => questionFocus.getSnapshot(),
  );
  useEffect(() => {
    if (focus === null || token === null) return;
    if (!questionStore.getSnapshot().questions.some((question) => question.id === focus.questionId)) refresh();
  }, [focus, questionStore, refresh, token]);
  return useMemo(() => applyQuestionFocus(snapshot, focus), [focus, snapshot]);
}

export function useQuestionsController(
  params: UseQuestionsControllerParams,
): QuestionsController {
  const { token, questionsSyncTrigger, apiBundle, questionStore } = params;
  const stateRef = useRef<QuestionsRuntimeRefs>({
    token, requestSeq: 0, inFlight: false, queued: false,
    onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch,
  });

  useEffect(() => {
    stateRef.current.token = token;
    stateRef.current.onUnauthorized = params.onUnauthorized;
    stateRef.current.onVersionMismatch = params.onVersionMismatch;
  });

  const refresh = useQuestionsRefresh(apiBundle, questionStore, stateRef);
  const snapshot = useFocusedSnapshot(questionStore, token, refresh);

  useEffect(() => {
    if (token === null) {
      stateRef.current.requestSeq += 1;
      stateRef.current.queued = false;
      questionStore.clearAll();
      return;
    }
    if (questionsSyncTrigger > 0) refresh();
  }, [token, questionsSyncTrigger, questionStore, refresh]);

  useEffect(() => {
    if (token === null) return;
    return subscribeForegroundReturn(() => {
      if (questionStore.getSnapshot().errorCode === "NETWORK_ERROR") {
        refresh();
      }
    });
  }, [token, questionStore, refresh]);

  const submitAnswer = useCallback(
    (
      questionId: QuestionId,
      answer: SubmitQuestionAnswerPayload,
      approvalAnchor: ApprovalDecisionAnchor = { sessionId: null, afterBlockId: null },
    ): void => {
      dispatchSubmitAnswer({
        apiBundle, questionStore, state: stateRef.current,
        questionId, answer, approvalAnchor, triggerRefresh: refresh,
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
    (agentId: AgentId): void => { questionStore.setPostDenyPrompt(agentId, null); },
    [questionStore],
  );

  return { snapshot, refresh, submitAnswer, dismissAgentFeedback, dismissListError, clearPostDenyPrompt };
}
