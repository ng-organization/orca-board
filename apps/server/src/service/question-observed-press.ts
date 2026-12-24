import {
  isAgentMachineReachable,
  type AgentSummary,
  type ApprovalAnswerPayload,
  type AskUserAnswerEntry,
  type AskUserAnswerPayload,
  type AskUserQuestionItem,
  type ObservedFreeTextReason,
  type ObservedScreenMismatchReason,
  type PendingQuestion,
  type QuestionId,
  type SubmitQuestionAnswerPayload,
  type TerminalId,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { BoardService } from "./board-service.ts";
import type { AnswerQuestionResult } from "./question-caller-meta.ts";
import type { ConversationService } from "./conversation-service.ts";
import { isFileChangeTool, type FileChangeEvidence } from "./question-observed-command-match.ts";
import { validateAndBuildQuestionAnswer } from "./question-helpers.ts";
import {
  isScreenCardStillShown,
  planScreenCardKeys,
  showsSameDescriptions,
  type ScreenAskCardSource,
} from "./questions/ask-card-answer.ts";
import { readFileChangeEvidence } from "./questions/file-change-evidence.ts";
import {
  isSameApprovalStillOnScreen,
  isSameAskItemStillOnScreen,
  planApprovalKeysForScreen,
  planAskUserKeysForScreen,
  type ScreenKeyPlanResult,
} from "./question-observed-screen.ts";

const POST_KEYS_RETRY_DELAYS_MS: readonly number[] = [50, 100, 150, 200];

// Conservative post-key boundary: post_key_send_failed may have delivered partial keys, so keysSent is logged as true.
export const POST_KEY_MISMATCH_REASONS: ReadonlySet<ObservedScreenMismatchReason> = new Set([
  "post_key_send_failed",
  "post_key_screen_read_failed",
  "screen_unchanged_after_keys",
]);

interface AnswerObservedQuestionParams {
  readonly question: PendingQuestion;
  readonly payload: SubmitQuestionAnswerPayload;
  readonly boardService: BoardService;
  readonly herdrDispatch: HerdrDispatchPort | undefined;
  readonly answeredAt: string;
  /** Set when the card was read from the terminal screen, not from the conversation. */
  readonly screenCard?: ScreenAskCardSource;
  readonly homeDir?: string;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly conversationService?: ConversationService;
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
    return question.kind !== "approval" ? "non_option_answer" : null;
  }
  if (payload.answers.some((entry) => entry.freeText !== undefined)) return "free_text_not_allowed";
  if (question.kind !== "ask_user" || question.askUser === undefined) return "non_option_answer";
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
    return !res.ok || res.output.incomplete ? null : res.output.content;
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

interface PressContext {
  readonly boardService: BoardService;
  readonly sendKeys: NonNullable<HerdrDispatchPort["sendTerminalKeys"]>;
  readonly terminalId: TerminalId;
  readonly hcAddress: string;
  /** False once the board heard that the AI stopped anew, or went on, while this answer was being checked. */
  readonly isSameStop: () => boolean;
  readonly sleep: (ms: number) => Promise<void>;
}

/** Presses the planned keys, unless the plan failed or the AI stopped anew, and waits until the prompt is gone. */
async function pressPlannedKeys(
  press: PressContext,
  plan: ScreenKeyPlanResult,
  isStillSamePrompt: (screenText: string) => boolean,
): Promise<ObservedScreenMismatchReason | null> {
  if (!plan.ok) return plan.reason;
  if (!press.isSameStop()) return "prompt_not_on_screen";
  if (!(await sendKeysSafely(press.sendKeys, press.hcAddress, plan.keys))) return "post_key_send_failed";
  return confirmPromptClearedAfterKeys({
    boardService: press.boardService,
    terminalId: press.terminalId,
    isStillSamePrompt,
    sleep: press.sleep,
  });
}

async function verifyAndPressApproval(params: PressContext & {
  readonly question: PendingQuestion;
  readonly payload: ApprovalAnswerPayload;
  readonly readFileChange: () => Promise<FileChangeEvidence | null>;
}): Promise<ObservedScreenMismatchReason | null> {
  const detail = params.question.approval;
  if (detail === undefined) return "prompt_not_on_screen";
  // Read the records first, so that the screen the keys are planned on is the freshest thing.
  const changesFile = isFileChangeTool(detail.toolName);
  const readFileChange = async () => (changesFile ? ((await params.readFileChange()) ?? undefined) : undefined);
  const fileChange = await readFileChange();
  const beforeScreen = await readScreenText(params.boardService, params.terminalId);
  if (beforeScreen === null) return "screen_read_failed";
  const plan = planApprovalKeysForScreen(beforeScreen, detail, params.payload, fileChange);
  // The call may have been answered in the terminal and another one come while the screen was read.
  if (plan.ok && changesFile && JSON.stringify(await readFileChange()) !== JSON.stringify(fileChange)) return "command_mismatch";
  return pressPlannedKeys(params, plan, (after) => isSameApprovalStillOnScreen(after, detail, fileChange));
}

function planRecordCardKeys(
  rawScreen: string,
  item: AskUserQuestionItem,
  entry: AskUserAnswerEntry,
  homeDir: string | undefined,
): ScreenKeyPlanResult {
  const plan = planAskUserKeysForScreen(rawScreen, item, entry);
  if (!plan.ok) return plan;
  return showsSameDescriptions(rawScreen, item, homeDir) ? plan : { ok: false, reason: "question_mismatch" };
}

async function verifyAndPressAskBatch(params: PressContext & {
  readonly question: PendingQuestion;
  readonly payload: AskUserAnswerPayload;
  readonly screenCard: ScreenAskCardSource | undefined;
  readonly homeDir: string | undefined;
}): Promise<ObservedScreenMismatchReason | null> {
  const detail = params.question.askUser;
  const { screenCard } = params;
  if (detail === undefined) return "prompt_not_on_screen";
  const byQuestion = new Map<string, AskUserAnswerEntry>(
    params.payload.answers.map((entry) => [entry.question, entry]),
  );
  for (const item of detail.items) {
    const entry = byQuestion.get(item.question);
    if (entry === undefined) return "option_missing";
    const beforeScreen = await readScreenText(params.boardService, params.terminalId);
    if (beforeScreen === null) return "screen_read_failed";
    const plan = screenCard === undefined
      ? planRecordCardKeys(beforeScreen, item, entry, params.homeDir)
      : planScreenCardKeys(beforeScreen, item, entry, screenCard);
    const mismatch = await pressPlannedKeys(params, plan, (after) => screenCard === undefined
      ? isSameAskItemStillOnScreen(after, item)
      : isScreenCardStillShown(after, item));
    if (mismatch !== null) return mismatch;
  }
  return null;
}

/**
 * For a card read from the screen: false once the board knows the AI stopped to ask again after it was read, since the
 * same words on the screen are then another card. The waiting time comes from the board's memory, so an identical new
 * card the board has not been told about yet is not caught here.
 */
function isStillWaitingOnSameCard(summary: AgentSummary, question: PendingQuestion): boolean {
  return summary.status === "waiting" && summary.waitingKind === "answer" && summary.statusSince === question.askedAt;
}

function mismatchError(questionId: QuestionId, reason: ObservedScreenMismatchReason): AnswerQuestionResult {
  return { ok: false, code: "OBSERVED_SCREEN_MISMATCH", questionId, reason };
}

export async function executeObservedQuestionAnswer(
  params: AnswerObservedQuestionParams,
): Promise<AnswerQuestionResult> {
  const { question, payload, boardService, herdrDispatch, answeredAt } = params;
  const isMultiItemAsk = question.kind === "ask_user" && (question.askUser?.items.length ?? 0) > 1;
  if (question.kind === "login" || !question.answerableOnBoard || question.agentId === null || isMultiItemAsk) {
    return {
      ok: false,
      code: "QUESTION_NOT_ANSWERABLE_ON_BOARD",
      questionId: question.id,
      reason: question.kind === "login" ? "login_on_machine" : "observed_terminal_only",
    };
  }
  const freeTextViolation = checkObservedFreeTextGuard(question, payload);
  if (freeTextViolation !== null) {
    return { ok: false, code: "OBSERVED_FREE_TEXT_NOT_ALLOWED", questionId: question.id, reason: freeTextViolation };
  }
  const built = validateAndBuildQuestionAnswer({ question, payload, answeredAt });
  if (!built.ok) return { ok: false, code: "INVALID_QUESTION_ANSWER", questionId: question.id, reason: built.reason };
  const runtime = boardService.getAgentRuntime(question.agentId);
  if (
    runtime === null ||
    runtime.hcAddress === null ||
    !isAgentMachineReachable(runtime.summary) ||
    herdrDispatch?.sendTerminalKeys === undefined
  ) {
    return mismatchError(question.id, "screen_read_failed");
  }
  if (params.screenCard !== undefined && !isStillWaitingOnSameCard(runtime.summary, question)) {
    return mismatchError(question.id, "prompt_not_on_screen");
  }
  const sendKeys = herdrDispatch.sendTerminalKeys.bind(herdrDispatch);
  const sleep = params.sleep ?? defaultSleep;
  const { agentId } = question;
  const { statusSince, terminalId } = runtime.summary;
  const press: PressContext = {
    boardService, sendKeys, sleep, terminalId, hcAddress: runtime.hcAddress,
    isSameStop: () => boardService.getAgentRuntime(agentId)?.summary.statusSince === statusSince,
  };
  const mismatch = payload.kind === "approval"
    ? await verifyAndPressApproval({
      ...press, question, payload,
      readFileChange: () => readFileChangeEvidence({
        conversationService: params.conversationService, boardService, agentId,
        questionId: question.id, homeDir: params.homeDir,
      }),
    })
    : await verifyAndPressAskBatch({ ...press, question, payload, screenCard: params.screenCard, homeDir: params.homeDir });
  if (mismatch !== null) return mismatchError(question.id, mismatch);
  return { ok: true, output: { questionId: question.id, serverTime: answeredAt, answer: built.resolved } };
}
