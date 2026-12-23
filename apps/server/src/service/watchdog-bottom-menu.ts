/**
 * Pure screen parser for the watchdog prompt rules: finds the choice menu a TUI is
 * stopped on, i.e. aligned option rows that are the very last thing on the screen
 * (only blank lines, box edges and key hints may follow). Ordinary output that merely
 * mentions the same words is followed by a prompt line, status bar or spinner, or has
 * no aligned rows, so it never forms such a menu. A looser reading also accepts a wrapped
 * key hint or one closing status line; text quoting a whole dialog can look like that, so
 * it is marked as not exact and must never lead to an automatic action.
 */

export interface MenuOption {
  /** Index into the screen lines passed in. */
  readonly lineIndex: number;
  /** Option text without cursor and number; wrapped lines are joined with a space. */
  readonly label: string;
}

export interface BottomMenu {
  /** Options top to bottom, exactly as displayed. */
  readonly options: readonly MenuOption[];
  /** Index into `options` of the row the cursor is on; null when no cursor glyph is visible. */
  readonly cursorOptionIndex: number | null;
  /** Non-blank dialog lines above the first option, top to bottom, up to the enclosing box edge. */
  readonly header: readonly string[];
  /** The paragraph directly above the first option (normally the question). */
  readonly question: readonly string[];
  /** The header again, split at blank lines and with its indentation kept, to tell wrapped lines from separate ones. */
  readonly paragraphs: readonly (readonly string[])[];
  /** Screen width, taken from the full-width rule the header starts below; null without one. */
  readonly ruleWidth: number | null;
  /** Key hint lines below the options. */
  readonly hints: readonly string[];
  /** False when only the looser reading found this menu. */
  readonly exactLayout: boolean;
}

type LineKind = "blank" | "edge" | "hint" | "text";

interface ScreenLine {
  readonly index: number;
  readonly text: string;
  readonly kind: LineKind;
}

interface OptionRow {
  readonly labelColumn: number;
  readonly hasCursor: boolean;
  readonly label: string;
}

const MAX_HEADER_LINES = 24;
const MIN_OPTIONS = 2;
const EDGE_PATTERN = /^[\s─━═╌┄╭╮╰╯┌┐└┘├┤▔▁]+$/u;
const FULL_RULE_PATTERN = /^─+$/u;
const BOX_LEFT_PATTERN = /^\s*[│┃] ?/u;
const BOX_RIGHT_PATTERN = /\s*[│┃]\s*$/u;
/** Key hints read "<key> to <action>"; requiring the "to" keeps prose such as "Tables updated" out. */
const KEY_HINT_START = String.raw`^\s*(?:keyboard:|↑\S*\s|(?:press\s+)?(?:enter|esc|tab|shift\+tab|ctrl\+\S)(?:\/\S+)?\s+to\b)`;
const KEY_HINT_START_PATTERN = new RegExp(KEY_HINT_START, "iu");
/** Input boxes, spinners and output bullets: the program has moved on, so no menu above them is open. */
const LIVE_LINE_PATTERN = /^\s*[>❯›●⏺✻✽✶✢·*⎿\u2800-\u28FF]/u;
const HINT_PATTERN = new RegExp(String.raw`${KEY_HINT_START}.*\b(?:confirm|cancel|exit|select|navigate|close|continue)\b`, "iu");
const OPTION_PATTERN = /^(\s*)([❯›>]\s+)?((?:\d{1,2}[.)]\s+)?)(\S.*)$/u;

function toScreenLine(raw: string, index: number): ScreenLine {
  const boxed = BOX_LEFT_PATTERN.test(raw) && BOX_RIGHT_PATTERN.test(raw);
  const text = (boxed ? raw.replace(BOX_LEFT_PATTERN, "").replace(BOX_RIGHT_PATTERN, "") : raw).trimEnd();
  if (text.trim().length === 0) return { index, text: "", kind: "blank" };
  if (EDGE_PATTERN.test(text)) return { index, text, kind: "edge" };
  return { index, text, kind: HINT_PATTERN.test(text) ? "hint" : "text" };
}

/** A key hint wrapped over two lines may only read as a hint once joined. */
function markWrappedHints(lines: readonly ScreenLine[]): readonly ScreenLine[] {
  const wrapped = new Set(lines.flatMap((line, pos) => {
    const next = lines[pos + 1];
    const joins = line.kind === "text" && next !== undefined && next.kind !== "blank" && next.kind !== "edge" &&
      !LIVE_LINE_PATTERN.test(next.text) && KEY_HINT_START_PATTERN.test(line.text) && HINT_PATTERN.test(`${line.text} ${next.text.trim()}`);
    return joins ? [pos, pos + 1] : [];
  }));
  return lines.map((line, pos) => (wrapped.has(pos) ? { ...line, kind: "hint" } : line));
}

function parseOptionRow(text: string): OptionRow | null {
  const match = OPTION_PATTERN.exec(text);
  if (match === null) return null;
  const [, indent = "", cursor = "", , label = ""] = match;
  return { labelColumn: indent.length + cursor.length, hasCursor: cursor.length > 0, label: label.trim() };
}

