import { stripVTControlCharacters } from "node:util";
import {
  parseJson,
  type ApprovalQuestionDetail,
} from "@orca-board/contract";
import { z } from "zod";

const ESC_CSI_PREFIX = `${String.fromCharCode(0x1b)}[`;
const REVERSE_VIDEO_SGR_RE = /^(?:\d+;)*7(?:;\d+)*m/u;
const BIDI_CONTROL_RE = /[\u202a-\u202e\u2066-\u2069]/gu;
const NUMBERED_OPTION_RE = /^(\s*)([❯>›→])?(\s*)(\d+)[.)]\s+(.+)$/u;
const CHECKBOX_PREFIX_RE = /^(?:\[([ xX✓✔])\]|([☐☑✓✔]))\s+(.+)$/u;
const RULE_LINE_RE = /^\s*[─━═╭╮╰╯┌┐└┘+=-]{4,}\s*$/u;
const TRANSCRIPT_MARKER_RE = /^(?:\s*●\s+|\s*⎿|\s*[✻✶✽✢]\s+)/u;
const PROMPT_FOOTER_RE =
  /to select|to navigate|to cancel|to confirm|additional instructions|shortcuts|↑\/↓|\besc\b|\benter\b|\btab\b|\bspace\b/iu;

const RawPreviewTargetsSchema = z.object({
  file_path: z.string().min(1).optional(),
  Path: z.string().min(1).optional(),
  pattern: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
});

export interface ParsedScreenOption {
  readonly index: number;
  readonly lineIndex: number;
  readonly optionNumber: number;
  readonly cleanLabel: string;
  readonly hasCursor: boolean;
  readonly checked: boolean | null;
}

export interface ParsedActivePrompt {
  readonly aboveLines: readonly string[];
  readonly options: readonly ParsedScreenOption[];
}

interface CleanLine {
  readonly plain: string;
  readonly hasReverseVideo: boolean;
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
): Omit<ParsedScreenOption, "index"> | null {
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

function isGapAllowedBetweenOptions(
  lines: readonly CleanLine[],
  fromLine: number,
  toLine: number,
): boolean {
  if (toLine - fromLine > 5) return false;
  for (let idx = fromLine + 1; idx < toLine; idx += 1) {
    const plain = lines[idx]?.plain ?? "";
    if (
      RULE_LINE_RE.test(plain) ||
      TRANSCRIPT_MARKER_RE.test(plain) ||
      /^\s*[>❯]\s*$/u.test(plain)
    ) {
      return false;
    }
  }
  return true;
}

function isTrailingRegionPromptChrome(
  lines: readonly CleanLine[],
  lastOptionLine: number,
): boolean {
  let descBudget = 3;
  for (let idx = lastOptionLine + 1; idx < lines.length; idx += 1) {
    const plain = lines[idx]?.plain ?? "";
    const trimmed = plain.trim();
    if (
      trimmed.length === 0 ||
      RULE_LINE_RE.test(plain) ||
      PROMPT_FOOTER_RE.test(trimmed)
    ) {
      descBudget = 0;
      continue;
    }
    if (descBudget > 0 && /^\s{2,}\S/u.test(plain) && !TRANSCRIPT_MARKER_RE.test(plain)) {
      descBudget -= 1;
      continue;
    }
    return false;
  }
  return true;
}

function collectPromptAboveLines(
  lines: readonly CleanLine[],
  firstOptionLine: number,
): readonly string[] {
  const collected: string[] = [];
  const floor = Math.max(0, firstOptionLine - 40);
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
  const groups: Array<Array<Omit<ParsedScreenOption, "index">>> = [];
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
  if (!isTrailingRegionPromptChrome(lines, lastOpt.lineIndex)) return null;
  return {
    aboveLines: collectPromptAboveLines(lines, firstOpt.lineIndex),
    options: lastGroup.map((item, index) => ({ ...item, index })),
  };
}

export function matchesQuestionText(
  aboveLines: readonly string[],
  expectedQuestion: string,
): boolean {
  const aboveCollapsed = aboveLines.join(" ").replace(/\s+/gu, " ").trim();
  const expectedCollapsed = expectedQuestion.replace(/\s+/gu, " ").trim();
  if (expectedCollapsed.length === 0) return false;
  if (aboveCollapsed.includes(expectedCollapsed)) return true;
  const aboveCompact = aboveLines.join("").replace(/\s+/gu, "");
  const expectedCompact = expectedQuestion.replace(/\s+/gu, "");
  return expectedCompact.length >= 4 && aboveCompact.includes(expectedCompact);
}

function stripBoxSideBorders(line: string): string {
  return line.replace(/^\s*[│|]\s*/u, "").replace(/\s*[│|]\s*$/u, "").trim();
}

function matchesWrappedSingleCommandLine(
  actualLines: readonly string[],
  target: string,
): boolean {
  for (let start = 0; start < actualLines.length; start += 1) {
    let joinedDirect = "";
    let joinedSpaced = "";
    const limit = Math.min(actualLines.length, start + 6);
    for (let end = start; end < limit; end += 1) {
      const seg = actualLines[end] ?? "";
      joinedDirect += seg;
      joinedSpaced = end === start ? seg : `${joinedSpaced} ${seg}`;
      if (end > start && (joinedDirect === target || joinedSpaced === target)) {
        return true;
      }
    }
  }
  return false;
}

function matchesExactCommandLines(
  aboveLines: readonly string[],
  command: string,
): boolean {
  const expectedLines = command
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (expectedLines.length === 0) return false;
  const actualLines = aboveLines.map(stripBoxSideBorders).filter((l) => l.length > 0);
  for (let start = 0; start + expectedLines.length <= actualLines.length; start += 1) {
    if (expectedLines.every((exp, offset) => actualLines[start + offset] === exp)) {
      return true;
    }
  }
  return expectedLines.length === 1
    ? matchesWrappedSingleCommandLine(actualLines, expectedLines[0] ?? "")
    : false;
}

function extractNonCommandApprovalTarget(detail: ApprovalQuestionDetail): string | null {
  if (detail.summary !== null && detail.summary.trim().length > 0) {
    return detail.summary.trim();
  }
  if (detail.inputPreview !== null && detail.inputPreview.trim().length > 0) {
    try {
      const parsed = parseJson(detail.inputPreview, RawPreviewTargetsSchema);
      return parsed.file_path ?? parsed.Path ?? parsed.pattern ?? parsed.url ?? null;
    } catch (err: unknown) {
      if (err instanceof Error) return detail.inputPreview.trim().slice(0, 120);
      throw err;
    }
  }
  return null;
}

export function matchesApprovalPromptHeader(
  aboveLines: readonly string[],
  detail: ApprovalQuestionDetail,
): boolean {
  if (detail.command !== null && detail.command.trim().length > 0) {
    return matchesExactCommandLines(aboveLines, detail.command);
  }
  const target = extractNonCommandApprovalTarget(detail);
  if (target === null) return false;
  const joined = aboveLines.join(" ").toLowerCase();
  return joined.includes(detail.toolName.toLowerCase()) && matchesQuestionText(aboveLines, target);
}
