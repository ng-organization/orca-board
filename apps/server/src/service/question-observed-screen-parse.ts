import { stripVTControlCharacters } from "node:util";
import {
  DASHED_LINE_RE,
  matchesApprovalPromptHeader,
  stripBoxSideBorders,
} from "./question-observed-command-match.ts";

export { matchesApprovalPromptHeader };

const ESC_CSI_PREFIX = `${String.fromCharCode(0x1b)}[`;
const REVERSE_VIDEO_SGR_RE = /^(?:\d+;)*7(?:;\d+)*m/u;
const BIDI_CONTROL_RE = /[\u202a-\u202e\u2066-\u2069]/gu;
const NUMBERED_OPTION_RE = /^(\s*)([❯>›→])?(\s*)(\d+)[.)]\s+(.+)$/u;
const CHECKBOX_PREFIX_RE = /^(?:\[([ xX✓✔])\]|([☐☑☒✓✔]))\s+(.+)$/u;
const UNNUMBERED_SUBMIT_ROW_RE =
  /^(?:\s*([❯>›→])\s+|\s{2,})(submit|confirm|done|next|\u63d0\u4ea4|\u786e\u8ba4|\u4e0b\u4e00\u6b65)\s*$/iu;
const REVERSE_SUBMIT_ROW_RE =
  /^\s*(?:([❯>›→])\s+)?(submit|confirm|done|next|\u63d0\u4ea4|\u786e\u8ba4|\u4e0b\u4e00\u6b65)\s*$/iu;
const RULE_LINE_RE = /^\s*[─━═╭╮╰╯┌┐└┘+=-]{4,}\s*$/u;
const TRANSCRIPT_MARKER_RE = /^(?:\s*[●⏺]\s+|\s*⎿|\s*[✻✶✽✢✳]\s+)/u;
const BARE_PROMPT_LINE_RE = /^\s*[>❯]\s*$/u;
const PROMPT_FOOTER_RE =
  /to select|to navigate|to cancel|to confirm|additional instructions|shortcuts|↑\/↓|\besc\b|\benter\b|\btab\b|\bspace\b/iu;
const WORKING_STATUS_LINE_RE = /esc to interrupt|ctrl\+c to interrupt/iu;

export interface ParsedScreenOption {
  readonly index: number;
  readonly lineIndex: number;
  readonly optionNumber: number | null;
  readonly cleanLabel: string;
  readonly hasCursor: boolean;
  readonly checked: boolean | null;
}

export interface ParsedActivePrompt {
  /** The whole screen without control codes; `lineIndex` of an option points into it. */
  readonly lines: readonly string[];
  readonly aboveLines: readonly string[];
  readonly options: readonly ParsedScreenOption[];
}

interface CleanLine {
  readonly plain: string;
  readonly hasReverseVideo: boolean;
}

interface NumberedScreenOption extends Omit<ParsedScreenOption, "index" | "optionNumber"> {
  readonly optionNumber: number;
}

interface TrailingScanState {
  descBudget: number;
  ruleCount: number;
  sawFooter: boolean;
  sawUnnumberedSubmit: boolean;
  expectedNextNumber: number;
  readonly extraOptions: Array<Omit<ParsedScreenOption, "index">>;
}

function hasReverseVideoSequence(rawLine: string): boolean {
  if (!rawLine.includes(ESC_CSI_PREFIX)) return false;
  const segments = rawLine.split(ESC_CSI_PREFIX);
  return segments.slice(1).some((seg) => REVERSE_VIDEO_SGR_RE.test(seg));
}

function cleanScreenLines(rawScreen: string): readonly CleanLine[] {
  return rawScreen.split(/\r?\n/u).map((raw) => ({
    plain: stripVTControlCharacters(raw).replace(BIDI_CONTROL_RE, ""),
    hasReverseVideo: hasReverseVideoSequence(raw),
  }));
}

