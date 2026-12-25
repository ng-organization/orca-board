// Puts the wrapped lines of an AskUserQuestion card back together. The screen indents a wrapped label and the
// description under it alike, so where a label ends is only known from the text the AI reports about the card.

export interface AskLineEntry {
  /** The line as the screen shows it (with leading box bar or indentation kept for width checks). */
  readonly raw: string;
  /** The trimmed text of the line; empty string marks a blank line inside the card. */
  readonly text: string;
}

export interface AskOptionRows {
  /** The option's first line exactly as the screen shows it, number and cursor included. */
  readonly line: string;
  /** The label part of that line. */
  readonly label: string;
  /** The lines under it: the rest of a wrapped label, then the description. */
  readonly below: readonly string[];
  /** The raw lines under it (indentation preserved) for right-margin wrap checks. */
  readonly belowRaw?: readonly string[];
}

export interface AskCardRows {
  readonly question: readonly string[];
  /** The raw question lines (indentation and box bar preserved) for right-margin wrap checks. */
  readonly questionRaw?: readonly string[];
  readonly options: readonly AskOptionRows[];
}

export interface JoinedCardText {
  readonly text: string;
  readonly wrapOffsets: readonly number[];
}

export interface AskCardTexts {
  readonly question: string;
  readonly questionWrapOffsets?: readonly number[];
  readonly options: readonly {
    readonly label: string;
    readonly descriptionLines: readonly string[];
    readonly descriptionRawLines?: readonly string[];
  }[];
}

const STATUS_PREFIX_RE = /^answer:\s*/u;
const LABEL_SEPARATOR = "·";
const WIDE_CHAR_RE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/gu;
/** Claude leaves a little room at the right edge; the margin errs on the side of "may be wrapped". */
const RIGHT_MARGIN = 4;

const compact = (text: string): string => text.replace(/\s+/gu, "");

function displayWidth(text: string): number {
  return text.replace(WIDE_CHAR_RE, "xx").length;
}

/** False only when the first word of the next line would still have fitted on this one, so nothing was wrapped. */
export function mayBeWrapped(line: string, next: string | undefined, columns: number): boolean {
  if (next === undefined) return false;
  const nextWord = next.trim().split(/\s+/u)[0] ?? "";
  return displayWidth(line.trimEnd()) + 1 + displayWidth(nextWord) > columns - RIGHT_MARGIN;
}

function collapseBlankLines(lines: readonly AskLineEntry[]): AskLineEntry[] {
  const collapsed: AskLineEntry[] = [];
  for (const entry of lines) {
    if (entry.text.length === 0) {
      if (collapsed.length > 0 && collapsed.at(-1)?.text !== "") {
        collapsed.push({ raw: entry.raw, text: "" });
      }
      continue;
    }
    collapsed.push(entry);
  }
  while (collapsed.at(-1)?.text === "") collapsed.pop();
  return collapsed;
}

function joinCollapsedLines(
  lines: readonly AskLineEntry[],
  joinGap: (prev: AskLineEntry, curr: AskLineEntry, offset: number) => string,
  onNonBlank?: (entry: AskLineEntry) => void,
): string {
  const collapsed = collapseBlankLines(lines);
  let out = "";
  for (let i = 0; i < collapsed.length; i += 1) {
    const curr = collapsed[i];
    if (curr === undefined) continue;
    if (curr.text.length === 0) {
      out += "\n\n";
      continue;
    }
    const prev = collapsed[i - 1];
    if (prev !== undefined && prev.text.length > 0) {
      out += joinGap(prev, curr, out.length);
    }
    out += curr.text;
    onNonBlank?.(curr);
  }
  return out;
}

/**
 * Joins screen lines preserving unambiguous hard newlines while collapsing runs of blank lines to at most one.
 * Records the character offset of every uncertain soft-wrap join space inserted between adjacent non-blank lines.
 */
export function joinCardLinesWithWraps(lines: readonly AskLineEntry[], columns: number): JoinedCardText {
  const wrapOffsets: number[] = [];
  const text = joinCollapsedLines(lines, (prev, curr, offset) => {
    if (mayBeWrapped(prev.raw, curr.text, columns)) {
      wrapOffsets.push(offset);
      return " ";
    }
    return "\n";
  });
  return { text, wrapOffsets };
}

