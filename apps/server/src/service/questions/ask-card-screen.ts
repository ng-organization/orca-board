import { AskUserQuestionItemSchema, type AskUserQuestionItem } from "@orca-board/contract";
import { scrubHomePaths } from "../../adapters/path-scrubber.ts";
import {
  parseActivePromptFromScreen,
  type ParsedActivePrompt,
  type ParsedScreenOption,
} from "../question-observed-screen-parse.ts";
import {
  joinCardLinesWithWraps,
  mayBeWrapped,
  splitByStatusText,
  statusNamesQuestion,
  toAskLineEntries,
  type AskCardRows,
  type AskCardTexts,
  type AskLineEntry,
  type AskOptionRows,
} from "./ask-card-text.ts";

// Reads the AskUserQuestion card Claude Code is showing right now (#1406). The board lists the card from this and
// checks the same reading again before it presses a key. Anything that is not clearly a complete card reads as null:
// the owner then answers in the terminal.

const CARD_RULE_RE = /^\s*─{20,}\s*$/u;
const SINGLE_HEADER_RE = /^\s*(?:Ask · |☐ )(\S.*)$/u;
const OLD_MULTI_HEADER_RE = /^← {2}[☐☒] (\S.*?) {2}✔ Submit {2}→$/u;
const STEPS_HEADER_RE = /^\s*Ask {2}(\S.*) {3}Submit\s*$/u;
const OLD_TAB_MARK_RE = /[☐☒]/u;
const FREE_TEXT_ROW_RE = /^Type something(?: else)?\.?$/u;
const CHAT_ROW = "Chat about this";
const NEXT_ROW_RE = /^(?:Submit|Next)$/u;
const SCROLLED_ROWS_RE = /^\s*[↑↓]\s|\+\d+ more\b/u;
const PICK_FOOTER_RE = /\b(?:enter to select|space to (?:toggle|select))\b/iu;
const CANCEL_FOOTER_RE = /\besc to cancel\b/iu;
const NUMBER_COLUMN_RE = /^[\s❯>›→]*(?=\d+[.)]\s)/u;
const FINAL_PAGE_LABELS = ["Submit answers", "Cancel"] as const;

export interface AskCardOnScreen {
  readonly item: AskUserQuestionItem;
  /** The parsed prompt with every option carrying its full label, wrapped lines included. */
  readonly prompt: ParsedActivePrompt;
}

interface CardHeader {
  readonly kind: "single" | "steps";
  readonly title: string;
}

interface CardFrame {
  readonly header: CardHeader;
  readonly questionLines: readonly string[];
  readonly questionRawLines: readonly string[];
  /** Several question lines without Claude's `│`: some of them may be other text. */
  readonly questionUnsure: boolean;
  /** Columns of the terminal: the rule above the card spans all of them. */
  readonly columns: number;
}

function readHeader(line: string): CardHeader | null {
  const steps = STEPS_HEADER_RE.exec(line)?.[1];
  if (steps !== undefined) return { kind: "steps", title: steps };
  const title = (SINGLE_HEADER_RE.exec(line) ?? OLD_MULTI_HEADER_RE.exec(line))?.[1]?.trim();
  return title === undefined || OLD_TAB_MARK_RE.test(title) ? null : { kind: "single", title };
}

/** Claude marks every line of a wrapped or multi-line question with `│`, so a mix means other text got in. */
function readQuestionLines(lines: readonly string[]): readonly AskLineEntry[] | null {
  const filled = lines.filter((line) => line.trim().length > 0);
  const barred = filled.filter((line) => /^\s*│/u.test(line));
  if (filled.length === 0 || (barred.length > 0 && barred.length !== filled.length)) return null;
  const entries = filled.map((raw) => ({ raw, text: raw.replace(/^\s*│/u, "").trim() }));
  const firstNonEmpty = entries.findIndex((entry) => entry.text.length > 0);
  const lastNonEmpty = entries.findLastIndex((entry) => entry.text.length > 0);
  if (firstNonEmpty < 0 || lastNonEmpty < 0) return null;
  const collapsed: AskLineEntry[] = [];
  for (const entry of entries.slice(firstNonEmpty, lastNonEmpty + 1)) {
    if (entry.text.length === 0 && collapsed.at(-1)?.text === "") continue;
    collapsed.push(entry);
  }
  return collapsed;
}

