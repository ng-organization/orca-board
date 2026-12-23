import { createHash } from "node:crypto";
import type { AgentSummary, AskUserAnswerEntry, AskUserQuestionItem, QuestionId } from "@orca-board/contract";
import { scrubHomePaths } from "../../adapters/path-scrubber.ts";
import { makeObservedQuestionId } from "../question-helpers.ts";
import { planAskUserKeysForPrompt, type ScreenKeyPlanResult } from "../question-observed-screen.ts";
import { matchesQuestionText, parseActivePromptFromScreen } from "../question-observed-screen-parse.ts";
import { cardHoldsHomePath, readAskCardFromScreen, type AskCardOnScreen } from "./ask-card-screen.ts";

/** What the board keeps about a card it read from the screen, to read it the same way again before pressing keys. */
export interface ScreenAskCardSource {
  readonly statusText: string | null;
}

const ink = (text: string): string => text.replace(/\s+/gu, "");

/** Two readings are the same card when question, options and kind match; wrapping may differ after a resize. */
function cardKey(item: AskUserQuestionItem): string {
  return JSON.stringify([
    ink(item.question),
    item.multiSelect,
    item.options.map((option) => [ink(option.label), ink(option.description ?? "")]),
  ]);
}

/** `shown` may be cut short, but only where the screen says so with an ellipsis. */
function isDescriptionShownAs(shown: string, wanted: string): boolean {
  if (shown === wanted) return true;
  const cut = /^(.+)…$/u.exec(shown)?.[1];
  return cut !== undefined && wanted.startsWith(cut);
}

/** The same question with the same options, whether read from the conversation or from the screen. */
export function isSameAskItem(a: AskUserQuestionItem, b: AskUserQuestionItem): boolean {
  if (ink(a.question) !== ink(b.question) || a.multiSelect !== b.multiSelect || a.options.length !== b.options.length) return false;
  return a.options.every((option, at) => {
    const other = b.options[at];
    if (other === undefined || ink(option.label) !== ink(other.label)) return false;
    const [left, right] = [ink(option.description ?? ""), ink(other.description ?? "")];
    return isDescriptionShownAs(left, right) || isDescriptionShownAs(right, left);
  });
}

/**
 * Whether the text under each option is what the card says. Labels alone do not tell two questions apart: "go on" may
 * clear a cache or publish a release. Line breaks do not count, since they follow the width of the terminal. The card
 * has home paths blanked out, so the screen gets the same treatment, also for a path that runs over two lines.
 */
export function showsSameDescriptions(rawScreen: string, item: AskUserQuestionItem, homeDir: string | undefined): boolean {
  const prompt = parseActivePromptFromScreen(rawScreen);
  if (prompt === null) return false;
  return item.options.every((option, at) => {
    const from = prompt.options[at]?.lineIndex;
    if (from === undefined) return false;
    const next = prompt.options[at + 1]?.lineIndex;
    const below = prompt.lines.slice(from + 1, next);
    const blankAt = below.findIndex((line) => line.trim() === "");
    const lines = (blankAt < 0 ? below : below.slice(0, blankAt)).map((line) => line.trim());
    const wanted = ink(option.description ?? "");
    return [" ", ""].some((gap) => isDescriptionShownAs(ink(scrubHomePaths(lines.join(gap), homeDir)), wanted));
  });
}

/** One id per card: the next card gets another id even when it asks the same thing again. It holds no card text. */
export function makeScreenCardId(agent: Pick<AgentSummary, "id" | "statusSince">, item: AskUserQuestionItem): QuestionId {
  const digest = createHash("sha256").update(JSON.stringify([agent.id, agent.statusSince, cardKey(item)])).digest("hex");
  return makeObservedQuestionId("obs", agent.id, digest.slice(0, 16));
}

/** The card the board may offer: complete on the screen, shown unchanged, and one the key plan accepts as it stands. */
export function findOfferableCard(rawScreen: string, statusText: string | null, homeDir: string | undefined): AskCardOnScreen | null {
  const card = readAskCardFromScreen(rawScreen, statusText);
  const first = card?.item.options[0];
  if (card === null || first === undefined || cardHoldsHomePath(card, homeDir)) return null;
  const trial = planAskUserKeysForPrompt(card.prompt, card.item, { question: card.item.question, selectedLabels: [first.label] });
  return trial.ok ? card : null;
}

export function planScreenCardKeys(
  rawScreen: string,
  item: AskUserQuestionItem,
  entry: AskUserAnswerEntry,
  source: ScreenAskCardSource,
): ScreenKeyPlanResult {
  const card = readAskCardFromScreen(rawScreen, source.statusText);
  if (card === null) return { ok: false, reason: "prompt_not_on_screen" };
  const plan = planAskUserKeysForPrompt(card.prompt, item, entry);
  if (!plan.ok) return plan;
  return cardKey(card.item) === cardKey(item) ? plan : { ok: false, reason: "option_order_mismatch" };
}

/**
 * After the keys: is this card still open? Looser than the reading before the keys on purpose. A missing cursor, another
 * footer or a half-typed answer must not pass for "answered", so the question and the first line of each option suffice.
 * It says yes wherever `isSameAskItemStillOnScreen` does, and also for wrapped labels.
 */
export function isScreenCardStillShown(rawScreen: string, item: AskUserQuestionItem): boolean {
  const prompt = parseActivePromptFromScreen(rawScreen);
  if (prompt === null || !matchesQuestionText(prompt.aboveLines, item.question)) return false;
  return item.options.every((option, at) => {
    const firstLine = prompt.options[at]?.cleanLabel;
    return firstLine !== undefined && ink(option.label).startsWith(ink(firstLine));
  });
}