function findLastTextPosition(lines: readonly ScreenLine[], endPos: number): number {
  return lines.slice(0, endPos).findLastIndex((line) => line.kind === "text");
}

/** One status line may sit below a menu, provided a key hint or box edge closes the menu first. */
function skipStatusLine(lines: readonly ScreenLine[], lastPos: number): number {
  const statusLine = lines[lastPos];
  if (statusLine === undefined || LIVE_LINE_PATTERN.test(statusLine.text)) return -1;
  const previousPos = findLastTextPosition(lines, lastPos);
  const closed = lines.slice(previousPos + 1, lastPos).some((line) => line.kind === "hint" || line.kind === "edge");
  return closed ? previousPos : -1;
}

/** Column shared by all option labels: taken from the cursor row, else from the last row. */
function resolveLabelColumn(lines: readonly ScreenLine[], lastPos: number): number | null {
  let lastRowColumn: number | null = null;
  for (let pos = lastPos; pos >= 0 && lines[pos]?.kind === "text"; pos -= 1) {
    const row = parseOptionRow(lines[pos]?.text ?? "");
    if (row === null) break;
    if (row.hasCursor) return row.labelColumn;
    lastRowColumn ??= row.labelColumn;
  }
  // Without a cursor glyph, flush-left text is prose rather than a menu.
  return lastRowColumn !== null && lastRowColumn > 0 ? lastRowColumn : null;
}

interface CollectedOptions {
  readonly options: readonly MenuOption[];
  readonly cursorOptionIndex: number | null;
  readonly firstPos: number;
}

function collectOptions(lines: readonly ScreenLine[], lastPos: number, column: number): CollectedOptions | null {
  const collected: (MenuOption & { readonly hasCursor: boolean })[] = [];
  let continuation: string[] = [];
  let firstPos = lastPos + 1;
  for (let pos = lastPos; pos >= 0; pos -= 1) {
    const line = lines[pos];
    const row = line?.kind === "text" ? parseOptionRow(line.text) : null;
    if (line === undefined || row === null || row.labelColumn < column) break;
    if (row.labelColumn > column) {
      continuation = [line.text.trim(), ...continuation];
      continue;
    }
    collected.unshift({ lineIndex: line.index, label: [row.label, ...continuation].join(" "), hasCursor: row.hasCursor });
    continuation = [];
    firstPos = pos;
  }
  const cursors = collected.flatMap((option, idx) => (option.hasCursor ? [idx] : []));
  if (collected.length < MIN_OPTIONS || cursors.length > 1) return null;
  return {
    options: collected.map(({ lineIndex, label }) => ({ lineIndex, label })),
    cursorOptionIndex: cursors[0] ?? null,
    firstPos,
  };
}

function collectHeader(
  lines: readonly ScreenLine[], firstOptionPos: number,
): Pick<BottomMenu, "header" | "question" | "paragraphs" | "ruleWidth"> {
  const paragraphs: string[][] = [];
  let afterBlank = true;
  let ruleWidth: number | null = null;
  const stopPos = Math.max(0, firstOptionPos - MAX_HEADER_LINES);
  for (let pos = firstOptionPos - 1; pos >= stopPos; pos -= 1) {
    const line = lines[pos];
    if (line === undefined || line.kind === "edge") {
      ruleWidth = line !== undefined && FULL_RULE_PATTERN.test(line.text) ? line.text.length : null;
      break;
    }
    if (line.kind !== "blank") {
      if (afterBlank) paragraphs.unshift([]);
      paragraphs[0]?.unshift(line.text);
    }
    afterBlank = line.kind === "blank";
  }
  const trimmed = paragraphs.map((paragraph) => paragraph.map((text) => text.trim()));
  return { header: trimmed.flat(), question: trimmed.at(-1) ?? [], paragraphs, ruleWidth };
}

function parseMenuEndingAt(lines: readonly ScreenLine[], lastPos: number, exactLayout: boolean): BottomMenu | null {
  if (lastPos < 0) return null;
  const column = resolveLabelColumn(lines, lastPos);
  if (column === null) return null;
  const collected = collectOptions(lines, lastPos, column);
  if (collected === null) return null;
  return {
    options: collected.options,
    cursorOptionIndex: collected.cursorOptionIndex,
    ...collectHeader(lines, collected.firstPos),
    hints: lines.slice(lastPos + 1).filter((line) => line.kind === "hint").map((line) => line.text.trim()),
    exactLayout,
  };
}

/** Possible readings of the bottom of the screen, the exact one first. */
export function findBottomMenus(screenLines: readonly string[]): readonly BottomMenu[] {
  const lines = screenLines.map(toScreenLine);
  const looseLines = markWrappedHints(lines);
  const looseLastPos = findLastTextPosition(looseLines, looseLines.length);
  return [
    parseMenuEndingAt(lines, findLastTextPosition(lines, lines.length), true),
    parseMenuEndingAt(looseLines, looseLastPos, false),
    parseMenuEndingAt(looseLines, skipStatusLine(looseLines, looseLastPos), false),
  ].filter((menu) => menu !== null);
}
