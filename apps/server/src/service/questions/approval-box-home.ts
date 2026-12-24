import { hasUnscrubbedHomePath } from "@orca-board/contract";
import { scrubHomePaths } from "../../adapters/path-scrubber.ts";
import type { ParsedApprovalFrame } from "./approval-box-frame.ts";
import { lineTerminalColumns } from "./approval-box-panel.ts";

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

const MIN_WRAP_SLACK_COLS = 8;
const WRAP_SLACK_RATIO = 0.15;
const TEXT_GUTTER_RE = /^(?: \u2502 ?| +)/u;
const DIFF_GUTTER_RE = /^(?: *\d+ [+-]| *\d+ {2,}| +[+-]| +)/u;
const BASH_BAR_ROW_RE = /^ \u2502(?: |$)/u;
const POSIX_HOME_RE =
  /(?:(?:(?<![A-Za-z0-9_./~\\])|\/+)(?:\.{1,2}\/+)+|(?<![A-Za-z0-9_./~\\])\/+)(?:(?:home|Users)\/+[^/\s"'`<>)}\],;:]+|root(?=[/\s"'`<>)}\],;:]|$))\/?/u;
const WIN_HOME_RE =
  /(?:(?:(?<![A-Za-z0-9_./~\\])|\\+)(?:\.{1,2}\\+)+|(?<![A-Za-z0-9_./~\\])(?:[A-Za-z]:[\\/]+|\\+))[Uu]sers[\\/]+[^\\/\s"'`<>)}\],;:]+[\\/]?/u;
const URI_HOME_RE =
  /file:\/\/[^/\s"'`<>)}\],;:]*\/+(?:(?:home|Users)\/+[^/\s"'`<>)}\],;:]+|root(?=[/\s"'`<>)}\],;:]|$)|[A-Za-z]:[\\/]+[Uu]sers[\\/]+[^\\/\s"'`<>)}\],;:]+)[\\/]?/u;

function normalizeOwnHome(homeDir: string | undefined): string | null {
  if (homeDir === undefined) return null;
  const trimmed = homeDir.trim().replace(/[\\/]+$/u, "");
  if (trimmed.length <= 1 || /^(?:\/+|\\+)root$/iu.test(trimmed)) return null;
  return trimmed;
}

function escapePattern(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function ownHomeEntryPattern(ownHome: string): string {
  const escapedFull = escapePattern(ownHome);
  const strippedRoot = ownHome.replace(/^(?:[A-Za-z]:)?[\\/]+/u, "");
  if (strippedRoot.length === 0) {
    return `(?<![A-Za-z0-9_./~\\\\])${escapedFull}`;
  }
  const dotPrefix = `(?:(?<![A-Za-z0-9_./~\\\\])|[\\\\/]+)(?:\\.{1,2}[\\\\/]+)+`;
  return `(?:(?<![A-Za-z0-9_./~\\\\])${escapedFull}|${dotPrefix}${escapePattern(strippedRoot)})`;
}

function replaceOwnHome(text: string, ownHome: string | null): string {
  if (ownHome === null) return text;
  const escaped = escapePattern(ownHome);
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_./~\\\\])${escaped}(?!\\/+\\.{2}(?:[\\\\/\\s"'\\x60<>)}\\]\\x2c;:]|$))(?=[\\\\/\\s"'\\x60<>)}\\]\\x2c;:]|$)`,
    "gu",
  );
  return text.replace(pattern, "~");
}

function holdsOwnHome(text: string, ownHome: string): boolean {
  if (text.includes(ownHome)) return true;
  const entry = ownHomeEntryPattern(ownHome);
  const relPattern = new RegExp(
    `${entry}(?=[\\\\/\\s"'\\x60<>)}\\]\\x2c;:]|$)`,
    "u",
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
  if (ownHome === null) return false;
  if (resolvedPath === ownHome) return true;
  return resolvedPath.startsWith(`${ownHome}/`) || resolvedPath.startsWith(`${ownHome}\\`);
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
    const entry = ownHomeEntryPattern(ownHome);
    const ownSpanRe = new RegExp(
      `${entry}[^\\\\/\\s"'\\x60<>)}\\]\\x2c;:]*[\\\\/]?`,
      "u",
    );
    spans.push(...collectRegexSpans(text, ownSpanRe));
  }
  return spans;
}

function hasCrossSeamHomeMatch(parts: readonly string[], ownHome: string | null): boolean {
  if (parts.length < 2) return false;
  const seams: number[] = [];
  let offset = 0;
  for (let idx = 0; idx < parts.length - 1; idx += 1) {
    offset += (parts[idx] ?? "").length;
    seams.push(offset);
  }
  const spans = findHomeSpans(parts.join(""), ownHome);
  return seams.some((seam) => spans.some((span) => span.start < seam && span.end > seam));
}

function minSoftWrapColumns(columns: number): number {
  return columns - Math.max(MIN_WRAP_SLACK_COLS, Math.floor(columns * WRAP_SLACK_RATIO));
}

function stripTextGutter(row: string): string {
  return row.replace(TEXT_GUTTER_RE, "");
}

function stripDiffGutter(row: string): string {
  return row.replace(DIFF_GUTTER_RE, "");
}

function hasWrappedHomeInLines(
  lines: readonly string[],
  stripGutter: (row: string) => string,
  minWidth: number,
  ownHome: string | null,
): boolean {
  let run: string[] = [];
  for (const [idx, row] of lines.entries()) {
    if (run.length === 0) run.push(stripGutter(row));
    const nextRow = lines[idx + 1];
    const wrapsToNext =
      nextRow !== undefined &&
      nextRow.trim().length > 0 &&
      lineTerminalColumns(row) >= minWidth;
    if (wrapsToNext) {
      run.push(stripGutter(nextRow));
      continue;
    }
    if (hasCrossSeamHomeMatch(run, ownHome)) return true;
    run = [];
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
  const shownText = replaceOwnHome(rawText, ownHome);
  if (shownText !== rawText && rawText.includes("~")) return null;
  if (holdsAnyHomePath(shownText, ownHome)) return null;
  if (ownHome !== null && shownText.replace(/\s+/gu, "").includes(ownHome)) return null;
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
  const scrubbedStatus = replaceOwnHome(statusCommand, ownHome);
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
  const headerWrapped =
    frame.tool === "Bash"
      ? hasWrappedHomeInLines(frame.subtitleLines, stripTextGutter, minWidth, ownHome)
      : hasCrossSeamHomeMatch(frame.subtitleLines.map((row) => row.trim()), ownHome);
  const bodyStripper = frame.tool === "Bash" ? stripTextGutter : stripDiffGutter;
  const bodyWrapped = hasWrappedHomeInLines(frame.bodyLines, bodyStripper, minWidth, ownHome);
  const promptWrapped = hasWrappedHomeInLines(frame.promptLines, stripTextGutter, minWidth, ownHome);

  const header = scrubLinesWithWrapCheck(frame.headerLines, headerWrapped, ownHome);
  const body = scrubLinesWithWrapCheck(frame.bodyLines, bodyWrapped, ownHome);
  const prompt = scrubLinesWithWrapCheck(frame.promptLines, promptWrapped, ownHome);
  if (header === null || body === null || prompt === null) return null;
  if (bashTarget !== null && !bashShownMatchesStatus(body, bashTarget, ownHome)) return null;

  const shown = [header, frame.dashedLine, body, frame.dashedLine, prompt].join("\n");
  return holdsAnyHomePath(shown, ownHome) ? null : shown;
}
