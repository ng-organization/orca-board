import type {
  AgentId,
  PendingQuestion,
  QuestionId,
  SubmitQuestionAnswerPayload,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import type { AnswerQuestionResult, QuestionServiceError } from "./question-caller-meta.ts";
import type { CollectedObservedQuestions, ObservedReadOnlyReason } from "./question-observed-builder.ts";
import { makeObservedQuestionId } from "./question-helpers.ts";
import { isSameAskItem, type ScreenAskCardSource } from "./questions/ask-card-answer.ts";
import {
  isCardIdOfAgent,
  isSameOccurrence,
  makeRepeatedCardId,
  screenOrigin,
  type AgentReading,
  type HeldCard,
  type RecordedCalls,
} from "./questions/question-occurrence.ts";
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
  /** A fresh look at this one AI, made right before any key is pressed. */
  readonly rereadAgent: (agentId: AgentId) => Promise<CollectedObservedQuestions>;
  readonly homeDir?: string;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly conversationService?: ConversationService;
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

/** One name per AI, not per question: it says whose conversation could not be read. */
function recordCardIdOf(item: PendingQuestion): QuestionId {
  return item.agentId === null ? item.id : makeObservedQuestionId("obs", item.agentId);
}

interface TrackedCard extends HeldCard {
  /** Set when the card was read from the terminal screen, to read it the same way before pressing keys. */
  readonly screenCard?: ScreenAskCardSource;
  /** The id was made from the words on the screen, also when the conversation showed the same call later. */
  readonly namedByScreen: boolean;
}

/** What the board shows for one item; `card` is null when it cannot be answered there. */
interface ResolvedItem {
  readonly question: PendingQuestion;
  readonly card: TrackedCard | null;
}

function readCard(item: PendingQuestion, record: RecordedCalls | null, observed: CollectedObservedQuestions): TrackedCard | null {
  if (!item.answerableOnBoard) return null;
  const screenCard = observed.screenCards?.get(item.id);
  if (screenCard !== undefined) return { question: item, origin: screenOrigin(record), screenCard, namedByScreen: true };
  return { question: item, origin: { kind: "record", call: record?.waitingCall ?? item.id }, namedByScreen: false };
}

/** The same card read again: it keeps its id, so that a phone still showing it can answer. */
function continueCard(held: TrackedCard, fresh: TrackedCard, record: RecordedCalls | null): TrackedCard {
  return {
    ...fresh, question: { ...fresh.question, id: held.question.id },
    origin: record === null ? held.origin : fresh.origin, namedByScreen: held.namedByScreen,
  };
}

/** A card read from the screen gets its id from what it says, so the same words asked again need another id. */
function renameIfRepeated(fresh: TrackedCard, previous: TrackedCard | undefined, agentId: AgentId, record: RecordedCalls | null): TrackedCard {
  const [item, before] = [fresh.question.askUser?.items[0], previous?.question.askUser?.items[0]];
  if (previous === undefined || fresh.screenCard === undefined || item === undefined || before === undefined) return fresh;
  if (previous.question.askedAt !== fresh.question.askedAt || !isSameAskItem(item, before)) return fresh;
  return { ...fresh, question: { ...fresh.question, id: makeRepeatedCardId(agentId, previous.question.id, record) } };
}

/**
 * The longest a click waits for the conversation to be read again. Reading the file adds
 * a few milliseconds and looking up the process some 50 ms (measured 2026-12-23), so a normal click never gets near it.
 * On a busy machine the lookup can hang for seconds; the click then goes by the waiting time and the screen.
 */
const REREAD_LIMIT_MS = 2_000;

async function readWithin(reading: Promise<CollectedObservedQuestions>): Promise<CollectedObservedQuestions | null> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<null>((resolve) => { timer = setTimeout(() => { resolve(null); }, REREAD_LIMIT_MS); });
  try {
    return await Promise.race([reading, limit]);
  } finally {
    clearTimeout(timer);
  }
}

export class ObservedQuestionTracker {
  private readonly readOnlyIds = new Map<QuestionId, ObservedReadOnlyReason>();
  private readonly cards = new Map<AgentId, TrackedCard>();
  private readonly answeredCards = new Map<AgentId, TrackedCard>();
  /**
   * The last card of each AI named by the words on its screen, kept after the board stops showing it. When the screen
   * could not be read for a moment, this tells the next card from an earlier one that said the same.
   */
  private readonly lastScreenNamed = new Map<AgentId, TrackedCard>();
  /** The AIs whose question the board shows at present, answerable there or not. */
  private readonly shownAgents = new Set<AgentId>();
  private readonly agentQueues = new Map<AgentId, Promise<void>>();
  private lastTurn = 0;
  private appliedTurn = 0;