function readFrame(prompt: ParsedActivePrompt, firstRow: number): CardFrame | null {
  const ruleAt = prompt.lines.slice(0, firstRow).findLastIndex((line) => CARD_RULE_RE.test(line));
  if (ruleAt < 0 || (prompt.lines[ruleAt + 2] ?? "").trim().length > 0) return null;
  const card = prompt.lines.slice(ruleAt + 1);
  const footer = card.join(" ");
  if (card.some((line) => SCROLLED_ROWS_RE.test(line))) return null;
  if (!PICK_FOOTER_RE.test(footer) || !CANCEL_FOOTER_RE.test(footer)) return null;
  const header = readHeader(prompt.lines[ruleAt + 1] ?? "");
  const questionRows = prompt.lines.slice(ruleAt + 3, firstRow);
  const questionEntries = readQuestionLines(questionRows);
  if (header === null || questionEntries === null || questionEntries.length === 0) return null;
  const questionLines = questionEntries.map((entry) => entry.text);
  const questionRawLines = questionEntries.map((entry) => entry.raw);
  const nonEmptyCount = questionLines.filter((line) => line.length > 0).length;
  const questionUnsure = nonEmptyCount > 1 && !questionRows.some((line) => /^\s*│/u.test(line));
  return { header, questionLines, questionRawLines, questionUnsure, columns: (prompt.lines[ruleAt] ?? "").trim().length };
}

/** How many leading rows are the AI's own options; the rest must be exactly the rows Claude adds itself. */
function countOwnOptions(options: readonly ParsedScreenOption[]): number | null {
  const freeTextAt = options.findLastIndex((option) => option.optionNumber !== null && FREE_TEXT_ROW_RE.test(option.cleanLabel));
  if (freeTextAt < 1 || options[freeTextAt]?.checked === true) return null;
  const own = options.slice(0, freeTextAt);
  const multiSelect = own[0]?.checked !== null;
  if (own.some((option) => (option.checked !== null) !== multiSelect)) return null;
  const rest = options.slice(freeTextAt + 1);
  const next = rest[0];
  const hasNextRow = next !== undefined && next.optionNumber === null && NEXT_ROW_RE.test(next.cleanLabel);
  const tail = hasNextRow ? rest.slice(1) : rest;
  if (hasNextRow !== multiSelect || tail.length > 1) return null;
  return tail.every((option) => option.optionNumber !== null && option.cleanLabel === CHAT_ROW) ? freeTextAt : null;
}

function numberColumn(line: string): number | null {
  return NUMBER_COLUMN_RE.exec(line)?.[0].length ?? null;
}

/** The lines of each option; null when a line between them could belong to something else. */
function readOptionRows(prompt: ParsedActivePrompt, count: number): readonly AskOptionRows[] | null {
  const column = numberColumn(prompt.lines[prompt.options[0]?.lineIndex ?? -1] ?? "");
  if (column === null) return null;
  const rows: AskOptionRows[] = [];
  for (let at = 0; at < count; at += 1) {
    const option = prompt.options[at];
    if (option === undefined || numberColumn(prompt.lines[option.lineIndex] ?? "") !== column) return null;
    const end = prompt.options[at + 1]?.lineIndex ?? prompt.lines.findIndex((line, row) => row > option.lineIndex && line.trim() === "");
    if (end < 0) return null;
    const below = prompt.lines.slice(option.lineIndex + 1, end);
    if (below.some((line) => line.trim().length === 0 || line.search(/\S/u) <= column)) return null;
    rows.push({
      line: prompt.lines[option.lineIndex] ?? "",
      label: option.cleanLabel,
      below: below.map((line) => line.trim()),
      belowRaw: below,
    });
  }
  return rows;
}

/**
 * The reported options can be those of another card: during a call with several questions they stay those of the first
 * one, and after a new card they may lag behind. Labels are then taken as they stand, and only when none can be wrapped.
 */
function takeStandingText(rows: AskCardRows, columns: number): AskCardTexts | null {
  const unsure = rows.options.some((option) => mayBeWrapped(option.line, option.below[0], columns) || option.label.endsWith("✔"));
  if (unsure) return null;
  const joinedQuestion = joinCardLinesWithWraps(toAskLineEntries(rows.question, rows.questionRaw), columns);
  return {
    question: joinedQuestion.text,
    ...(joinedQuestion.wrapOffsets.length > 0 ? { questionWrapOffsets: joinedQuestion.wrapOffsets } : {}),
    options: rows.options.map((option) => ({
      label: option.label,
      descriptionLines: option.below,
      ...(option.belowRaw !== undefined ? { descriptionRawLines: option.belowRaw } : {}),
    })),
  };
}

