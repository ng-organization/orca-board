import { lineTerminalColumns, type ScreenViewport } from "./approval-box-panel.ts";

type BoxKind = "bash" | "edit" | "create" | "overwrite";

interface TitleReading {
  readonly kind: BoxKind;
  readonly tool: "Bash" | "Update" | "Write";
  readonly fromSubagent: boolean;
}

interface OptionEntry {
  readonly optionNumber: number;
  readonly parts: string[];
  readonly hasCursor: boolean;
}

interface OptionsReading {
  readonly allowOption: number;
  readonly denyOption: number;
  readonly nextLineAt: number;
}

interface FramedBodyReading {
  readonly topDashAt: number;
  readonly bottomDashAt: number;
  readonly dashedLine: string;
  readonly bodyLines: readonly string[];
  readonly unindentedBashLines: readonly string[];
}

export interface ParsedApprovalFrame {
  readonly tool: "Bash" | "Update" | "Write";
  readonly fromSubagent: boolean;
  readonly columns: number;
  readonly transcriptLines: readonly string[];
  readonly headerLines: readonly string[];
  readonly subtitleLines: readonly string[];
  readonly dashedLine: string;
  readonly bodyLines: readonly string[];
  readonly unindentedBashLines: readonly string[];
  readonly promptLines: readonly string[];
  readonly original: string;
  readonly allowOption: number;
  readonly denyOption: number;
}

const FULL_HORIZONTAL_RULE_RE = /^\u2500{20,}$/u;
const ANY_HORIZONTAL_RULE_RE = /^\s*\u2500{4,}/u;
const ANY_DASHED_RULE_RE = /^\s*\u254c{4,}\s*$/u;
const STRAY_TRANSCRIPT_RE =
  /^\s*[\u25cf\u23fa]\s+|^\s*\u23bf|^\s*[\u273b\u2736\u273d\u2722\u2733]\s+|^\s*[>\u276f]\s*$/u;
const SCROLL_MARKER_RE = /[\u2191\u2193]\s+\d+\s+more\b|\+\d+\s+more\b/iu;
const SCROLL_ARROW_ROW_RE = /^\s*[\u2191\u2193]\s/u;
const OMISSION_MARKER_RE =
  /(?:\u2026|\.{3})\s*\[\+\d+\s*(?:chars?|characters?|lines?)\]|(?:\u2026|\.{3})\s*\+\d+\s*(?:chars?|characters?|lines?)\b/iu;
const TITLE_ROW_RE =
  /^ +(Bash command|Edit file|Create file|Overwrite file)(?: \u00b7 (from(?:\s+\S.*)?))?\s*$/u;
const BASH_GUTTER_RE = /^ \u2502(?: |$)/u;
const DIFF_CHANGE_ROW_RE = /^\s*\d+\s[+-]/u;
const FIRST_OPTION_ROW_RE = /^ *[\u276f>\u203a\u2192]? *1\.\s+\S/u;
const OPTION_ROW_RE = /^( *)([\u276f>\u203a\u2192])?( *)(\d+)\.\s+(\S.*)$/u;
const CHECKBOX_LABEL_RE = /^(?:\[[ xX\u2713\u2714]\]|[\u2610\u2611\u2612\u2713\u2714])\s/u;
const CURSOR_GLYPH_RE = /[\u276f>\u203a\u2192]/u;
const FOOTER_OMISSION_RE = /\b(?:not all shown|places not shown)\b/iu;
const FOOTER_REPORT_RE = /^ctrl\+x r(?:\s+\S.*)?$/u;
const FOOTER_KILL_RE = /^ctrl\+x ctrl\+k(?:\s+\S.*)?$/u;

const CONFIRM_BY_KIND: Readonly<Record<BoxKind, RegExp>> = {
  bash: /^Do you want to proceed\?$/u,
  edit: /^Do you want to make this edit to \S.*\?$/u,
  create: /^Do you want to create \S.*\?$/u,
  overwrite: /^Do you want to overwrite \S.*\?$/u,
};