function stripCheckboxPrefix(rawLabel: string): {
  readonly checked: boolean | null;
  readonly cleanLabel: string;
} {
  const trimmed = rawLabel.trim();
  const match = CHECKBOX_PREFIX_RE.exec(trimmed);
  if (match === null) return { checked: null, cleanLabel: trimmed };
  const bracketMark = match[1];
  const glyphMark = match[2];
  const rest = (match[3] ?? "").trim();
  const checked =
    bracketMark !== undefined
      ? bracketMark.trim().length > 0
      : glyphMark !== undefined && glyphMark !== "☐";
  return { checked, cleanLabel: rest };
}

function parseOptionCandidate(
  line: CleanLine,
  lineIndex: number,
): NumberedScreenOption | null {
  const match = NUMBERED_OPTION_RE.exec(line.plain);
  if (match === null) return null;
  const cursorGlyph = match[2];
  const optionNumber = Number.parseInt(match[4] ?? "0", 10);
  const rawLabel = match[5] ?? "";
  if (!Number.isSafeInteger(optionNumber) || optionNumber < 1) return null;
  const { checked, cleanLabel } = stripCheckboxPrefix(rawLabel);
  if (cleanLabel.length === 0) return null;
  return {
    lineIndex,
    optionNumber,
    cleanLabel,
    hasCursor: cursorGlyph !== undefined || line.hasReverseVideo,
    checked,
  };
}

function parseUnnumberedSubmitCandidate(
  line: CleanLine,
  lineIndex: number,
): Omit<ParsedScreenOption, "index"> | null {
  const pattern = line.hasReverseVideo ? REVERSE_SUBMIT_ROW_RE : UNNUMBERED_SUBMIT_ROW_RE;
  const match = pattern.exec(line.plain);
  if (match === null) return null;
  const cursorGlyph = match[1];
  const cleanLabel = (match[2] ?? "").trim();
  if (cleanLabel.length === 0) return null;
  return {
    lineIndex,
    optionNumber: null,
    cleanLabel,
    hasCursor: cursorGlyph !== undefined || line.hasReverseVideo,
    checked: null,
  };
}

function isDisallowedPromptLine(plain: string, trimmed: string): boolean {
  return (
    TRANSCRIPT_MARKER_RE.test(plain) ||
    WORKING_STATUS_LINE_RE.test(trimmed) ||
    BARE_PROMPT_LINE_RE.test(plain)
  );
}

function isGapAllowedBetweenOptions(
  lines: readonly CleanLine[],
  fromLine: number,
  toLine: number,
): boolean {
  if (toLine - fromLine > 5) return false;
  for (let idx = fromLine + 1; idx < toLine; idx += 1) {
    const plain = lines[idx]?.plain ?? "";
    if (RULE_LINE_RE.test(plain) || isDisallowedPromptLine(plain, plain.trim())) {
      return false;
    }
  }
  return true;
}

function tryConsumeTrailingFocusRow(
  line: CleanLine,
  lineIndex: number,
  state: TrailingScanState,
): boolean {
  if (state.sawFooter) return false;
  if (state.ruleCount === 0 && !state.sawUnnumberedSubmit) {
    const submitOpt = parseUnnumberedSubmitCandidate(line, lineIndex);
    if (submitOpt !== null) {
      state.extraOptions.push(submitOpt);
      state.sawUnnumberedSubmit = true;
      state.descBudget = 0;
      return true;
    }
  }
  if (state.ruleCount === 1) {
    const auxOpt = parseOptionCandidate(line, lineIndex);
    if (auxOpt !== null && auxOpt.optionNumber === state.expectedNextNumber) {
      state.extraOptions.push(auxOpt);
      state.expectedNextNumber += 1;
      state.descBudget = 2;
      return true;
    }
  }
  return false;
}

function stepTrailingLine(
  line: CleanLine,
  lineIndex: number,
  state: TrailingScanState,
): boolean {
  const { plain } = line;
  const trimmed = plain.trim();
  if (trimmed.length === 0) {
    state.descBudget = 0;
    return true;
  }
  if (RULE_LINE_RE.test(plain)) {
    state.ruleCount += 1;
    state.descBudget = 0;
    return true;
  }
  if (isDisallowedPromptLine(plain, trimmed)) return false;
  if (tryConsumeTrailingFocusRow(line, lineIndex, state)) return true;
  if (PROMPT_FOOTER_RE.test(trimmed)) {
    state.sawFooter = true;
    state.descBudget = 0;
    return true;
  }
  if (state.descBudget > 0 && /^\s{2,}\S/u.test(plain)) {
    state.descBudget -= 1;
    return true;
  }
  return false;
}

