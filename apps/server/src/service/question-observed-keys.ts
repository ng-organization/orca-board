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
import { makeObservedQuestionId, validateAndBuildQuestionAnswer } from "./question-helpers.ts";
import { isSameApprovalBox } from "./questions/approval-box-screen.ts";
import { isSameAskItem, type ScreenAskCardSource } from "./questions/ask-card-answer.ts";
import {
  verifyRecordBeforeScreenApproval,
  type ObservedAgentRecordReading,
} from "./questions/observed-record-read.ts";
import {
  isCardIdOfAgent,
  isSameOccurrence,
  makeRepeatedCardId,
  screenOrigin,
  type AgentReading,
  type HeldCard,
  type RecordedCalls,
} from "./questions/question-occurrence.ts";
import type { ScreenApprovalCardSource } from "./questions/screen-approval-card.ts";
import {
  POST_KEY_MISMATCH_REASONS,
  checkObservedFreeTextGuard,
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
  readonly rereadAgent: (agentId: AgentId) => Promise<CollectedObservedQuestions>;
  readonly rereadRecord?: (agentId: AgentId) => Promise<ObservedAgentRecordReading>;
  readonly onAnswered?: (agentId: AgentId) => void;
  readonly homeDir?: string;
  readonly sleep?: (ms: number) => Promise<void>;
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
    questionId, ...(agentId !== null ? { agentId } : {}), errorCode: err.code, reason, keysSent,
  });
}

function recordCardIdOf(item: PendingQuestion): QuestionId {
  return item.agentId === null ? item.id : makeObservedQuestionId("obs", item.agentId);
}

interface TrackedCard extends HeldCard {
  readonly screenCard?: ScreenAskCardSource;
  readonly approvalCard?: ScreenApprovalCardSource;
  readonly namedByScreen: boolean;
}

interface ResolvedItem {
  readonly question: PendingQuestion;
  readonly card: TrackedCard | null;
}

function readCard(item: PendingQuestion, record: RecordedCalls | null, observed: CollectedObservedQuestions): TrackedCard | null {
  if (!item.answerableOnBoard) return null;
  const approvalCard = observed.screenApprovalCards?.get(item.id);
  if (approvalCard !== undefined) return { question: item, origin: screenOrigin(record), approvalCard, namedByScreen: true };
  const screenCard = observed.screenCards?.get(item.id);
  if (screenCard !== undefined) return { question: item, origin: screenOrigin(record), screenCard, namedByScreen: true };
  return { question: item, origin: { kind: "record", call: record?.waitingCall ?? item.id }, namedByScreen: false };
}

function canShareApprovalSource(held: TrackedCard, fresh: TrackedCard | null): boolean {
  if (fresh === null) return held.approvalCard === undefined;
  if (held.approvalCard === undefined && fresh.approvalCard === undefined) return true;
  return (
    held.approvalCard !== undefined &&
    fresh.approvalCard !== undefined &&
    held.approvalCard.baseId === fresh.approvalCard.baseId &&
    isSameApprovalBox(held.approvalCard.box, fresh.approvalCard.box)
  );
}

function continueCard(held: TrackedCard, fresh: TrackedCard, record: RecordedCalls | null): TrackedCard {
  const id = held.question.id;
  return {
    ...fresh, question: { ...fresh.question, id },
    ...(fresh.approvalCard !== undefined ? { approvalCard: { ...fresh.approvalCard, cardId: id } } : {}),
    origin: record === null ? held.origin : fresh.origin, namedByScreen: held.namedByScreen,
  };
}