  clearAgentAnswered(agentId: AgentId): void {
    this.answeredCards.delete(agentId);
  }

  /** The AI is gone: nothing it asked can come back. */
  forgetAgent(agentId: AgentId): void {
    this.answeredCards.delete(agentId);
    this.lastScreenNamed.delete(agentId);
  }

  private isAnswered(agentId: AgentId, fresh: TrackedCard | null, reading: AgentReading, unreadable: boolean): boolean {
    const answered = this.answeredCards.get(agentId);
    if (answered === undefined) return false;
    if (fresh !== null) return isSameOccurrence(answered, reading);
    // A call with several questions keeps one waiting period, so answering one of them says nothing about the next.
    return unreadable && answered.origin.kind === "record" && answered.question.askedAt === reading.question.askedAt;
  }

  /** Null when the board already answered this one. */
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
    if (held !== undefined && (record !== null || unreadable) && isSameOccurrence(held, reading)) {
      // While the conversation cannot be read, a card it gave earlier stays, also over the same card read from the screen.
      if (unreadable && (fresh === null || held.origin.kind === "record")) return { question: held.question, card: held };
      const card = fresh === null ? null : continueCard(held, fresh, record);
      return { question: card?.question ?? item, card };
    }
    const card = fresh === null ? null : renameIfRepeated(fresh, lastNamed, agentId, record);
    return { question: card?.question ?? item, card };
  }

  /** Call before reading the AIs: a reading that started earlier never replaces one that started later. */
  startReading(): number {
    this.lastTurn += 1;
    return this.lastTurn;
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

  /** What the board could answer out of this reading. Holds nothing: a phone may still show the earlier card. */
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
    if (!res.ok) logObservedAnswerFailure(params.logger, res, params.questionId, this.findShownAgent(params.questionId));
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
    const agentId = this.findCard(questionId)?.question.agentId ?? null;
    if (agentId !== null) return this.enqueueForAgent(agentId, () => this.answerInTurn(params, agentId));
    // The AI waits on something, but not on what this card showed.
    if (this.findShownAgent(questionId) !== null) return { ok: false, code: "QUESTION_CHANGED", questionId };
    return { ok: false, code: "QUESTION_NOT_FOUND", questionId };
  }

  private async answerInTurn(params: TrackerAnswerParams, agentId: AgentId): Promise<AnswerQuestionResult> {
    const { questionId } = params;
    if (this.answeredCards.get(agentId)?.question.id === questionId) {
      return { ok: false, code: "QUESTION_ALREADY_RESOLVED", questionId, status: "answered" };
    }
    const card = this.findCard(questionId);
    if (card === undefined) return this.refuseReplaced(params, agentId);
    if (!(await this.isStillAsked(card, params, agentId))) return this.refuseReplaced(params, agentId);
    const { question, screenCard } = card;
    const res = await executeObservedQuestionAnswer({
      question, payload: params.payload, boardService: params.boardService,
      herdrDispatch: params.herdrDispatch, answeredAt: params.now().toISOString(),
      ...(screenCard !== undefined ? { screenCard } : {}),
      ...(params.homeDir !== undefined ? { homeDir: params.homeDir } : {}),
      ...(params.sleep !== undefined ? { sleep: params.sleep } : {}),
      ...(params.conversationService !== undefined ? { conversationService: params.conversationService } : {}),
    });
    if (res.ok) {
      this.answeredCards.set(agentId, card);
      if (this.cards.get(agentId)?.question.id === questionId) this.cards.delete(agentId);
      params.boardService.notifyQuestionsChanged?.("answered", questionId, params.countPendingInMemory());
      params.logger.operation("observed_question_answered", { questionId, kind: question.kind, agentId });
    }
    return res;
  }

  /** Looks at this AI once more: the card held here may be older than what the AI waits on now. */
  private async isStillAsked(card: TrackedCard, params: TrackerAnswerParams, agentId: AgentId): Promise<boolean> {
    const observed = await readWithin(params.rereadAgent(agentId));
    const summary = params.boardService.getAgentRuntime(agentId)?.summary;
    const isStoppedSince = (since: string): boolean => summary?.status === "waiting" && summary.statusSince === since;
    if (observed === null) return isStoppedSince(card.question.askedAt);
    const item = observed.items.find((question) => question.agentId === agentId);
    // The AI may have stopped anew while its conversation was being read; what was read is then about the earlier stop.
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
