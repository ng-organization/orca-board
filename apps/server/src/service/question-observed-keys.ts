import type {
  AgentId,
  PendingQuestion,
  QuestionId,
  SubmitQuestionAnswerPayload,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { BoardService } from "./board-service.ts";
import type { AnswerQuestionResult, QuestionServiceError } from "./question-caller-meta.ts";
import type { CollectedObservedQuestions, ObservedReadOnlyReason } from "./question-observed-builder.ts";
import { makeObservedQuestionId } from "./question-helpers.ts";
import type { ScreenAskCardSource } from "./questions/ask-card-answer.ts";
import {
  POST_KEY_MISMATCH_REASONS,
  executeObservedQuestionAnswer,
} from "./question-observed-press.ts";

interface TrackerAnswerParams {
  readonly questionId: QuestionId;
  readonly payload: SubmitQuestionAnswerPayload;
  readonly boardService: BoardService;
  readonly herdrDispatch: HerdrDispatchPort | undefined;
  readonly logger: ServerLogger;
  readonly now: () => Date;
  readonly countPendingInMemory: () => number;
  readonly ensureCollectedOnce: () => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
}

function buildObservedFingerprint(question: PendingQuestion): string {
  return JSON.stringify({
    agentId: question.agentId,
    askedAt: question.askedAt,
    kind: question.kind,
    approval: question.approval ?? null,
    askUser: question.askUser ?? null,
  });
}

function logObservedAnswerFailure(
  logger: ServerLogger,
  err: QuestionServiceError,
  questionId: QuestionId,
  agentId: AgentId | null,
): void {
  const reason = "reason" in err ? err.reason : err.code;
  const keysSent = err.code === "OBSERVED_SCREEN_MISMATCH" && POST_KEY_MISMATCH_REASONS.has(err.reason);
  logger.operation("observed_question_answer_failed", {
    questionId,
    ...(agentId !== null ? { agentId } : {}),
    errorCode: err.code,
    reason,
    keysSent,
  });
}

/** The id a card of this agent has when it comes from the conversation; a card read from the screen has its own. */
function recordCardIdOf(item: PendingQuestion): QuestionId {
  return item.agentId === null ? item.id : makeObservedQuestionId("obs", item.agentId);
}

/** While the conversation cannot be read, a card it gave earlier stays, also over the same card read from the screen. */
function canReuseCachedAnswerable(
  item: PendingQuestion,
  cached: PendingQuestion | undefined,
  observed: CollectedObservedQuestions,
): cached is PendingQuestion {
  return (
    cached !== undefined &&
    (!item.answerableOnBoard || observed.screenCards?.has(item.id) === true) &&
    item.kind !== "login" &&
    observed.extractionUnavailableIds?.has(cached.id) === true &&
    cached.agentId !== null &&
    cached.agentId === item.agentId &&
    cached.askedAt === item.askedAt
  );
}

export class ObservedQuestionTracker {
  private readonly readOnlyIds = new Map<QuestionId, ObservedReadOnlyReason>();
  private readonly screenCards = new Map<QuestionId, ScreenAskCardSource>();
  private readonly answerableById = new Map<QuestionId, PendingQuestion>();
  private readonly agentIdByQuestionId = new Map<QuestionId, AgentId>();
  private readonly answeredFingerprintByAgent = new Map<AgentId, string>();
  private readonly answeredAskedAtByAgent = new Map<AgentId, string>();
  private readonly agentQueues = new Map<AgentId, Promise<void>>();

  clearAgentAnswered(agentId: AgentId): void {
    this.answeredFingerprintByAgent.delete(agentId);
    this.answeredAskedAtByAgent.delete(agentId);
  }

  private isAlreadyAnsweredItem(
    effective: PendingQuestion,
    extractionUnavailable: boolean,
  ): boolean {
    if (effective.agentId === null) return false;
    if (this.answeredFingerprintByAgent.get(effective.agentId) === buildObservedFingerprint(effective)) {
      return true;
    }
    return extractionUnavailable && this.answeredAskedAtByAgent.get(effective.agentId) === effective.askedAt;
  }

  private recordVisibleItem(
    item: PendingQuestion,
    effective: PendingQuestion,
    observed: CollectedObservedQuestions,
  ): void {
    if (effective.answerableOnBoard) {
      this.answerableById.set(effective.id, effective);
      const screenCard = observed.screenCards?.get(effective.id);
      if (screenCard !== undefined) this.screenCards.set(effective.id, screenCard);
      return;
    }
    const readOnlyReason = observed.readOnlyIds.get(item.id);
    if (readOnlyReason !== undefined) {
      this.readOnlyIds.set(item.id, readOnlyReason);
    }
  }

  applyCollected(observed: CollectedObservedQuestions): readonly PendingQuestion[] {
    const previousAnswerable = new Map(this.answerableById);
    this.readOnlyIds.clear();
    this.answerableById.clear();
    this.screenCards.clear();
    this.agentIdByQuestionId.clear();
    const visible: PendingQuestion[] = [];
    for (const item of observed.items) {
      if (item.agentId !== null) this.agentIdByQuestionId.set(item.id, item.agentId);
      const cached = previousAnswerable.get(recordCardIdOf(item));
      const effective = canReuseCachedAnswerable(item, cached, observed) ? cached : item;
      const extractionUnavailable = observed.extractionUnavailableIds?.has(item.id) === true;
      if (this.isAlreadyAnsweredItem(effective, extractionUnavailable)) continue;
      visible.push(effective);
      this.recordVisibleItem(item, effective, observed);
    }
    return visible;
  }

  /** What the board could answer out of this reading. Holds nothing: the same id may still name an earlier card on a phone. */
  peekAnswerableId(observed: CollectedObservedQuestions): QuestionId | null {
    for (const item of observed.items) {
      const cached = this.answerableById.get(recordCardIdOf(item));
      const effective = canReuseCachedAnswerable(item, cached, observed) ? cached : item;
      if (this.isAlreadyAnsweredItem(effective, observed.extractionUnavailableIds?.has(item.id) === true)) continue;
      if (effective.answerableOnBoard) return effective.id;
    }
    return null;
  }

  hasQuestion(questionId: QuestionId): boolean {
    return this.readOnlyIds.has(questionId) || this.answerableById.has(questionId);
  }

  findQuestionIdForAgent(agentId: AgentId): QuestionId | null {
    return [...this.answerableById.values()].find((q) => q.agentId === agentId)?.id ?? null;
  }

  private async enqueueForAgent<T>(agentId: AgentId, work: () => Promise<T>): Promise<T> {
    const prev = this.agentQueues.get(agentId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.agentQueues.set(agentId, prev.then(() => gate));
    await prev;
    try {
      return await work();
    } finally {
      release();
    }
  }

  async answer(params: TrackerAnswerParams): Promise<AnswerQuestionResult> {
    const res = await this.answerInternal(params);
    if (!res.ok) {
      const agentId =
        this.answerableById.get(params.questionId)?.agentId ??
        this.agentIdByQuestionId.get(params.questionId) ??
        null;
      logObservedAnswerFailure(params.logger, res, params.questionId, agentId);
    }
    return res;
  }

  private async answerInternal(params: TrackerAnswerParams): Promise<AnswerQuestionResult> {
    const { questionId } = params;
    if (questionId.startsWith("q:login_")) {
      return { ok: false, code: "QUESTION_NOT_ANSWERABLE_ON_BOARD", questionId, reason: "login_on_machine" };
    }
    if (!this.hasQuestion(questionId)) await params.ensureCollectedOnce();
    const readOnlyReason = this.readOnlyIds.get(questionId);
    if (readOnlyReason !== undefined) {
      return { ok: false, code: "QUESTION_NOT_ANSWERABLE_ON_BOARD", questionId, reason: readOnlyReason };
    }
    const question = this.answerableById.get(questionId);
    const agentId = question?.agentId ?? null;
    if (question === undefined || agentId === null) return { ok: false, code: "QUESTION_NOT_FOUND", questionId };
    const fingerprint = buildObservedFingerprint(question);
    const screenCard = this.screenCards.get(questionId);
    return this.enqueueForAgent(agentId, async () => {
      if (this.answeredFingerprintByAgent.get(agentId) === fingerprint) {
        return { ok: false, code: "QUESTION_ALREADY_RESOLVED", questionId, status: "answered" };
      }
      const current = this.answerableById.get(questionId);
      if (current === undefined || buildObservedFingerprint(current) !== fingerprint) {
        return { ok: false, code: "QUESTION_ALREADY_RESOLVED", questionId, status: "cancelled" };
      }
      const res = await executeObservedQuestionAnswer({
        question, payload: params.payload, boardService: params.boardService,
        herdrDispatch: params.herdrDispatch, answeredAt: params.now().toISOString(),
        ...(screenCard !== undefined ? { screenCard } : {}),
        ...(params.sleep !== undefined ? { sleep: params.sleep } : {}),
      });
      if (res.ok) {
        this.answeredFingerprintByAgent.set(agentId, fingerprint);
        // A call with several questions keeps one waiting period, so answering one of them says nothing about the next.
        if (screenCard === undefined) this.answeredAskedAtByAgent.set(agentId, question.askedAt);
        this.answerableById.delete(questionId);
        params.boardService.notifyQuestionsChanged?.("answered", questionId, params.countPendingInMemory());
        params.logger.operation("observed_question_answered", { questionId, kind: question.kind, agentId });
      }
      return res;
    });
  }

  clearAll(): void {
    this.readOnlyIds.clear();
    this.answerableById.clear();
    this.screenCards.clear();
    this.agentIdByQuestionId.clear();
    this.answeredFingerprintByAgent.clear();
    this.answeredAskedAtByAgent.clear();
    this.agentQueues.clear();
  }
}
