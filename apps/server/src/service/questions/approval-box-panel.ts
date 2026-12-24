import { stripVTControlCharacters } from "node:util";

export interface ScreenViewport {
  readonly lines: readonly string[];
  readonly panelColumns: number | null;
}

interface PipeColumnSplit {
  readonly left: string;
  readonly right: string;
}

const NONSPACING_MARK_RE = /^\p{Mn}$/u;
const DEFAULT_EMOJI_RE = /^\p{Emoji_Presentation}$/u;
const AMBIGUOUS_TERMINAL_WIDTH_RE =
  /[\u0000-\u001f\u007f-\u009f\u1160-\u11ff\u{1f1e6}-\u{1f1ff}\p{Cf}\p{Emoji_Modifier}\p{Variation_Selector}\p{Me}\p{Mc}]/u;
const PANEL_FILES_CHANGED_RE = /^\s*\d+ files? changed(?:\s|$)/u;
const MIN_MAIN_PANE_COLUMNS = 20;

const WIDE_CODEPOINT_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x20000, 0x3fffd],
];

function isZeroColumnChar(ch: string, codePoint: number): boolean {
  return (codePoint >= 0x200b && codePoint <= 0x200d) || NONSPACING_MARK_RE.test(ch);
}

function isTwoColumnChar(ch: string, codePoint: number): boolean {
  if (DEFAULT_EMOJI_RE.test(ch)) return true;
  return WIDE_CODEPOINT_RANGES.some(([start, end]) => codePoint >= start && codePoint <= end);
}

function charTerminalColumns(ch: string): number {
  const codePoint = ch.codePointAt(0);
  if (codePoint === undefined || isZeroColumnChar(ch, codePoint)) return 0;
  return isTwoColumnChar(ch, codePoint) ? 2 : 1;
}

export function lineTerminalColumns(line: string): number {
  let total = 0;
  for (const ch of line) {
    total += charTerminalColumns(ch);
  }
  return total;
}

function splitAtPipeColumn(line: string, targetColumn: number): PipeColumnSplit | null {
  let column = 0;
  let offset = 0;
  for (const ch of line) {
    if (column === targetColumn) {
      return ch === "\u2502"
        ? { left: line.slice(0, offset), right: line.slice(offset + ch.length) }
        : null;
    }
    if (column > targetColumn) return null;
    column += charTerminalColumns(ch);
    offset += ch.length;
  }
  return null;
}

function findCloseHeaderPipeColumns(firstLine: string): readonly number[] {
  const columns: number[] = [];
  let column = 0;
  let offset = 0;
  for (const ch of firstLine) {
    if (ch === "\u2502" && column >= MIN_MAIN_PANE_COLUMNS) {
      const right = firstLine.slice(offset + ch.length).trimEnd();
      if (right.endsWith("\u2715")) columns.push(column);
    }
    column += charTerminalColumns(ch);
    offset += ch.length;
  }
  return columns;
}

function tryCutDiffPanelAtColumn(
  lines: readonly string[],
  column: number,
): readonly string[] | null {
  const secondLine = lines[1];
  if (secondLine === undefined) return null;
  const secondSplit = splitAtPipeColumn(secondLine, column);
  if (secondSplit === null || !PANEL_FILES_CHANGED_RE.test(secondSplit.right)) {
    return null;
  }
  const mainLines: string[] = [];
  for (const line of lines) {
    const split = splitAtPipeColumn(line, column);
    if (split === null || AMBIGUOUS_TERMINAL_WIDTH_RE.test(split.left)) {
      return null;
    }
    mainLines.push(split.left.replace(/ +$/u, ""));
  }
  return mainLines;
}

function normalizeRawScreenLines(rawScreen: string): readonly string[] {
  const plain = stripVTControlCharacters(rawScreen)
    .replace(/\r\n/gu, "\n")
    .replace(/\r/gu, "\n")
    .replace(/\n$/u, "");
  return plain.split("\n");
}

export function stripApprovalDiffPanel(rawScreen: string): ScreenViewport {
  const lines = normalizeRawScreenLines(rawScreen);
  const firstLine = lines[0];
  if (lines.length < 2 || firstLine === undefined) {
    return { lines, panelColumns: null };
  }
  for (const column of findCloseHeaderPipeColumns(firstLine)) {
    const mainLines = tryCutDiffPanelAtColumn(lines, column);
    if (mainLines !== null) {
      return { lines: mainLines, panelColumns: column };
    }
  }
  return { lines, panelColumns: null };
}