function parseTitleRow(line: string): TitleReading | null {
  const match = TITLE_ROW_RE.exec(line);
  if (match === null) return null;
  const heading = match[1];
  const fromSubagent = match[2] !== undefined;
  if (heading === "Bash command") return { kind: "bash", tool: "Bash", fromSubagent };
  if (heading === "Edit file") return { kind: "edit", tool: "Update", fromSubagent };
  if (heading === "Create file") return { kind: "create", tool: "Write", fromSubagent };
  if (heading === "Overwrite file") return { kind: "overwrite", tool: "Write", fromSubagent };
  return null;
}

function unindentBashBody(bodyLines: readonly string[]): readonly string[] | null {
  if (bodyLines.length === 0) return null;
  if (bodyLines.every((row) => BASH_GUTTER_RE.test(row))) {
    const rows = bodyLines.map((row) => row.replace(/^ \u2502 ?/u, ""));
    return rows.join("").replace(/\s+/gu, "").length > 0 ? rows : null;
  }
  if (bodyLines.every((row) => row === "" || row.startsWith(" "))) {
    const rows = bodyLines.map((row) => (row.startsWith(" ") ? row.slice(1) : row));
    return rows.join("").replace(/\s+/gu, "").length > 0 ? rows : null;
  }
  return null;
}

function isFileBodyValid(kind: BoxKind, bodyLines: readonly string[]): boolean {
  if (bodyLines.length === 0) return false;
  if (bodyLines.some((row) => row.length > 0 && !row.startsWith(" "))) return false;
  if (kind === "create") return bodyLines.some((row) => row.trim().length > 0);
  return bodyLines.some((row) => DIFF_CHANGE_ROW_RE.test(row));
}

function isSubtitleAndDashedValid(
  lines: readonly string[],
  titleAt: number,
  topDashAt: number,
  bottomDashAt: number,
  kind: BoxKind,
): boolean {
  if (topDashAt < titleAt + 2 || bottomDashAt <= topDashAt + 1) return false;
  if (lines[topDashAt - 1] !== "") return false;
  const outsideDash = [...lines.slice(titleAt + 1, topDashAt), ...lines.slice(bottomDashAt + 1)];
  if (outsideDash.some((row) => ANY_DASHED_RULE_RE.test(row) || SCROLL_ARROW_ROW_RE.test(row))) {
    return false;
  }
  const subtitle = lines.slice(titleAt + 1, topDashAt - 1);
  if (kind !== "bash" && subtitle.length === 0) return false;
  return subtitle.every((row) => row.startsWith(" ") && row.trim().length > 0);
}

function readFramedBody(
  lines: readonly string[],
  titleAt: number,
  kind: BoxKind,
  columns: number,
): FramedBodyReading | null {
  const dashedLine = "\u254c".repeat(columns);
  const dashedRows = lines.flatMap((row, at) => (at > titleAt && row === dashedLine ? [at] : []));
  const topDashAt = dashedRows[0];
  const bottomDashAt = dashedRows[1];
  if (dashedRows.length !== 2 || topDashAt === undefined || bottomDashAt === undefined) return null;
  if (!isSubtitleAndDashedValid(lines, titleAt, topDashAt, bottomDashAt, kind)) return null;

  const bodyLines = lines.slice(topDashAt + 1, bottomDashAt);
  if (kind === "bash") {
    const unindentedBashLines = unindentBashBody(bodyLines);
    return unindentedBashLines === null
      ? null
      : { topDashAt, bottomDashAt, dashedLine, bodyLines, unindentedBashLines };
  }
  if (!isFileBodyValid(kind, bodyLines)) return null;
  return { topDashAt, bottomDashAt, dashedLine, bodyLines, unindentedBashLines: [] };
}

