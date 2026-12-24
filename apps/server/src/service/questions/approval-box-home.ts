import { hasUnscrubbedHomePath } from "@orca-board/contract";
import { scrubHomePaths } from "../../adapters/path-scrubber.ts";
import type { ParsedApprovalFrame } from "./approval-box-frame.ts";
import { lineTerminalColumns } from "./approval-box-panel.ts";

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

interface QuoteScanContext {
  readonly text: string;
  readonly ownHome: string;
  readonly isWin: boolean;
  readonly activeQuote: string | null;
}

const MIN_WRAP_SLACK_COLS = 8;
const WRAP_SLACK_RATIO = 0.15;
const GUTTER_PREFIX_RE = /^[\s\d+\u2502-]*/u;
const BASH_BAR_ROW_RE = /^ \u2502(?: |$)/u;
const QUOTE_CHAR_RE = /["'`]/u;
const WIN_HOME_START_RE = /^[A-Za-z]:[\\/]|^\\\\/u;
const UNQUOTED_TAIL_SPLIT_RE = /[\\/|&;<>),:\]]/u;
const OWN_HOME_PREFIX_CHARS = "=(:;,[{";
const QUOTE_OPENER_CHARS = "=(:;,[{<>|&$";
const AFTER_QUOTE_END_CHARS = ";|&<>),:]";

const START_GUARD = "(?<![A-Za-z0-9_./~\\\\])";
const TOKEN_STOP = "\\s\"'`<>),;:|&}\\]";
const PATH_TAIL = `[^${TOKEN_STOP}]*`;
const POSIX_USER = `(?:home|users)\\/+[^/${TOKEN_STOP}]+`;
const WIN_USER = `users[\\\\/]+[^\\\\/${TOKEN_STOP}]+`;
const ROOT_DIR = `root(?=[\\\\/${TOKEN_STOP}]|$)`;
const POSIX_DOTS = `(?:${START_GUARD}|\\/+)(?:\\.{1,2}\\/+)+`;
const WIN_DOTS = `(?:${START_GUARD}|[\\\\/]+)(?:\\.{1,2}[\\\\/]+)+`;

const POSIX_HOME_RE = new RegExp(
  `(?:${POSIX_DOTS}|${START_GUARD}\\/+)(?:${POSIX_USER}|${ROOT_DIR})${PATH_TAIL}`,
  "iu",
);
const WIN_HOME_RE = new RegExp(
  `(?:${WIN_DOTS}|${START_GUARD}(?:[A-Za-z]:[\\\\/]+|\\\\+))${WIN_USER}${PATH_TAIL}`,
  "iu",
);
const URI_HOME_RE = new RegExp(
  `file:\\/\\/[^/${TOKEN_STOP}]*\\/+(?:${POSIX_USER}|${ROOT_DIR}|[A-Za-z]:[\\\\/]+${WIN_USER})${PATH_TAIL}`,
  "iu",
);

function normalizeOwnHome(homeDir: string | undefined): string | null {
  if (homeDir === undefined) return null;
  const trimmed = homeDir.trim().replace(/[\\/]+$/u, "");
  if (trimmed.length <= 1 || /^(?:\/+|\\+)root$/iu.test(trimmed)) return null;
  return trimmed;
}

