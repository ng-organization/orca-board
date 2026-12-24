import type {
  AgentId,
  ConversationSessionId,
  ListQuestionsOutput,
  ObservedScreenMismatchReason,
  PendingQuestion,
  QuestionId,
} from "@orca-board/contract";
import type { BoardApiErrorCode, InternalErrorDetail } from "../shared/api/api-client.ts";
import { ObservableState } from "../shared/store/observable-store.ts";

export type QuestionFeedbackNotice =
  | { readonly kind: "already_answered"; readonly questionId: QuestionId; readonly agentId: AgentId | null }
  | { readonly kind: "withdrawn"; readonly questionId: QuestionId; readonly agentId: AgentId | null }
  | {
      readonly kind: "error";
      readonly questionId: QuestionId;
      readonly agentId: AgentId | null;
      readonly errorCode: BoardApiErrorCode;
      readonly errorDetail?: InternalErrorDetail | null | undefined;
      readonly mismatchReason?: ObservedScreenMismatchReason | null | undefined;
      readonly errorId?: string | null | undefined;
    };

export interface ApprovalDecisionAnchor {
  readonly sessionId: ConversationSessionId | null;
  readonly afterBlockId: string | null;
}

export interface ApprovalDecisionRecord extends ApprovalDecisionAnchor {
  readonly id: QuestionId;
  readonly kind: "approved" | "denied";
  readonly summary: string;
}

export interface QuestionStoreSnapshot {
  readonly questions: readonly PendingQuestion[];
  readonly hasLoaded?: boolean;
  readonly errorCode: BoardApiErrorCode | null;
  readonly errorDetail: InternalErrorDetail | null;
  readonly submittingIds: ReadonlySet<QuestionId>;
  readonly feedbackByAgent: Readonly<Record<string, QuestionFeedbackNotice>>;
  readonly decisionsByAgent: Readonly<Record<string, readonly ApprovalDecisionRecord[]>>;
  readonly postDenyByAgent: Readonly<Record<string, QuestionId>>;
}

export interface QuestionStore {
  getSnapshot(): QuestionStoreSnapshot;
  subscribe(listener: () => void): () => void;
  replaceFromList(output: ListQuestionsOutput): void;
  setError(code: BoardApiErrorCode | null, detail?: InternalErrorDetail | null): void;
  beginSubmitting(questionId: QuestionId): boolean;
  finishSubmitting(questionId: QuestionId): void;
  removeQuestion(questionId: QuestionId): void;
  setFeedback(feedback: QuestionFeedbackNotice): void;
  dismissAgentFeedback(agentId: AgentId): void;
  recordApprovalDecision(agentId: AgentId, record: ApprovalDecisionRecord): void;
  setPostDenyPrompt(agentId: AgentId, deniedQuestionId: QuestionId | null): void;
  clearAll(): void;
}

const EMPTY_SUBMITTING_IDS: ReadonlySet<QuestionId> = new Set();
const EMPTY_FEEDBACK_BY_AGENT: Readonly<Record<string, QuestionFeedbackNotice>> = {};
const EMPTY_DECISIONS_BY_AGENT: Readonly<Record<string, readonly ApprovalDecisionRecord[]>> = {};
const EMPTY_POST_DENY_BY_AGENT: Readonly<Record<string, QuestionId>> = {};

const EMPTY_SNAPSHOT: QuestionStoreSnapshot = {
  questions: [], hasLoaded: false, errorCode: null, errorDetail: null, submittingIds: EMPTY_SUBMITTING_IDS,
  feedbackByAgent: EMPTY_FEEDBACK_BY_AGENT, decisionsByAgent: EMPTY_DECISIONS_BY_AGENT, postDenyByAgent: EMPTY_POST_DENY_BY_AGENT,
};

function hasOtherPendingDockQuestion(
  questions: readonly PendingQuestion[],
  agentId: string,
  excludedQuestionId: QuestionId,
): boolean {
  return questions.some(
    (q) =>
      q.agentId === agentId &&
      (q.kind === "approval" || q.kind === "ask_user") &&
      q.id !== excludedQuestionId,
  );
}

function omitKey<T>(
  record: Readonly<Record<string, T>>,
  targetKey: string,
): Readonly<Record<string, T>> {
  if (record[targetKey] === undefined) return record;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key !== targetKey) next[key] = value;
  }
  return next;
}

export function formatApprovalDecisionSummary(question: PendingQuestion): string {
  const detail = question.approval;
  if (detail === undefined) return "";
  const command = detail.command?.trim() ?? "";
  if (command.length > 0) return command;
  const preview = detail.inputPreview?.trim() ?? "";
  if (preview.length > 0) return preview;
  return detail.toolName;
}

