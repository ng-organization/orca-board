// Puts the wrapped lines of an AskUserQuestion card back together. The screen indents a wrapped label and the
// description under it alike, so where a label ends is only known from the text the AI reports about the card.

export interface AskOptionRows {
  /** The option's first line exactly as the screen shows it, number and cursor included. */
  readonly line: string;
  /** The label part of that line. */
  readonly label: string;
  /** The lines under it: the rest of a wrapped label, then the description. */
  readonly below: readonly string[];
}

export interface AskCardRows {
  readonly question: readonly string[];
  readonly options: readonly AskOptionRows[];
}

export interface AskCardTexts {
  readonly question: string;
  readonly options: readonly { readonly label: string; readonly descriptionLines: readonly string[] }[];
}

const STATUS_PREFIX_RE = /^answer:\s*/u;
const LABEL_SEPARATOR = "·";
const WIDE_CHAR_RE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/u;
/** Claude leaves a little room at the right edge; the margin errs on the side of "may be wrapped". */
const RIGHT_MARGIN = 4;

const compact = (text: string): string => text.replace(/\s+/gu, "");

function displayWidth(text: string): number {
  return [...text].reduce((width, char) => width + (WIDE_CHAR_RE.test(char) ? 2 : 1), 0);
}

/** False only when the first word of the next line would still have fitted on this one, so nothing was wrapped. */
export function mayBeWrapped(line: string, next: string | undefined, columns: number): boolean {
  if (next === undefined) return false;
  const nextWord = next.trim().split(/\s+/u)[0] ?? "";
  return displayWidth(line.trimEnd()) + 1 + displayWidth(nextWord) > columns - RIGHT_MARGIN;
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

/** Cuts `length` non-space characters out of `text` starting at the `from`-th one, with the spaces between them kept. */
function sliceByInk(text: string, from: number, length: number): string {
  const ink = [...text.matchAll(/\S/gu)].flatMap((match) => Array.from({ length: match[0].length }, (_, unit) => match.index + unit));
  return text.slice(ink[from] ?? 0, (ink[from + length - 1] ?? -1) + 1);
}

function openingOf(question: readonly string[]): string {
  return `${compact(question.join(""))}(`;
}

/** The reported text names this very question; its options may lag behind the screen for a moment. */
export function statusNamesQuestion(question: readonly string[], statusText: string | null): boolean {
  return statusText !== null && compact(statusText.replace(STATUS_PREFIX_RE, "")).startsWith(openingOf(question));
}

/** The card's texts when the reported text spells exactly this screen in exactly one way, otherwise null. */
export function splitByStatusText(rows: AskCardRows, statusText: string | null): AskCardTexts | null {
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
    return { label, descriptionLines: option.below.slice(taken) };
  });
  return { question: sliceByInk(reported, 0, opening.length - 1), options };
}