function isConfirmSectionValid(
  lines: readonly string[],
  bottomDashAt: number,
  confirmAt: number,
  kind: BoxKind,
): boolean {
  if (confirmAt <= bottomDashAt + 1 || lines[bottomDashAt + 1] !== "") return false;
  const confirmRow = lines[confirmAt] ?? "";
  if (!confirmRow.startsWith(" ") || !CONFIRM_BY_KIND[kind].test(confirmRow.trim())) return false;
  const middle = lines.slice(bottomDashAt + 1, confirmAt);
  if (kind !== "bash") return middle.every((row) => row.trim().length === 0);
  return middle.every((row) => row.trim().length === 0 || row.startsWith(" "));
}

function optionNumberColumn(match: RegExpExecArray): number {
  return (match[1]?.length ?? 0) + (match[2]?.length ?? 0) + (match[3]?.length ?? 0);
}

function parseOptionHeaderRow(
  match: RegExpExecArray,
  targetCol: number,
  expectedNumber: number,
): OptionEntry | null {
  const label = (match[5] ?? "").trim();
  const num = Number.parseInt(match[4] ?? "0", 10);
  if (optionNumberColumn(match) !== targetCol || num !== expectedNumber) return null;
  if (CHECKBOX_LABEL_RE.test(label)) return null;
  return { optionNumber: num, parts: [label], hasCursor: match[2] !== undefined };
}

function stepOptionLine(
  row: string,
  targetCol: number,
  entries: OptionEntry[],
): "consumed" | "end" | "invalid" {
  if (row.trim().length === 0) return "end";
  const match = OPTION_ROW_RE.exec(row);
  if (match !== null) {
    const parsed = parseOptionHeaderRow(match, targetCol, entries.length + 1);
    if (parsed === null) return "invalid";
    entries.push(parsed);
    return "consumed";
  }
  const indent = /^ */u.exec(row)?.[0].length ?? 0;
  const current = entries.at(-1);
  if (current === undefined || indent < targetCol + 2 || CURSOR_GLYPH_RE.test(row)) return "end";
  current.parts.push(row.trim());
  return "consumed";
}

function collectOptionEntries(
  lines: readonly string[],
  firstOptAt: number,
): { readonly entries: readonly OptionEntry[]; readonly nextLineAt: number } | null {
  const firstMatch = OPTION_ROW_RE.exec(lines[firstOptAt] ?? "");
  if (firstMatch === null) return null;
  const targetCol = optionNumberColumn(firstMatch);
  if (targetCol < 1) return null;

  const entries: OptionEntry[] = [];
  let idx = firstOptAt;
  while (idx < lines.length) {
    const outcome = stepOptionLine(lines[idx] ?? "", targetCol, entries);
    if (outcome === "invalid") return null;
    if (outcome === "end") break;
    idx += 1;
  }
  return { entries, nextLineAt: idx };
}

function parseOptionsBlock(lines: readonly string[], firstOptAt: number): OptionsReading | null {
  const collected = collectOptionEntries(lines, firstOptAt);
  if (collected === null) return null;
  const { entries, nextLineAt } = collected;
  if (entries.filter((entry) => entry.hasCursor).length !== 1) return null;
  const yesEntries = entries.filter((entry) => entry.parts.join(" ") === "Yes");
  const noEntries = entries.filter((entry) => entry.parts.join(" ") === "No");
  const yesOpt = yesEntries[0];
  const noOpt = noEntries[0];
  if (yesEntries.length !== 1 || noEntries.length !== 1 || yesOpt === undefined || noOpt === undefined) {
    return null;
  }
  return { allowOption: yesOpt.optionNumber, denyOption: noOpt.optionNumber, nextLineAt };
}

function isRecognizedFooterSegment(segment: string): boolean {
  if (segment === "tab to amend" || segment === "esc to cancel") return true;
  return FOOTER_REPORT_RE.test(segment) || FOOTER_KILL_RE.test(segment);
}