function readFinalPage(prompt: ParsedActivePrompt, frame: CardFrame): AskCardOnScreen | null {
  const tabs = frame.header.title.split(/ {3,}/u);
  const labels = prompt.options.map((option) => option.cleanLabel);
  if (frame.header.kind !== "steps" || !tabs.every((tab) => tab.endsWith("✔"))) return null;
  if (labels.length !== FINAL_PAGE_LABELS.length || FINAL_PAGE_LABELS.some((label, at) => labels[at] !== label)) return null;
  if (readOptionRows(prompt, labels.length) === null) return null;
  const joinedQuestion = joinCardLinesWithWraps(
    toAskLineEntries(frame.questionLines, frame.questionRawLines),
    frame.columns,
  );
  return toCard(
    prompt,
    {
      question: joinedQuestion.text,
      ...(joinedQuestion.wrapOffsets.length > 0 ? { questionWrapOffsets: joinedQuestion.wrapOffsets } : {}),
      options: labels.map((label) => ({ label, descriptionLines: [] })),
    },
    false,
    frame.columns,
  );
}

function toCard(
  prompt: ParsedActivePrompt,
  texts: AskCardTexts,
  multiSelect: boolean,
  columns: number,
  header?: string,
): AskCardOnScreen | null {
  const item = AskUserQuestionItemSchema.safeParse({
    question: texts.question,
    ...(texts.questionWrapOffsets !== undefined && texts.questionWrapOffsets.length > 0
      ? { questionWrapOffsets: texts.questionWrapOffsets }
      : {}),
    ...(header !== undefined ? { header } : {}),
    multiSelect,
    allowFreeText: false,
    options: texts.options.map(({ label, descriptionLines, descriptionRawLines }) => {
      const joinedDesc =
        descriptionLines.length > 0
          ? joinCardLinesWithWraps(toAskLineEntries(descriptionLines, descriptionRawLines), columns)
          : null;
      return {
        label,
        ...(joinedDesc !== null ? { description: joinedDesc.text } : {}),
        ...(joinedDesc !== null && joinedDesc.wrapOffsets.length > 0
          ? { descriptionWrapOffsets: joinedDesc.wrapOffsets }
          : {}),
      };
    }),
  });
  if (!item.success || new Set(texts.options.map((option) => option.label)).size !== texts.options.length) return null;
  const options = prompt.options.map((option, at) => ({ ...option, cleanLabel: texts.options[at]?.label ?? option.cleanLabel }));
  return { item: item.data, prompt: { ...prompt, options } };
}

/** `statusText` is what the AI reports about the card; it only ever confirms what the screen shows. */
export function readAskCardFromScreen(rawScreen: string, statusText: string | null): AskCardOnScreen | null {
  const prompt = parseActivePromptFromScreen(rawScreen);
  const firstRow = prompt?.options[0]?.lineIndex;
  if (prompt === null || firstRow === undefined || prompt.options.filter((option) => option.hasCursor).length !== 1) return null;
  const frame = readFrame(prompt, firstRow);
  if (frame === null) return null;
  const count = countOwnOptions(prompt.options);
  if (count === null) return readFinalPage(prompt, frame);
  const options = readOptionRows(prompt, count);
  if (options === null) return null;
  const rows: AskCardRows = { question: frame.questionLines, questionRaw: frame.questionRawLines, options };
  const confirmed = splitByStatusText(rows, statusText, frame.columns);
  const mayStandAlone = (frame.header.kind === "steps" && !frame.questionUnsure) || statusNamesQuestion(rows.question, statusText);
  const texts = confirmed ?? (mayStandAlone ? takeStandingText(rows, frame.columns) : null);
  if (texts === null) return null;
  return toCard(
    prompt,
    texts,
    prompt.options[0]?.checked !== null,
    frame.columns,
    frame.header.kind === "single" ? frame.header.title : undefined,
  );
}

/** True when the board would have to show the card with a home path blanked out, so its text would differ from the screen. */
export function cardHoldsHomePath(card: AskCardOnScreen, homeDir: string | undefined): boolean {
  const { question, header, options } = card.item;
  const texts = [question, header ?? "", ...options.flatMap((option) => [option.label, option.description ?? ""])];
  return texts.some((text) => [text, text.replace(/\s+/gu, "")].some((form) => scrubHomePaths(form, homeDir) !== form));
}
