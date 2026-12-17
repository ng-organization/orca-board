import type {
  AgentId,
  ListQuestionsOutput,
  PendingQuestion,
  QuestionId,
} from "@orca-board/contract";
import type { BoardApiErrorCode } from "../shared/api/api-client.ts";
import { ObservableState } from "../shared/store/observable-store.ts";

export type QuestionFeedbackNotice =
  | { readonly kind: "answered"; readonly questionId: QuestionId; readonly agentId: AgentId | null }
  | { readonly kind: "already_answered"; readonly questionId: QuestionId; readonly agentId: AgentId | null }
  | { readonly kind: "withdrawn"; readonly questionId: QuestionId; readonly agentId: AgentId | null }
  | {
      readonly kind: "error";
      readonly questionId: QuestionId;
      readonly agentId: AgentId | null;
      readonly errorCode: BoardApiErrorCode;
    };

export interface QuestionStoreSnapshot {
  readonly questions: readonly PendingQuestion[];
  readonly errorCode: BoardApiErrorCode | null;
  readonly submittingIds: ReadonlySet<QuestionId>;
  readonly feedbackByAgent: Readonly<Record<string, QuestionFeedbackNotice>>;
}

export interface QuestionStore {
  getSnapshot(): QuestionStoreSnapshot;
  subscribe(listener: () => void): () => void;
  replaceFromList(output: ListQuestionsOutput): void;
  setError(code: BoardApiErrorCode | null): void;
  beginSubmitting(questionId: QuestionId): boolean;
  finishSubmitting(questionId: QuestionId): void;
  removeQuestion(questionId: QuestionId): void;
  setFeedback(feedback: QuestionFeedbackNotice): void;
  dismissAgentFeedback(agentId: AgentId): void;
  clearAll(): void;
}

const EMPTY_SUBMITTING_IDS: ReadonlySet<QuestionId> = new Set();
const EMPTY_FEEDBACK_BY_AGENT: Readonly<Record<string, QuestionFeedbackNotice>> = {};

const EMPTY_SNAPSHOT: QuestionStoreSnapshot = {
  questions: [],
  errorCode: null,
  submittingIds: EMPTY_SUBMITTING_IDS,
  feedbackByAgent: EMPTY_FEEDBACK_BY_AGENT,
};

function omitFeedbackForAgent(
  byAgent: Readonly<Record<string, QuestionFeedbackNotice>>,
  agentId: AgentId,
): Readonly<Record<string, QuestionFeedbackNotice>> {
  if (byAgent[agentId] === undefined) return byAgent;
  const next: Record<string, QuestionFeedbackNotice> = {};
  for (const [key, value] of Object.entries(byAgent)) {
    if (key !== agentId) next[key] = value;
  }
  return next;
}

class QuestionStoreImpl
  extends ObservableState<QuestionStoreSnapshot>
  implements QuestionStore
{
  private readonly inFlightIds = new Set<QuestionId>();

  constructor() {
    super(EMPTY_SNAPSHOT);
  }

  replaceFromList(output: ListQuestionsOutput): void {
    this.setSnapshot({
      ...this.snapshot,
      questions: output.questions,
      errorCode: null,
    });
  }

  setError(code: BoardApiErrorCode | null): void {
    if (this.snapshot.errorCode === code) return;
    this.setSnapshot({
      ...this.snapshot,
      errorCode: code,
    });
  }

  beginSubmitting(questionId: QuestionId): boolean {
    if (this.inFlightIds.has(questionId)) {
      return false;
    }
    this.inFlightIds.add(questionId);
    this.setSnapshot({
      ...this.snapshot,
      submittingIds: new Set(this.inFlightIds),
    });
    return true;
  }

  finishSubmitting(questionId: QuestionId): void {
    if (!this.inFlightIds.delete(questionId)) return;
    this.setSnapshot({
      ...this.snapshot,
      submittingIds: new Set(this.inFlightIds),
    });
  }

  removeQuestion(questionId: QuestionId): void {
    const nextQuestions = this.snapshot.questions.filter(
      (q) => q.id !== questionId,
    );
    if (nextQuestions.length === this.snapshot.questions.length) return;
    this.setSnapshot({
      ...this.snapshot,
      questions: nextQuestions,
    });
  }

  setFeedback(feedback: QuestionFeedbackNotice): void {
    if (feedback.agentId === null) return;
    this.setSnapshot({
      ...this.snapshot,
      feedbackByAgent: { ...this.snapshot.feedbackByAgent, [feedback.agentId]: feedback },
    });
  }

  dismissAgentFeedback(agentId: AgentId): void {
    const nextByAgent = omitFeedbackForAgent(this.snapshot.feedbackByAgent, agentId);
    if (nextByAgent === this.snapshot.feedbackByAgent) {
      return;
    }
    this.setSnapshot({ ...this.snapshot, feedbackByAgent: nextByAgent });
  }

  clearAll(): void {
    this.inFlightIds.clear();
    this.setSnapshot(EMPTY_SNAPSHOT);
  }
}

export function createQuestionStore(): QuestionStore {
  return new QuestionStoreImpl();
}