function extractFooterRows(lines: readonly string[], startAt: number): readonly string[] | null {
  const tail = lines.slice(startAt);
  const firstFilled = tail.findIndex((row) => row.trim().length > 0);
  if (firstFilled < 0) return null;
  const lastFilled = tail.findLastIndex((row) => row.trim().length > 0);
  const block = tail.slice(firstFilled, lastFilled + 1);
  const hasInvalidRow = block.some(
    (row) => row.trim().length === 0 || !row.startsWith(" ") || CURSOR_GLYPH_RE.test(row),
  );
  return hasInvalidRow ? null : block.map((row) => row.trim());
}

function isFooterValid(lines: readonly string[], startAt: number): boolean {
  const footerRows = extractFooterRows(lines, startAt);
  if (footerRows === null) return false;
  const joined = footerRows.join(" ").replace(/\s+/gu, " ");
  if (FOOTER_OMISSION_RE.test(joined)) return false;
  const segments = joined.split(/\s*\u00b7\s*/u);
  if (!segments.includes("esc to cancel") || new Set(segments).size !== segments.length) {
    return false;
  }
  return segments.every(isRecognizedFooterSegment);
}

function matchesViewportColumns(
  lines: readonly string[],
  columns: number,
  panelColumns: number | null,
): boolean {
  if (panelColumns !== null) return columns === panelColumns;
  return lines.every((row) => lineTerminalColumns(row) <= columns);
}

function hasCleanBoxSurface(
  lines: readonly string[],
  topRuleAt: number,
  columns: number,
  panelColumns: number | null,
): boolean {
  if (!matchesViewportColumns(lines, columns, panelColumns)) return false;
  return !lines
    .slice(topRuleAt + 1)
    .some(
      (row) =>
        ANY_HORIZONTAL_RULE_RE.test(row) ||
        STRAY_TRANSCRIPT_RE.test(row) ||
        SCROLL_MARKER_RE.test(row) ||
        OMISSION_MARKER_RE.test(row),
    );
}

export function parseApprovalFrame(viewport: ScreenViewport): ParsedApprovalFrame | null {
  const { lines, panelColumns } = viewport;
  const topRuleAt = lines.findLastIndex((row) => FULL_HORIZONTAL_RULE_RE.test(row));
  if (topRuleAt < 0) return null;
  const columns = (lines[topRuleAt] ?? "").length;
  if (!hasCleanBoxSurface(lines, topRuleAt, columns, panelColumns)) return null;

  const titleAt = topRuleAt + 1;
  const title = parseTitleRow(lines[titleAt] ?? "");
  const framed = title === null ? null : readFramedBody(lines, titleAt, title.kind, columns);
  if (title === null || framed === null) return null;

  const firstOptOffset = lines
    .slice(framed.bottomDashAt + 1)
    .findIndex((row) => FIRST_OPTION_ROW_RE.test(row));
  if (firstOptOffset < 0) return null;
  const firstOptAt = framed.bottomDashAt + 1 + firstOptOffset;
  const confirmAt = firstOptAt - 1;
  if (!isConfirmSectionValid(lines, framed.bottomDashAt, confirmAt, title.kind)) return null;

  const options = parseOptionsBlock(lines, firstOptAt);
  if (options === null || !isFooterValid(lines, options.nextLineAt)) return null;

  return {
    tool: title.tool,
    fromSubagent: title.fromSubagent,
    columns,
    transcriptLines: lines.slice(0, topRuleAt),
    headerLines: lines.slice(titleAt, framed.topDashAt),
    subtitleLines: lines.slice(titleAt + 1, framed.topDashAt - 1),
    dashedLine: framed.dashedLine,
    bodyLines: framed.bodyLines,
    unindentedBashLines: framed.unindentedBashLines,
    promptLines: lines.slice(framed.bottomDashAt + 1, confirmAt + 1),
    original: lines.slice(titleAt, confirmAt + 1).join("\n"),
    allowOption: options.allowOption,
    denyOption: options.denyOption,
  };
}