function collectTrailingPromptOptions(
  lines: readonly CleanLine[],
  lastOptionLine: number,
  lastOptionNumber: number,
): readonly Omit<ParsedScreenOption, "index">[] | null {
  const state: TrailingScanState = {
    descBudget: 6,
    ruleCount: 0,
    sawFooter: false,
    sawUnnumberedSubmit: false,
    expectedNextNumber: lastOptionNumber + 1,
    extraOptions: [],
  };
  for (let idx = lastOptionLine + 1; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line !== undefined && !stepTrailingLine(line, idx, state)) {
      return null;
    }
  }
  return state.extraOptions;
}

function collectPromptAboveLines(
  lines: readonly CleanLine[],
  firstOptionLine: number,
): readonly string[] {
  const collected: string[] = [];
  // A box with dashed lines holds its command however long it is; its top rule ends the walk.
  const isFramed = lines.slice(0, firstOptionLine).some((line) => DASHED_LINE_RE.test(line.plain));
  const floor = isFramed ? 0 : Math.max(0, firstOptionLine - 40);
  for (let idx = firstOptionLine - 1; idx >= floor; idx -= 1) {
    const plain = lines[idx]?.plain ?? "";
    if (RULE_LINE_RE.test(plain) || TRANSCRIPT_MARKER_RE.test(plain)) break;
    collected.push(plain);
  }
  return collected.reverse();
}

export function parseActivePromptFromScreen(
  rawScreen: string,
): ParsedActivePrompt | null {
  const lines = cleanScreenLines(rawScreen);
  const groups: NumberedScreenOption[][] = [];
  for (const [lineIndex, line] of lines.entries()) {
    const opt = parseOptionCandidate(line, lineIndex);
    if (opt === null) continue;
    const current = groups.at(-1);
    const prev = current?.at(-1);
    if (
      current !== undefined &&
      prev !== undefined &&
      opt.optionNumber === prev.optionNumber + 1 &&
      isGapAllowedBetweenOptions(lines, prev.lineIndex, opt.lineIndex)
    ) {
      current.push(opt);
    } else if (opt.optionNumber === 1) {
      groups.push([opt]);
    }
  }
  const lastGroup = groups.at(-1);
  const firstOpt = lastGroup?.[0];
  const lastOpt = lastGroup?.at(-1);
  if (lastGroup === undefined || firstOpt === undefined || lastOpt === undefined) {
    return null;
  }
  const trailing = collectTrailingPromptOptions(lines, lastOpt.lineIndex, lastOpt.optionNumber);
  if (trailing === null) return null;
  return {
    lines: lines.map((line) => line.plain),
    aboveLines: collectPromptAboveLines(lines, firstOpt.lineIndex),
    options: [...lastGroup, ...trailing].map((item, index) => ({ ...item, index })),
  };
}

export function matchesQuestionText(
  aboveLines: readonly string[],
  expectedQuestion: string,
): boolean {
  const expectedCollapsed = expectedQuestion.replace(/\s+/gu, " ").trim();
  const expectedCompact = expectedQuestion.replace(/\s+/gu, "");
  if (expectedCollapsed.length === 0) return false;
  const actualLines = aboveLines.map(stripBoxSideBorders).filter((l) => l.length > 0);
  for (let start = 0; start < actualLines.length; start += 1) {
    let joinedSpaced = "";
    let joinedCompact = "";
    const limit = Math.min(actualLines.length, start + 8);
    for (let end = start; end < limit; end += 1) {
      const seg = actualLines[end] ?? "";
      joinedSpaced = end === start ? seg : `${joinedSpaced} ${seg}`;
      joinedCompact += seg.replace(/\s+/gu, "");
      if (joinedSpaced.replace(/\s+/gu, " ").trim() === expectedCollapsed) return true;
      if (expectedCompact.length >= 4 && joinedCompact === expectedCompact) return true;
    }
  }
  return false;
}
