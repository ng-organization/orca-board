import { createHash } from "node:crypto";
import type {
  AgentId,
  AskUserQuestionItem,
  ConversationBlock,
  PendingQuestion,
  QuestionId,
} from "@orca-board/contract";
import { ASK_TOOL_NAMES, extractObservedQuestionFromBlocks } from "../../adapters/observed-question-extractor.ts";
import { makeObservedQuestionId } from "../question-helpers.ts";
import { isSameAskItem } from "./ask-card-answer.ts";

// Tells whether two readings of a hand-started AI are about the same time it asked (#1509). The list uses it to keep the
// id of a card, and the press uses it to refuse a card the AI has moved past. When in doubt the answer is no.

const DIGEST_CHARS = 16;

interface RecordedBlock {
  readonly id: string;
  /** Set for a finished call that asked the owner something; null inside when its input could not be read. */
  readonly finishedAsk?: { readonly items: readonly AskUserQuestionItem[] | null };
}

/** The end of a conversation file, as far as it says which call the AI waits on. */
export interface RecordedCalls {
  /** The call the AI waits on, unique across sessions; null when every recorded call is finished. */
  readonly waitingCall: string | null;
  /** The same, among the calls that ask the owner something: a command running beside them says nothing about a card. */
  readonly waitingAsk: string | null;
  readonly blocks: readonly RecordedBlock[];
}

/**
 * Where a card came from. A card read from the screen keeps the place the conversation had reached, and the question
 * that was waiting there, if any: the conversation can hold a call whose content could not be read.
 */
type CardOrigin =
  | { readonly kind: "record"; readonly call: string }
  | {
      readonly kind: "screen";
      readonly recordSeen: boolean;
      readonly lastBlockId: string | null;
      readonly waitingAsk: string | null;
    };

export interface HeldCard {
  readonly question: PendingQuestion;
  readonly origin: CardOrigin;
}

/** One fresh look at an AI; `record` is null when its conversation could not be read. */
export interface AgentReading {
  readonly question: PendingQuestion;
  readonly record: RecordedCalls | null;
}

function readFinishedAsk(block: Extract<ConversationBlock, { readonly kind: "tool_call" }>): RecordedBlock {
  const extracted = extractObservedQuestionFromBlocks([{ ...block, status: "running" }]);
  return { id: block.id, finishedAsk: { items: extracted?.kind === "ask_user" ? extracted.askUser.items : null } };
}

export function readRecordedCalls(sessionId: string | null, blocks: readonly ConversationBlock[]): RecordedCalls {
  const running = blocks.filter((block) => block.kind === "tool_call").filter((block) => block.status === "running");
  const nameOf = (call: (typeof running)[number] | undefined): string | null => (
    call === undefined ? null : JSON.stringify([sessionId, call.toolCallId])
  );
  return {
    waitingCall: nameOf(running.at(-1)),
    waitingAsk: nameOf(running.findLast((call) => ASK_TOOL_NAMES.has(call.toolName))),
    blocks: blocks.map((block) => (
      block.kind === "tool_call" && block.status !== "running" && ASK_TOOL_NAMES.has(block.toolName)
        ? readFinishedAsk(block)
        : { id: block.id }
    )),
  };
}

export function screenOrigin(record: RecordedCalls | null): CardOrigin {
  return {
    kind: "screen", recordSeen: record !== null,
    lastBlockId: record?.blocks.at(-1)?.id ?? null, waitingAsk: record?.waitingAsk ?? null,
  };
}

function digestOf(...parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, DIGEST_CHARS);
}

/** One id per recorded call; it holds no text of the question. */
export function makeRecordCardId(agentId: AgentId, call: string): QuestionId {
  return makeObservedQuestionId("obs", agentId, digestOf(agentId, call));
}

/** The next id for a card that reads exactly like `previous` but is known to be asked again. */
export function makeRepeatedCardId(agentId: AgentId, previous: QuestionId, record: RecordedCalls | null): QuestionId {
  return makeObservedQuestionId("obs", agentId, digestOf(agentId, previous, record?.blocks.at(-1)?.id ?? ""));
}

/** Whether this id was given to a card of this AI, be it the present card or an earlier one. */
export function isCardIdOfAgent(questionId: QuestionId, agentId: AgentId): boolean {
  const digest = questionId.slice(-DIGEST_CHARS);
  return questionId === makeObservedQuestionId("obs", agentId) || questionId === makeObservedQuestionId("obs", agentId, digest);
}

/** True when the fresh look shows a question of its own, and it is another one than on the card. */
function showsAnotherQuestion(card: PendingQuestion, now: PendingQuestion): boolean {
  if (now.kind === "approval" && !now.answerableOnBoard) return false;
  if (now.kind !== card.kind) return true;
  const item = card.askUser?.items[0];
  return item !== undefined && now.askUser?.items.some((other) => isSameAskItem(item, other)) !== true;
}

/** What was recorded after the card was read; everything when that place is unknown, null when it cannot be found. */
function blocksSince(origin: Extract<CardOrigin, { readonly kind: "screen" }>, record: RecordedCalls): readonly RecordedBlock[] | null {
  if (!origin.recordSeen || origin.lastBlockId === null) return record.blocks;
  const at = record.blocks.findIndex((block) => block.id === origin.lastBlockId);
  return at < 0 ? null : record.blocks.slice(at + 1);
}

function isFinishedAskOf(card: PendingQuestion, block: RecordedBlock): boolean {
  if (block.finishedAsk === undefined) return false;
  const item = card.askUser?.items[0];
  const { items } = block.finishedAsk;
  return item === undefined || items === null || items.some((other) => isSameAskItem(item, other));
}

export function isSameOccurrence(held: HeldCard, now: AgentReading): boolean {
  const { question: card, origin } = held;
  const { record } = now;
  if (record !== null && origin.kind === "record") return record.waitingCall === origin.call;
  if (card.askedAt !== now.question.askedAt || showsAnotherQuestion(card, now.question)) return false;
  if (record === null || origin.kind === "record") return true;
  // On top of the words, not instead of them: one call can hold several questions.
  if (origin.waitingAsk !== null && record.waitingAsk !== origin.waitingAsk) return false;
  const since = blocksSince(origin, record);
  return since !== null && !since.some((block) => isFinishedAskOf(card, block));
}
