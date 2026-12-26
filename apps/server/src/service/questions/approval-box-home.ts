import { buildDashedOwnHomePattern, hasUnscrubbedHomePath } from "@orca-board/contract";
import { scrubHomePaths } from "../../adapters/path-scrubber.ts";
import type { ParsedApprovalFrame } from "./approval-box-frame.ts";
import { lineTerminalColumns } from "./approval-box-panel.ts";

export const HOME_MARKER = "〈HOME〉";

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

const MASKED_HOME_TOKEN = "/~";
const MIN_WRAP_SLACK_COLS = 8;
const WRAP_SLACK_RATIO = 0.15;
const GUTTER_PREFIX_RE = /^[\s\d+\u2502-]*/u;
const BASH_BAR_ROW_RE = /^ \u2502(?: |$)/u;
const WIN_HOME_START_RE = /^[A-Za-z]:[\\/]|^\\\\/u;
const POSIX_OWN_HOME_FOLLOW = "[/\\s\"'`;|&<>()]";
const WIN_OWN_HOME_FOLLOW = "[/\\\\\\s\"'`;|&<>()]";

const START_GUARD = "(?<![A-Za-z0-9_./~\\\\])";
const TOKEN_STOP = "\\s\"'`<>),;:|&}\\]";
const PATH_TAIL = `[^${TOKEN_STOP}]*`;
const POSIX_USER = `(?:home|users)\\/+[^/${TOKEN_STOP}]+`;
const WIN_USER = `users[\\\\/]+[^\\\\/${TOKEN_STOP}]+`;
const ROOT_DIR = `root(?=[\\\\/${TOKEN_STOP}]|$)`;
const DOT_START_GUARD = "(?<!\\.)(?<!\\.[\\\\/]+)";
const POSIX_DOTS = `${DOT_START_GUARD}(?:\\.{1,2}\\/+)+`;
const WIN_DOTS = `${DOT_START_GUARD}(?:\\.{1,2}[\\\\/]+)+`;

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

function replaceOwnHome(text: string, ownHome: string | null): string {
  if (ownHome === null || !text.includes(ownHome)) return text;
  const follow = WIN_HOME_START_RE.test(ownHome)
    ? WIN_OWN_HOME_FOLLOW
    : POSIX_OWN_HOME_FOLLOW;
  const pattern = new RegExp(`${escapePattern(ownHome)}(?=${follow}|$)`, "gu");
  return text.replace(pattern, () => HOME_MARKER);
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
  const dashedPattern = buildDashedOwnHomePattern(ownHome);
  if (dashedPattern !== null && dashedPattern.test(text)) return true;
  const relPattern = new RegExp(
    `${ownHomeEntryPattern(ownHome)}(?=[\\\\/${TOKEN_STOP}]|$)`,
    "iu",
  );
  return relPattern.test(text);
}

function maskHomeMarker(text: string): string {
  return text.replaceAll(HOME_MARKER, MASKED_HOME_TOKEN);
}

function holdsAnyHomePath(text: string, ownHome: string | null): boolean {
  const plain = maskHomeMarker(text);
  if (ownHome !== null && holdsOwnHome(plain, ownHome)) return true;
  if (POSIX_HOME_RE.test(plain) || WIN_HOME_RE.test(plain) || URI_HOME_RE.test(plain)) {
    return true;
  }
  if (hasUnscrubbedHomePath(plain)) return true;
  return scrubHomePaths(plain, ownHome ?? undefined) !== plain;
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
    const dashedPattern = buildDashedOwnHomePattern(ownHome);
    if (dashedPattern !== null) {
      for (const match of text.matchAll(dashedPattern)) {
        spans.push({ start: match.index, end: match.index + match[0].length });
      }
    }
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

function holdsDisallowedText(text: string, ownHome: string | null): boolean {
  if (holdsAnyHomePath(text, ownHome)) return true;
  if (ownHome === null) return false;
  const compact = maskHomeMarker(text).replace(/\s+/gu, "").toLowerCase();
  return compact.includes(ownHome.toLowerCase());
}

function stripBashShownGutter(lines: readonly string[]): readonly string[] {
  if (lines.length > 0 && lines.every((row) => BASH_BAR_ROW_RE.test(row))) {
    return lines.map((row) => row.replace(/^ \u2502 ?/u, ""));
  }
  return lines.map((row) => (row.startsWith(" ") ? row.slice(1) : row));
}

function scrubBashCommandBody(
  bodyLines: readonly string[],
  statusCommand: string,
  ownHome: string | null,
): string | null {
  const shownBody = replaceOwnHome(bodyLines.join("\n"), ownHome);
  const scrubbedStatus = replaceOwnHome(statusCommand, ownHome);
  if (holdsAnyHomePath(scrubbedStatus, ownHome)) return null;
  const compactShown = stripBashShownGutter(shownBody.split("\n")).join("").replace(/\s+/gu, "");
  return compactShown === scrubbedStatus.replace(/\s+/gu, "") ? shownBody : null;
}

export function renderShownApprovalBox(
  frame: ParsedApprovalFrame,
  bashTarget: string | null,
  homeDir: string | undefined,
): string | null {
  const ownHome = normalizeOwnHome(homeDir);
  const minWidth = minSoftWrapColumns(frame.columns);
  const subtitleMinWidth = frame.tool === "Bash" ? minWidth : 0;
  const hasWrap =
    hasWrappedHomeInLines(frame.subtitleLines, subtitleMinWidth, ownHome) ||
    hasWrappedHomeInLines(frame.bodyLines, minWidth, ownHome) ||
    hasWrappedHomeInLines(frame.promptLines, minWidth, ownHome);
  if (hasWrap) return null;
  let shown = frame.original;
  if (bashTarget !== null) {
    const body = scrubBashCommandBody(frame.bodyLines, bashTarget, ownHome);
    if (body === null) return null;
    const header = frame.headerLines.join("\n");
    const prompt = frame.promptLines.join("\n");
    shown = [header, frame.dashedLine, body, frame.dashedLine, prompt].join("\n");
  }
  return holdsDisallowedText(shown, ownHome) ? null : shown;
}
