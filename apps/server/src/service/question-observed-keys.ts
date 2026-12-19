import {
  isAgentMachineReachable,
  type AgentId,
  type ApprovalAnswerPayload,
  type AskUserAnswerEntry,
  type AskUserAnswerPayload,
  type ObservedFreeTextReason,
  type ObservedScreenMismatchReason,
  type PendingQuestion,
  type QuestionId,
  type SubmitQuestionAnswerPayload,
  type TerminalId,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { BoardService } from "./board-service.ts";
import type { AnswerQuestionResult } from "./question-caller-meta.ts";
import { validateAndBuildQuestionAnswer } from "./question-helpers.ts";
import type { CollectedObservedQuestions, ObservedReadOnlyReason } from "./question-observed-builder.ts";
import {
  isSameApprovalStillOnScreen,
  isSameAskItemStillOnScreen,
  planApprovalKeysForScreen,
  planAskUserKeysForScreen,
} from "./question-observed-screen.ts";

const POST_KEYS_RETRY_DELAYS_MS: readonly number[] = [50, 100, 150, 200];

interface AnswerObservedQuestionParams {
  readonly question: PendingQuestion;
  readonly payload: SubmitQuestionAnswerPayload;
  readonly boardService: BoardService;
  readonly herdrDispatch: HerdrDispatchPort | undefined;
  readonly answeredAt: string;
  readonly sleep?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function checkObservedFreeTextGuard(
  question: PendingQuestion,
  payload: SubmitQuestionAnswerPayload,
): ObservedFreeTextReason | null {
  if (payload.kind === "approval") {
    if (payload.message !== undefined) return "approval_message_not_allowed";
    if (question.kind !== "approval") return "non_option_answer";
    return null;
  }
  if (payload.answers.some((entry) => entry.freeText !== undefined)) {
    return "free_text_not_allowed";
  }
  if (question.kind !== "ask_user" || question.askUser === undefined) {
    return "non_option_answer";
  }
  for (const item of question.askUser.items) {
    const entry = payload.answers.find((a) => a.question === item.question);
    if (entry === undefined) continue;
    const validLabels = new Set(item.options.map((opt) => opt.label));
    if (entry.selectedLabels.length === 0 || entry.selectedLabels.some((lbl) => !validLabels.has(lbl))) {
      return "non_option_answer";
    }
  }
  return null;
}

async function readScreenText(boardService: BoardService, terminalId: TerminalId): Promise<string | null> {
  try {
    const res = await boardService.readTerminalScreen(terminalId);
    if (!res.ok || res.output.incomplete) return null;
    return res.output.content;
  } catch (err: unknown) {
    return err instanceof Error ? null : null;
  }
}

async function sendKeysSafely(
  sendKeys: NonNullable<HerdrDispatchPort["sendTerminalKeys"]>,
  hcAddress: string,
  keys: readonly string[],
): Promise<boolean> {
  try {
    await sendKeys({ terminal: hcAddress, keys });
    return true;
  } catch (err: unknown) {
    return err instanceof Error ? false : false;
  }
}

async function confirmPromptClearedAfterKeys(params: {
  readonly boardService: BoardService;
  readonly terminalId: TerminalId;
  readonly isStillSamePrompt: (screenText: string) => boolean;
  readonly sleep: (ms: number) => Promise<void>;
}): Promise<ObservedScreenMismatchReason | null> {
  for (let attempt = 0; attempt <= POST_KEYS_RETRY_DELAYS_MS.length; attempt += 1) {
    if (attempt > 0) await params.sleep(POST_KEYS_RETRY_DELAYS_MS[attempt - 1] ?? 200);
    const afterScreen = await readScreenText(params.boardService, params.terminalId);
    if (afterScreen === null) return "post_key_screen_read_failed";
    if (!params.isStillSamePrompt(afterScreen)) return null;
  }
  return "screen_unchanged_after_keys";
}

async function verifyAndPressApproval(params: {
  readonly question: PendingQuestion;
  readonly payload: ApprovalAnswerPayload;
  readonly boardService: BoardService;
  readonly sendKeys: NonNullable<HerdrDispatchPort["sendTerminalKeys"]>;
  readonly terminalId: TerminalId;
  readonly hcAddress: string;
  readonly sleep: (ms: number) => Promise<void>;
}): Promise<ObservedScreenMismatchReason | null> {
  const detail = params.question.approval;
  if (detail === undefined) return "prompt_not_on_screen";
  const beforeScreen = await readScreenText(params.boardService, params.terminalId);
  if (beforeScreen === null) return "screen_read_failed";
  const plan = planApprovalKeysForScreen(beforeScreen, detail, params.payload);
  if (!plan.ok) return plan.reason;
  if (!(await sendKeysSafely(params.sendKeys, params.hcAddress, plan.keys))) {
    return "post_key_send_failed";
  }
  return confirmPromptClearedAfterKeys({
    boardService: params.boardService, terminalId: params.terminalId,
    isStillSamePrompt: (after) => isSameApprovalStillOnScreen(after, detail),
    sleep: params.sleep,
  });
}

async function verifyAndPressAskBatch(params: {
  readonly question: PendingQuestion;
  readonly payload: AskUserAnswerPayload;
  readonly boardService: BoardService;
  readonly sendKeys: NonNullable<HerdrDispatchPort["sendTerminalKeys"]>;
  readonly terminalId: TerminalId;
  readonly hcAddress: string;
  readonly sleep: (ms: number) => Promise<void>;
}): Promise<ObservedScreenMismatchReason | null> {
  const detail = params.question.askUser;
  if (detail === undefined) return "prompt_not_on_screen";
  const byQuestion = new Map<string, AskUserAnswerEntry>(
    params.payload.answers.map((entry) => [entry.question, entry]),
  );
  for (const item of detail.items) {
    const entry = byQuestion.get(item.question);
    if (entry === undefined) return "option_missing";
    const beforeScreen = await readScreenText(params.boardService, params.terminalId);
    if (beforeScreen === null) return "screen_read_failed";
    const plan = planAskUserKeysForScreen(beforeScreen, item, entry);
    if (!plan.ok) return plan.reason;
    if (!(await sendKeysSafely(params.sendKeys, params.hcAddress, plan.keys))) {
      return "post_key_send_failed";
    }
    const postErr = await confirmPromptClearedAfterKeys({
      boardService: params.boardService, terminalId: params.terminalId,
      isStillSamePrompt: (after) => isSameAskItemStillOnScreen(after, item),
      sleep: params.sleep,
    });
    if (postErr !== null) return postErr;
  }
  return null;
}

function mismatchError(questionId: QuestionId, reason: ObservedScreenMismatchReason): AnswerQuestionResult {
  return { ok: false, code: "OBSERVED_SCREEN_MISMATCH", questionId, reason };
}

async function executeObservedQuestionAnswer(
  params: AnswerObservedQuestionParams,
): Promise<AnswerQuestionResult> {
  const { question, payload, boardService, herdrDispatch, answeredAt } = params;
  const isMultiItemAsk = question.kind === "ask_user" && (question.askUser?.items.length ?? 0) > 1;
  if (question.kind === "login" || !question.answerableOnBoard || question.agentId === null || isMultiItemAsk) {
    return {
      ok: false, code: "QUESTION_NOT_ANSWERABLE_ON_BOARD", questionId: question.id,
      reason: question.kind === "login" ? "login_on_machine" : "observed_terminal_only",
    };
  }
  const freeTextViolation = checkObservedFreeTextGuard(question, payload);
  if (freeTextViolation !== null) {
    return { ok: false, code: "OBSERVED_FREE_TEXT_NOT_ALLOWED", questionId: question.id, reason: freeTextViolation };
  }
  const built = validateAndBuildQuestionAnswer({ question, payload, answeredAt });
  if (!built.ok) {
    return { ok: false, code: "INVALID_QUESTION_ANSWER", questionId: question.id, reason: built.reason };
  }
  const runtime = boardService.getAgentRuntime(question.agentId);
  if (
    runtime === null || runtime.hcAddress === null ||
    !isAgentMachineReachable(runtime.summary) || herdrDispatch?.sendTerminalKeys === undefined
  ) {
    return mismatchError(question.id, "screen_read_failed");
  }
  const sendKeys = herdrDispatch.sendTerminalKeys.bind(herdrDispatch);
  const sleep = params.sleep ?? defaultSleep;
  const mismatch = payload.kind === "approval"
    ? await verifyAndPressApproval({ question, payload, boardService, sendKeys, terminalId: runtime.summary.terminalId, hcAddress: runtime.hcAddress, sleep })
    : await verifyAndPressAskBatch({ question, payload, boardService, sendKeys, terminalId: runtime.summary.terminalId, hcAddress: runtime.hcAddress, sleep });
  if (mismatch !== null) return mismatchError(question.id, mismatch);
  return { ok: true, output: { questionId: question.id, serverTime: answeredAt, answer: built.resolved } };
}

function buildObservedFingerprint(question: PendingQuestion): string {
  return JSON.stringify({
    agentId: question.agentId, askedAt: question.askedAt, kind: question.kind,
    approval: question.approval ?? null, askUser: question.askUser ?? null,
  });
}

export class ObservedQuestionTracker {
  private readonly readOnlyIds = new Map<QuestionId, ObservedReadOnlyReason>();
  private readonly answerableById = new Map<QuestionId, PendingQuestion>();
  private readonly answeredFingerprintByAgent = new Map<AgentId, string>();
  private readonly agentQueues = new Map<AgentId, Promise<void>>();

  clearAgentAnswered(agentId: AgentId): void {
    this.answeredFingerprintByAgent.delete(agentId);
  }

  applyCollected(observed: CollectedObservedQuestions): readonly PendingQuestion[] {
    this.readOnlyIds.clear();
    this.answerableById.clear();
    const visible: PendingQuestion[] = [];
    for (const item of observed.items) {
      if (
        item.agentId !== null &&
        this.answeredFingerprintByAgent.get(item.agentId) === buildObservedFingerprint(item)
      ) {
        continue;
      }
      visible.push(item);
      const ro = observed.readOnlyIds.get(item.id);
      if (ro !== undefined) this.readOnlyIds.set(item.id, ro);
      if (observed.answerableById.has(item.id)) this.answerableById.set(item.id, item);
    }
    return visible;
  }

  hasQuestion(questionId: QuestionId): boolean {
    return this.readOnlyIds.has(questionId) || this.answerableById.has(questionId);
  }

  private async enqueueForAgent<T>(agentId: AgentId, work: () => Promise<T>): Promise<T> {
    const prev = this.agentQueues.get(agentId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextChain = prev.then(() => gate);
    this.agentQueues.set(agentId, nextChain);
    await prev;
    try {
      return await work();
    } finally {
      release();
    }
  }

  async answer(params: {
    readonly questionId: QuestionId;
    readonly payload: SubmitQuestionAnswerPayload;
    readonly boardService: BoardService;
    readonly herdrDispatch: HerdrDispatchPort | undefined;
    readonly logger: ServerLogger;
    readonly now: () => Date;
    readonly countPendingInMemory: () => number;
    readonly ensureCollectedOnce: () => Promise<void>;
    readonly sleep?: (ms: number) => Promise<void>;
  }): Promise<AnswerQuestionResult> {
    const { questionId } = params;
    if (questionId.startsWith("q:login_")) {
      return { ok: false, code: "QUESTION_NOT_ANSWERABLE_ON_BOARD", questionId, reason: "login_on_machine" };
    }
    if (!this.hasQuestion(questionId)) {
      await params.ensureCollectedOnce();
    }
    const readOnlyReason = this.readOnlyIds.get(questionId);
    if (readOnlyReason !== undefined) {
      return { ok: false, code: "QUESTION_NOT_ANSWERABLE_ON_BOARD", questionId, reason: readOnlyReason };
    }
    const question = this.answerableById.get(questionId);
    const agentId = question?.agentId ?? null;
    if (question === undefined || agentId === null) {
      return { ok: false, code: "QUESTION_NOT_FOUND", questionId };
    }
    const fingerprint = buildObservedFingerprint(question);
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
        ...(params.sleep !== undefined ? { sleep: params.sleep } : {}),
      });
      if (res.ok) {
        this.answeredFingerprintByAgent.set(agentId, fingerprint);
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
    this.answeredFingerprintByAgent.clear();
    this.agentQueues.clear();
  }
}