function selectEarliestMatchingQuestion(
  questions: readonly PendingQuestion[],
  predicate: (question: PendingQuestion) => boolean,
): PendingQuestion | null {
  const candidates: Array<{ readonly question: PendingQuestion; readonly index: number }> = [];
  for (const [index, question] of questions.entries()) {
    if (predicate(question)) {
      candidates.push({ question, index });
    }
  }
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]?.question ?? null;
  candidates.sort((left, right) => {
    const leftMs = Date.parse(left.question.askedAt);
    const rightMs = Date.parse(right.question.askedAt);
    if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
      return leftMs - rightMs;
    }
    if (left.question.questionNumber !== right.question.questionNumber) {
      return left.question.questionNumber - right.question.questionNumber;
    }
    return left.index - right.index;
  });
  return candidates[0]?.question ?? null;
}

export function selectEarliestPendingApproval(
  questions: readonly PendingQuestion[],
  agentId: AgentId,
): PendingQuestion | null {
  return selectEarliestMatchingQuestion(
    questions,
    (question) =>
      question.agentId === agentId &&
      question.kind === "approval" &&
      question.approval !== undefined,
  );
}

export function selectEarliestPendingDockQuestion(
  questions: readonly PendingQuestion[],
  agentId: AgentId,
): PendingQuestion | null {
  return selectEarliestMatchingQuestion(
    questions,
    (question) =>
      question.agentId === agentId &&
      ((question.kind === "approval" && question.approval !== undefined) ||
        (question.kind === "ask_user" && question.askUser !== undefined)),
  );
}

export function selectEarliestPendingLoginQuestion(
  questions: readonly PendingQuestion[],
  agentId: AgentId,
  machineCode: string,
): PendingQuestion | null {
  const machineLogin = selectEarliestMatchingQuestion(
    questions,
    (question) =>
      question.kind === "login" &&
      question.login?.scope === "machine" &&
      (question.agentId === agentId ||
        (question.agentId === null &&
          machineCode !== "" &&
          question.machineCode === machineCode)),
  );
  if (machineLogin !== null) return machineLogin;
  return selectEarliestMatchingQuestion(
    questions,
    (question) =>
      question.kind === "login" &&
      question.login !== undefined &&
      question.agentId === agentId,
  );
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
    let nextPostDeny = this.snapshot.postDenyByAgent;
    for (const [agentId, deniedQuestionId] of Object.entries(this.snapshot.postDenyByAgent)) {
      if (hasOtherPendingDockQuestion(output.questions, agentId, deniedQuestionId)) {
        nextPostDeny = omitKey(nextPostDeny, agentId);
      }
    }
    this.setSnapshot({
      ...this.snapshot,
      questions: output.questions,
      hasLoaded: true,
      errorCode: null,
      errorDetail: null,
      postDenyByAgent: nextPostDeny,
    });
  }

  setError(code: BoardApiErrorCode | null, detail: InternalErrorDetail | null = null): void {
    const nextDetail = code === "INTERNAL_ERROR" ? detail : null;
    if (this.snapshot.errorCode === code && this.snapshot.errorDetail === nextDetail) return;
    this.setSnapshot({ ...this.snapshot, errorCode: code, errorDetail: nextDetail });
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
    const nextByAgent = omitKey(this.snapshot.feedbackByAgent, agentId);
    if (nextByAgent === this.snapshot.feedbackByAgent) return;
    this.setSnapshot({ ...this.snapshot, feedbackByAgent: nextByAgent });
  }

  recordApprovalDecision(agentId: AgentId, record: ApprovalDecisionRecord): void {
    const existing = this.snapshot.decisionsByAgent[agentId] ?? [];
    this.setSnapshot({
      ...this.snapshot,
      decisionsByAgent: {
        ...this.snapshot.decisionsByAgent,
        [agentId]: [...existing, record],
      },
    });
  }

  setPostDenyPrompt(agentId: AgentId, deniedQuestionId: QuestionId | null): void {
    if (
      deniedQuestionId !== null &&
      !hasOtherPendingDockQuestion(this.snapshot.questions, agentId, deniedQuestionId)
    ) {
      if (this.snapshot.postDenyByAgent[agentId] === deniedQuestionId) return;
      this.setSnapshot({
        ...this.snapshot,
        postDenyByAgent: { ...this.snapshot.postDenyByAgent, [agentId]: deniedQuestionId },
      });
      return;
    }
    const nextPostDeny = omitKey(this.snapshot.postDenyByAgent, agentId);
    if (nextPostDeny === this.snapshot.postDenyByAgent) return;
    this.setSnapshot({ ...this.snapshot, postDenyByAgent: nextPostDeny });
  }

  clearAll(): void {
    this.inFlightIds.clear();
    this.setSnapshot(EMPTY_SNAPSHOT);
  }
}

export function createQuestionStore(): QuestionStore {
  return new QuestionStoreImpl();
}