/**
 * Joins screen lines preserving unambiguous hard newlines while collapsing runs of blank lines to at most one.
 * Adjacent non-blank lines that may have soft-wrapped at the right margin are joined into one paragraph.
 */
export function joinCardLines(lines: readonly AskLineEntry[], columns: number): string {
  return joinCardLinesWithWraps(lines, columns).text;
}

/** Builds line entries pairing trimmed display strings with their original raw lines. */
export function toAskLineEntries(texts: readonly string[], rawLines?: readonly string[]): readonly AskLineEntry[] {
  return texts.map((text, index) => ({
    raw: rawLines?.[index] ?? text,
    text,
  }));
}

/** Every way to cut the options into label and description so that the labels spell `rest`, the closing bracket included. */
function findCuts(options: readonly AskOptionRows[], rest: string): readonly (readonly number[])[] {
  const [option, ...others] = options;
  if (option === undefined) return rest === "" ? [[]] : [];
  const end = others.length === 0 ? ")" : LABEL_SEPARATOR;
  const cuts: (readonly number[])[] = [];
  let label = compact(option.label);
  for (let taken = 0; taken <= option.below.length; taken += 1) {
    if (taken > 0) label += compact(option.below[taken - 1] ?? "");
    if (!rest.startsWith(label + end)) continue;
    for (const tail of findCuts(others, rest.slice(label.length + end.length))) cuts.push([taken, ...tail]);
  }
  return cuts;
}

function inkPositions(text: string): number[] {
  const ink: number[] = [];
  for (let at = 0; at < text.length; at += 1) if (/\S/u.test(text.charAt(at))) ink.push(at);
  return ink;
}

/** Cuts `length` non-space characters out of `text` starting at the `from`-th one, with the spaces between them kept. */
function sliceByInk(text: string, from: number, length: number): string {
  const ink = inkPositions(text);
  return text.slice(ink[from] ?? 0, (ink[from + length - 1] ?? -1) + 1);
}

/**
 * Joins screen question lines guided by the matching status text so soft-wrapped lines keep the exact spacing
 * reported by the AI (no inserted space inside broken URLs or CJK words) while preserving unambiguous hard newlines.
 */
function joinQuestionByStatusText(lines: readonly AskLineEntry[], reported: string, columns: number): string {
  const ink = inkPositions(reported);
  let inkCursor = 0;
  return joinCollapsedLines(
    lines,
    (prev, curr) => {
      const prevEnd = ink[inkCursor - 1] ?? -1;
      const currStart = ink[inkCursor] ?? prevEnd + 1;
      if (currStart <= prevEnd + 1) return "";
      return mayBeWrapped(prev.raw, curr.text, columns) ? " " : "\n";
    },
    (curr) => {
      inkCursor += compact(curr.text).length;
    },
  );
}

function openingOf(question: readonly string[]): string {
  return `${compact(question.join(""))}(`;
}

/** The reported text names this very question; its options may lag behind the screen for a moment. */
export function statusNamesQuestion(question: readonly string[], statusText: string | null): boolean {
  return statusText !== null && compact(statusText.replace(STATUS_PREFIX_RE, "")).startsWith(openingOf(question));
}

/** The card's texts when the reported text spells exactly this screen in exactly one way, otherwise null. */
export function splitByStatusText(rows: AskCardRows, statusText: string | null, columns: number): AskCardTexts | null {
  if (statusText === null) return null;
  const reported = statusText.replace(STATUS_PREFIX_RE, "");
  const inked = compact(reported);
  const opening = openingOf(rows.question);
  if (!inked.startsWith(opening)) return null;
  const cuts = findCuts(rows.options, inked.slice(opening.length));
  const cut = cuts[0];
  if (cut === undefined || cuts.length !== 1) return null;
  let at = opening.length;
  const options = rows.options.map((option, index) => {
    const taken = cut[index] ?? 0;
    const length = compact(option.label + option.below.slice(0, taken).join("")).length;
    const label = sliceByInk(reported, at, length);
    at += length + 1;
    const descriptionRawLines = option.belowRaw?.slice(taken);
    return {
      label,
      descriptionLines: option.below.slice(taken),
      ...(descriptionRawLines !== undefined ? { descriptionRawLines } : {}),
    };
  });
  const question = joinQuestionByStatusText(toAskLineEntries(rows.question, rows.questionRaw), reported, columns);
  return { question, options };
}