function renameIfRepeated(fresh: TrackedCard, previous: TrackedCard | undefined, agentId: AgentId, record: RecordedCalls | null): TrackedCard {
  if (previous === undefined || !fresh.namedByScreen || previous.question.askedAt !== fresh.question.askedAt) return fresh;
  if (fresh.approvalCard !== undefined && previous.approvalCard !== undefined) {
    if (!isSameApprovalBox(previous.approvalCard.box, fresh.approvalCard.box)) return fresh;
    const id = makeRepeatedCardId(agentId, previous.question.id, record);
    return { ...fresh, question: { ...fresh.question, id }, approvalCard: { ...fresh.approvalCard, cardId: id } };
  }
  const [item, before] = [fresh.question.askUser?.items[0], previous.question.askUser?.items[0]];
  if (fresh.screenCard === undefined || item === undefined || before === undefined || !isSameAskItem(item, before)) return fresh;
  return { ...fresh, question: { ...fresh.question, id: makeRepeatedCardId(agentId, previous.question.id, record) } };
}

const REREAD_LIMIT_MS = 2_000;

async function readWithin<T>(reading: Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<null>((resolve) => { timer = setTimeout(() => { resolve(null); }, REREAD_LIMIT_MS); });
  try {
    return await Promise.race([reading, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function precheckAnswerPayload(question: PendingQuestion, payload: SubmitQuestionAnswerPayload, answeredAt: string): AnswerQuestionResult | null {
  const freeTextViolation = checkObservedFreeTextGuard(question, payload);
  if (freeTextViolation !== null) return { ok: false, code: "OBSERVED_FREE_TEXT_NOT_ALLOWED", questionId: question.id, reason: freeTextViolation };
  const built = validateAndBuildQuestionAnswer({ question, payload, answeredAt });
  return built.ok ? null : { ok: false, code: "INVALID_QUESTION_ANSWER", questionId: question.id, reason: built.reason };
}

export class ObservedQuestionTracker {
  private readonly readOnlyIds = new Map<QuestionId, ObservedReadOnlyReason>();
  private readonly cards = new Map<AgentId, TrackedCard>();
  private readonly answeredCards = new Map<AgentId, TrackedCard>();
  private readonly lastScreenNamed = new Map<AgentId, TrackedCard>();
  private readonly shownAgents = new Set<AgentId>();
  private readonly agentQueues = new Map<AgentId, Promise<void>>();
  private lastTurn = 0;
  private appliedTurn = 0;

  clearAgentAnswered(agentId: AgentId): void { this.answeredCards.delete(agentId); }

  forgetAgent(agentId: AgentId): void {
    this.answeredCards.delete(agentId);
    this.lastScreenNamed.delete(agentId);
    this.agentQueues.delete(agentId);
  }

  private isAnswered(agentId: AgentId, fresh: TrackedCard | null, reading: AgentReading, unreadable: boolean): boolean {
    const answered = this.answeredCards.get(agentId);
    if (answered === undefined) return false;
    if (fresh !== null) return canShareApprovalSource(answered, fresh) && isSameOccurrence(answered, reading);
    return unreadable && answered.origin.kind === "record" && answered.question.askedAt === reading.question.askedAt;
  }

  private resolveItem(item: PendingQuestion, observed: CollectedObservedQuestions): ResolvedItem | null {
    const { agentId } = item;
    if (agentId === null || item.kind === "login") return { question: item, card: null };
    const record = observed.records?.get(agentId) ?? null;
    const reading = { question: item, record };
    const unreadable = observed.extractionUnavailableIds?.has(recordCardIdOf(item)) === true;
    const fresh = readCard(item, record, observed);
    if (this.isAnswered(agentId, fresh, reading, unreadable)) return null;
    const lastNamed = this.lastScreenNamed.get(agentId);
    const held = this.cards.get(agentId) ?? (fresh === null ? undefined : lastNamed);
    if (held !== undefined && (record !== null || unreadable) && canShareApprovalSource(held, fresh) && isSameOccurrence(held, reading)) {
      if (unreadable && held.origin.kind === "record") return { question: held.question, card: held };
      const card = fresh === null ? null : continueCard(held, fresh, record);
      return { question: card?.question ?? item, card };
    }
    const card = fresh === null ? null : renameIfRepeated(fresh, lastNamed, agentId, record);
    return { question: card?.question ?? item, card };
  }

  startReading(): number {
    this.lastTurn += 1;
    return this.lastTurn;
  }

  isAppliedTurn(turn: number): boolean {
    return this.appliedTurn === turn;
  }

  applyCollected(observed: CollectedObservedQuestions, turn: number = this.startReading()): readonly PendingQuestion[] {
    const resolved = observed.items.flatMap((item) => this.resolveItem(item, observed) ?? []);
    if (turn > this.appliedTurn) {
      this.appliedTurn = turn;
      this.hold(resolved, observed);
    }
    return resolved.map(({ question }) => question);
  }

  private hold(resolved: readonly ResolvedItem[], observed: CollectedObservedQuestions): void {
    this.readOnlyIds.clear();
    this.cards.clear();
    this.shownAgents.clear();
    for (const { question, card } of resolved) {
      if (question.agentId !== null) this.shownAgents.add(question.agentId);
      if (card !== null && question.agentId !== null) {
        this.cards.set(question.agentId, card);
        if (card.namedByScreen) this.lastScreenNamed.set(question.agentId, card);
      }
      const readOnlyReason = card === null ? observed.readOnlyIds.get(question.id) : undefined;
      if (readOnlyReason !== undefined) this.readOnlyIds.set(question.id, readOnlyReason);
    }
  }

  peekAnswerableId(observed: CollectedObservedQuestions): QuestionId | null {
    for (const item of observed.items) {
      const card = this.resolveItem(item, observed)?.card ?? null;
      if (card !== null) return card.question.id;
    }
    return null;
  }

  private findCard(questionId: QuestionId): TrackedCard | undefined {
    return [...this.cards.values()].find((card) => card.question.id === questionId);
  }

  private findShownAgent(questionId: QuestionId): AgentId | null {
    return [...this.shownAgents].find((agentId) => isCardIdOfAgent(questionId, agentId)) ?? null;
  }

  hasQuestion(questionId: QuestionId): boolean {
    return this.readOnlyIds.has(questionId) || this.findCard(questionId) !== undefined;
  }

  findQuestionIdForAgent(agentId: AgentId): QuestionId | null {
    return this.cards.get(agentId)?.question.id ?? null;
  }

  private async enqueueForAgent<T>(agentId: AgentId, work: () => Promise<T>): Promise<T> {
    const prev = this.agentQueues.get(agentId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const current = prev.then(() => gate);
    this.agentQueues.set(agentId, current);
    await prev;
    try {
      return await work();
    } finally {
      release();
      if (this.agentQueues.get(agentId) === current) this.agentQueues.delete(agentId);
    }
  }

  async answer(params: TrackerAnswerParams): Promise<AnswerQuestionResult> {
    const res = await this.answerInternal(params);
    if (!res.ok) logObservedAnswerFailure(params.logger, res, params.questionId, this.findShownAgent(params.questionId));
    return res;
  }

  private async answerInternal(params: TrackerAnswerParams): Promise<AnswerQuestionResult> {
    const { questionId } = params;
    if (questionId.startsWith("q:login_")) return { ok: false, code: "QUESTION_NOT_ANSWERABLE_ON_BOARD", questionId, reason: "login_on_machine" };
    if (!this.hasQuestion(questionId)) await params.ensureCollectedOnce();
    const readOnlyReason = this.readOnlyIds.get(questionId);
    if (readOnlyReason !== undefined) return { ok: false, code: "QUESTION_NOT_ANSWERABLE_ON_BOARD", questionId, reason: readOnlyReason };
    const agentId = this.findCard(questionId)?.question.agentId ?? null;
    if (agentId !== null) return this.enqueueForAgent(agentId, () => this.answerInTurn(params, agentId));
    if (this.findShownAgent(questionId) !== null) return { ok: false, code: "QUESTION_CHANGED", questionId };
    return { ok: false, code: "QUESTION_NOT_FOUND", questionId };
  }

  private async checkBeforePress(card: TrackedCard, params: TrackerAnswerParams, agentId: AgentId): Promise<AnswerQuestionResult | null> {
    if (card.approvalCard === undefined || params.rereadRecord === undefined) {
      return (await this.isStillAsked(card, params, agentId)) ? null : this.refuseReplaced(params, agentId);
    }
    const recOutcome = await readWithin(params.rereadRecord(agentId));
    return verifyRecordBeforeScreenApproval({
      card, approvalCard: card.approvalCard, questionId: params.questionId, agentId,
      boardService: params.boardService, recOutcome, homeDir: params.homeDir,
      refuseReplaced: () => this.refuseReplaced(params, agentId),
    });
  }

  private async answerInTurn(params: TrackerAnswerParams, agentId: AgentId): Promise<AnswerQuestionResult> {
    const { questionId } = params;
    if (this.answeredCards.get(agentId)?.question.id === questionId) {
      return { ok: false, code: "QUESTION_ALREADY_RESOLVED", questionId, status: "answered" };
    }
    const card = this.findCard(questionId);
    if (card === undefined) return this.refuseReplaced(params, agentId);
    const answeredAt = params.now().toISOString();
    const invalidPayload = precheckAnswerPayload(card.question, params.payload, answeredAt);
    if (invalidPayload !== null) return invalidPayload;
    const recordRefusal = await this.checkBeforePress(card, params, agentId);
    if (recordRefusal !== null) return recordRefusal;
    const { question, screenCard, approvalCard } = card;
    const res = await executeObservedQuestionAnswer({
      question, payload: params.payload, boardService: params.boardService, herdrDispatch: params.herdrDispatch, answeredAt,
      ...(screenCard !== undefined ? { screenCard } : {}), ...(approvalCard !== undefined ? { approvalCard } : {}),
      ...(params.homeDir !== undefined ? { homeDir: params.homeDir } : {}), ...(params.sleep !== undefined ? { sleep: params.sleep } : {}),
    });
    if (res.ok) {
      this.answeredCards.set(agentId, card);
      params.onAnswered?.(agentId);
      if (this.cards.get(agentId)?.question.id === questionId) this.cards.delete(agentId);
      params.boardService.notifyQuestionsChanged?.("answered", questionId, params.countPendingInMemory());
      params.logger.operation("observed_question_answered", { questionId, kind: question.kind, agentId });
    }
    return res;
  }

  private async isStillAsked(card: TrackedCard, params: TrackerAnswerParams, agentId: AgentId): Promise<boolean> {
    const observed = await readWithin(params.rereadAgent(agentId));
    const summary = params.boardService.getAgentRuntime(agentId)?.summary;
    const isStoppedSince = (since: string): boolean => summary?.status === "waiting" && summary.statusSince === since;
    if (observed === null) return isStoppedSince(card.question.askedAt);
    const item = observed.items.find((question) => question.agentId === agentId);
    if (item === undefined || !isStoppedSince(item.askedAt)) return false;
    return isSameOccurrence(card, { question: item, record: observed.records?.get(agentId) ?? null });
  }

  private refuseReplaced(params: TrackerAnswerParams, agentId: AgentId): AnswerQuestionResult {
    const { questionId } = params;
    if (params.boardService.getAgentRuntime(agentId)?.summary.status === "waiting") return { ok: false, code: "QUESTION_CHANGED", questionId };
    return { ok: false, code: "QUESTION_ALREADY_RESOLVED", questionId, status: "cancelled" };
  }

  clearAll(): void {
    this.readOnlyIds.clear();
    this.cards.clear();
    this.answeredCards.clear();
    this.lastScreenNamed.clear();
    this.shownAgents.clear();
    this.agentQueues.clear();
  }
}