function escapePattern(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isWhitespaceOrIn(ch: string, allowed: string): boolean {
  return /\s/u.test(ch) || allowed.includes(ch);
}

function isEscapedByBackslash(text: string, idx: number): boolean {
  let count = 0;
  for (let pos = idx - 1; pos >= 0 && text[pos] === "\\"; pos -= 1) {
    count += 1;
  }
  return count % 2 === 1;
}

function hasCleanSegments(tail: string, isWin: boolean, splitRe: RegExp): boolean {
  if (!isWin && tail.includes("\\")) return false;
  if (tail.length === 0) return true;
  const first = tail[0] ?? "";
  if (!(isWin ? first === "/" || first === "\\" : first === "/")) return false;
  return !tail.split(splitRe).some((seg) => seg === "." || seg === "..");
}

function isCleanQuotedTail(
  ctx: QuoteScanContext,
  afterHome: number,
  quote: string,
): boolean {
  const closeAt = ctx.text.indexOf(quote, afterHome);
  if (closeAt < 0) return false;
  const afterClose = ctx.text[closeAt + 1];
  if (afterClose !== undefined && !isWhitespaceOrIn(afterClose, AFTER_QUOTE_END_CHARS)) {
    return false;
  }
  const tail = ctx.text.slice(afterHome, closeAt);
  return hasCleanSegments(tail, ctx.isWin, ctx.isWin ? /[\\/]/u : /\//u);
}

function findWhitespaceIndex(text: string, startAt: number): number {
  for (let idx = startAt; idx < text.length; idx += 1) {
    if (/\s/u.test(text[idx] ?? "")) return idx;
  }
  return text.length;
}

function isCleanUnquotedTail(ctx: QuoteScanContext, afterHome: number): boolean {
  const tail = ctx.text.slice(afterHome, findWhitespaceIndex(ctx.text, afterHome));
  if (QUOTE_CHAR_RE.test(tail)) return false;
  return hasCleanSegments(tail, ctx.isWin, UNQUOTED_TAIL_SPLIT_RE);
}

function hasAllowedOwnHomePrefix(
  text: string,
  idx: number,
  activeQuote: string | null,
): boolean {
  if (idx === 0) return true;
  const prev = text[idx - 1] ?? "";
  if (activeQuote !== null && prev === activeQuote) return true;
  return isWhitespaceOrIn(prev, OWN_HOME_PREFIX_CHARS);
}

function isCleanOwnHomeAt(ctx: QuoteScanContext, idx: number): boolean {
  if (!hasAllowedOwnHomePrefix(ctx.text, idx, ctx.activeQuote)) return false;
  const afterHome = idx + ctx.ownHome.length;
  return ctx.activeQuote !== null
    ? isCleanQuotedTail(ctx, afterHome, ctx.activeQuote)
    : isCleanUnquotedTail(ctx, afterHome);
}

function nextQuoteState(
  text: string,
  idx: number,
  activeQuote: string | null,
  isWin: boolean,
): string | null {
  const ch = text[idx] ?? "";
  if (!QUOTE_CHAR_RE.test(ch)) return activeQuote;
  if (activeQuote !== null) {
    const escaped = !isWin && activeQuote !== "'" && isEscapedByBackslash(text, idx);
    return ch === activeQuote && !escaped ? null : activeQuote;
  }
  if (!isWin && isEscapedByBackslash(text, idx)) return null;
  const prev = idx === 0 ? "" : (text[idx - 1] ?? "");
  return idx === 0 || isWhitespaceOrIn(prev, QUOTE_OPENER_CHARS) ? ch : null;
}

function replaceCleanOwnHome(text: string, ownHome: string | null): string {
  if (ownHome === null || !text.includes(ownHome)) return text;
  const isWin = WIN_HOME_START_RE.test(ownHome);
  let activeQuote: string | null = null;
  let out = "";
  let idx = 0;
  while (idx < text.length) {
    const ctx: QuoteScanContext = { text, ownHome, isWin, activeQuote };
    if (text.startsWith(ownHome, idx) && isCleanOwnHomeAt(ctx, idx)) {
      out += "~";
      idx += ownHome.length;
      continue;
    }
    activeQuote = nextQuoteState(text, idx, activeQuote, isWin);
    out += text[idx] ?? "";
    idx += 1;
  }
  return out;
}

function ownHomeEntryPattern(ownHome: string): string {
  const escapedFull = escapePattern(ownHome);
  const strippedRoot = ownHome.replace(/^(?:[A-Za-z]:)?[\\/]+/u, "");
  if (strippedRoot.length === 0) return `${START_GUARD}${escapedFull}`;
  const relBody = strippedRoot
    .split(/[\\/]+/u)
    .map((seg) => escapePattern(seg))
    .join("[\\\\/]+");
  return `(?:${START_GUARD}${escapedFull}|${WIN_DOTS}${relBody})`;
}

function holdsOwnHome(text: string, ownHome: string): boolean {
  if (text.toLowerCase().includes(ownHome.toLowerCase())) return true;
  const relPattern = new RegExp(
    `${ownHomeEntryPattern(ownHome)}(?=[\\\\/${TOKEN_STOP}]|$)`,
    "iu",
  );
  return relPattern.test(text);
}

function holdsAnyHomePath(text: string, ownHome: string | null): boolean {
  if (ownHome !== null && holdsOwnHome(text, ownHome)) return true;
  if (POSIX_HOME_RE.test(text) || WIN_HOME_RE.test(text) || URI_HOME_RE.test(text)) {
    return true;
  }
  if (hasUnscrubbedHomePath(text)) return true;
  return scrubHomePaths(text, ownHome ?? undefined) !== text;
}

function isInsideOwnHome(resolvedPath: string, ownHome: string | null): boolean {
  return (
    ownHome !== null &&
    (resolvedPath === ownHome ||
      resolvedPath.startsWith(`${ownHome}/`) ||
      resolvedPath.startsWith(`${ownHome}\\`))
  );
}

export function isDisallowedResolvedTarget(
  resolvedPath: string,
  homeDir: string | undefined,
): boolean {
  const ownHome = normalizeOwnHome(homeDir);
  if (isInsideOwnHome(resolvedPath, ownHome)) return false;
  return holdsAnyHomePath(resolvedPath, ownHome);
}

function collectRegexSpans(text: string, baseRe: RegExp): readonly TextSpan[] {
  const globalRe = new RegExp(baseRe.source, `${baseRe.flags}g`);
  const spans: TextSpan[] = [];
  for (const match of text.matchAll(globalRe)) {
    const start = match.index;
    spans.push({ start, end: start + match[0].length });
  }
  return spans;
}

function findHomeSpans(text: string, ownHome: string | null): readonly TextSpan[] {
  const spans = [
    ...collectRegexSpans(text, POSIX_HOME_RE),
    ...collectRegexSpans(text, WIN_HOME_RE),
    ...collectRegexSpans(text, URI_HOME_RE),
  ];
  if (ownHome !== null) {
    const ownSpanRe = new RegExp(`${ownHomeEntryPattern(ownHome)}${PATH_TAIL}`, "iu");
    spans.push(...collectRegexSpans(text, ownSpanRe));
  }
  return spans;
}

function hasSpanAcrossSeam(joined: string, seam: number, ownHome: string | null): boolean {
  if (seam <= 0 || seam >= joined.length) return false;
  return findHomeSpans(joined, ownHome).some(
    (span) => span.start < seam && span.end > seam,
  );
}

function pairHasCrossSeamHome(
  prevRow: string,
  nextRow: string,
  ownHome: string | null,
): boolean {
  const left = prevRow.trimEnd();
  const seam = left.length;
  if (seam === 0) return false;
  const maxCut = GUTTER_PREFIX_RE.exec(nextRow)?.[0].length ?? 0;
  for (let cut = 0; cut <= maxCut; cut += 1) {
    if (hasSpanAcrossSeam(`${left}${nextRow.slice(cut)}`, seam, ownHome)) {
      return true;
    }
  }
  return false;
}

function minSoftWrapColumns(columns: number): number {
  return columns - Math.max(MIN_WRAP_SLACK_COLS, Math.floor(columns * WRAP_SLACK_RATIO));
}

function hasWrappedHomeInLines(
  lines: readonly string[],
  minWidth: number,
  ownHome: string | null,
): boolean {
  for (let idx = 0; idx < lines.length - 1; idx += 1) {
    const row = lines[idx] ?? "";
    const nextRow = lines[idx + 1] ?? "";
    if (nextRow.trim().length === 0) continue;
    if (lineTerminalColumns(row.trimEnd()) < minWidth) continue;
    if (pairHasCrossSeamHome(row, nextRow, ownHome)) return true;
  }
  return false;
}

function scrubLinesWithWrapCheck(
  segLines: readonly string[],
  hasBrokenWrap: boolean,
  ownHome: string | null,
): string | null {
  if (hasBrokenWrap) return null;
  const rawText = segLines.join("\n");
  const shownText = replaceCleanOwnHome(rawText, ownHome);
  if (shownText !== rawText && rawText.includes("~")) return null;
  if (holdsAnyHomePath(shownText, ownHome)) return null;
  const compactLower = shownText.replace(/\s+/gu, "").toLowerCase();
  if (ownHome !== null && compactLower.includes(ownHome.toLowerCase())) return null;
  return shownText;
}

function stripBashShownGutter(lines: readonly string[]): readonly string[] {
  if (lines.length > 0 && lines.every((row) => BASH_BAR_ROW_RE.test(row))) {
    return lines.map((row) => row.replace(/^ \u2502 ?/u, ""));
  }
  return lines.map((row) => (row.startsWith(" ") ? row.slice(1) : row));
}

function bashShownMatchesStatus(
  shownBody: string,
  statusCommand: string,
  ownHome: string | null,
): boolean {
  const scrubbedStatus = replaceCleanOwnHome(statusCommand, ownHome);
  if (holdsAnyHomePath(scrubbedStatus, ownHome)) return false;
  const compactShown = stripBashShownGutter(shownBody.split("\n")).join("").replace(/\s+/gu, "");
  return compactShown === scrubbedStatus.replace(/\s+/gu, "");
}

export function renderShownApprovalBox(
  frame: ParsedApprovalFrame,
  bashTarget: string | null,
  homeDir: string | undefined,
): string | null {
  const ownHome = normalizeOwnHome(homeDir);
  const minWidth = minSoftWrapColumns(frame.columns);
  const subtitleMinWidth = frame.tool === "Bash" ? minWidth : 0;
  const headerWrapped = hasWrappedHomeInLines(frame.subtitleLines, subtitleMinWidth, ownHome);
  const bodyWrapped = hasWrappedHomeInLines(frame.bodyLines, minWidth, ownHome);
  const promptWrapped = hasWrappedHomeInLines(frame.promptLines, minWidth, ownHome);

  const header = scrubLinesWithWrapCheck(frame.headerLines, headerWrapped, ownHome);
  const body = scrubLinesWithWrapCheck(frame.bodyLines, bodyWrapped, ownHome);
  const prompt = scrubLinesWithWrapCheck(frame.promptLines, promptWrapped, ownHome);
  if (header === null || body === null || prompt === null) return null;
  if (bashTarget !== null && !bashShownMatchesStatus(body, bashTarget, ownHome)) return null;

  const shown = [header, frame.dashedLine, body, frame.dashedLine, prompt].join("\n");
  return holdsAnyHomePath(shown, ownHome) ? null : shown;
}
