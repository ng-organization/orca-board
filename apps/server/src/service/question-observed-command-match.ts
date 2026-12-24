import { posix } from "node:path";
import { parseJson, type ApprovalQuestionDetail } from "@orca-board/contract";
import { z } from "zod";
import { scrubHomePaths } from "../adapters/path-scrubber.ts";

const APPROVAL_CONFIRM_LINE_RE =
  /^(?:do you want to proceed|would you like to proceed|do you want to (?:run|execute|allow) this(?: command)?|run this command|proceed)\??$/iu;
const GENERIC_COMMAND_HEADER_RE = /^(?:bash|shell|run|terminal)?\s*command\s*:?$/iu;
/** The two lines Claude Code draws around the command inside its approval box. */
export const DASHED_LINE_RE = /^\s*╌{4,}\s*$/u;
/** Claude Code puts this left of every row once the command takes more than one row. */
const ROW_GUTTER_RE = /^ │(?: |$)/u;
/** East Asian wide characters and emoji take two terminal columns; combining marks take none. */
const WIDE_CHAR_RE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}\p{Emoji_Presentation}]/u;
const ZERO_WIDTH_CHAR_RE = /\p{Mn}|\u200b|\u200c|\u200d/u;
/** The titles Claude Code gives the box of each tool that changes a file. */
const FILE_CHANGE_TITLES: ReadonlyMap<string, readonly string[]> = new Map([
  ["edit", ["Edit file"]],
  ["multiedit", ["Edit file"]],
  ["update", ["Edit file"]],
  ["write", ["Create file", "Overwrite file"]],
  ["notebookedit", ["Edit notebook"]],
]);

/**
 * What the records said at the click: the card's call is the only change of this file that waits and no helper is at
 * work. A box that changes a file names only the file, so without this the board never presses one.
 */
export interface FileChangeEvidence {
  readonly toolName: string;
  /** The whole path on the card, normalized, with home shortened to `~`. */
  readonly filePath: string;
  /** The terminal's present directory, which the path in the box starts from. */
  readonly cwd: string;
  readonly homeDir: string | undefined;
}

export function isFileChangeTool(toolName: string): boolean {
  return FILE_CHANGE_TITLES.has(toolName.trim().toLowerCase());
}

/** The tools whose box holds a shell command. */
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "monitor", "shell", "run_command"]);
const COMMAND_INPUT_RE = /"(?:command|CommandLine)"\s*:/u;

export function isCommandTool(toolName: string): boolean {
  return COMMAND_TOOLS.has(toolName.trim().toLowerCase());
}

/**
 * A box for a command or for a file change: no card of another tool can be its own. One with dashed lines whose title
 * does not name the card's tool counts too, its own title may have scrolled off.
 */
function isCommandOrFileBox(aboveLines: readonly string[], toolName: string): boolean {
  const title = stripBoxSideBorders(aboveLines.find((line) => line.trim().length > 0) ?? "");
  if (GENERIC_COMMAND_HEADER_RE.test(title) || [...FILE_CHANGE_TITLES.values()].some((titles) => titles.includes(title))) return true;
  return aboveLines.some((line) => DASHED_LINE_RE.test(line)) && !title.toLowerCase().startsWith(toolName.trim().toLowerCase());
}

const RawPreviewTargetsSchema = z.object({
  file_path: z.string().min(1).optional(),
  Path: z.string().min(1).optional(),
  pattern: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
});

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function stripBoxSideBorders(line: string): string {
  return line.replace(/^\s*[│|]\s*/u, "").replace(/\s*[│|]\s*$/u, "").trim();
}

/** The target must stand on its own in the box, not be a piece of a longer path or word. */
function matchesApprovalTargetText(
  aboveLines: readonly string[],
  expectedTarget: string,
): boolean {
  const words = expectedTarget.split(/\s+/u).filter((w) => w.length > 0);
  if (words.length === 0) return false;
  const pattern = new RegExp(
    `(?<![^\\s("'│:])${words.map(escapeRegExp).join("\\s*")}(?![^\\s)"',│:])`,
    "u",
  );
  // Rows of one paragraph are glued so that a wrapped path reads as one piece again.
  const paragraphs = aboveLines
    .map((line) => (DASHED_LINE_RE.test(line) ? "" : stripBoxSideBorders(line)))
    .reduce<string[]>(
      (out, line) => (line.length === 0 ? [...out, ""] : [...out.slice(0, -1), `${out.at(-1) ?? ""}${line}`]),
      [""],
    );
  return pattern.test(paragraphs.join("\n"));
}

function isApprovalHeaderLine(line: string, toolName: string): boolean {
  if (GENERIC_COMMAND_HEADER_RE.test(line)) return true;
  const escaped = escapeRegExp(toolName.trim());
  if (escaped.length === 0) return false;
  return new RegExp(`^(?:allow\\s+)?${escaped}(?:\\s+command)?\\s*:?$`, "iu").test(line);
}

function extractCommandDescriptionCandidates(
  detail: ApprovalQuestionDetail,
  expectedCommand: string,
): readonly string[] {
  const out = new Set<string>();
  const commandTrimmed = expectedCommand.trim();
  const push = (raw: string | null | undefined): void => {
    const trimmed = raw?.trim() ?? "";
    if (trimmed.length > 0 && trimmed !== commandTrimmed) out.add(trimmed);
  };
  push(detail.summary);
  if (detail.inputPreview !== null && detail.inputPreview.trim().length > 0) {
    try {
      push(parseJson(detail.inputPreview, RawPreviewTargetsSchema).description);
    } catch (err: unknown) {
      if (!(err instanceof Error)) throw err;
    }
  }
  return [...out];
}

function stripOneTrailingDescription(
  lines: readonly string[],
  candidates: readonly string[],
): readonly string[] {
  if (candidates.length === 0 || lines.length <= 1) return lines;
  const normalized = new Set(candidates.map((c) => c.replace(/\s+/gu, " ").trim()));
  const compact = new Set(candidates.map((c) => c.replace(/\s+/gu, "")));
  const maxSpan = Math.min(4, lines.length - 1);
  for (let span = 1; span <= maxSpan; span += 1) {
    const slice = lines.slice(lines.length - span);
    const spaced = slice.join(" ").replace(/\s+/gu, " ").trim();
    const tight = slice.join("").replace(/\s+/gu, "");
    if (normalized.has(spaced) || (tight.length >= 4 && compact.has(tight))) {
      return lines.slice(0, lines.length - span);
    }
  }
  return lines;
}

function matchesEntireCommandBlock(
  lines: readonly string[],
  expectedLines: readonly string[],
): boolean {
  if (lines.length === 0) return false;
  if (
    lines.length === expectedLines.length &&
    expectedLines.every((exp, idx) => lines[idx] === exp)
  ) {
    return true;
  }
  if (expectedLines.length === 1 && lines.length >= 2 && lines.length <= 6) {
    const target = expectedLines[0] ?? "";
    return lines.join("") === target || lines.join(" ") === target;
  }
  return false;
}

function matchesExactCommandLines(
  aboveLines: readonly string[],
  detail: ApprovalQuestionDetail,
  command: string,
): boolean {
  const expectedLines = command
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (expectedLines.length === 0) return false;
  let block = aboveLines.map(stripBoxSideBorders).filter((l) => l.length > 0);
  const first = block[0];
  if (first !== undefined && isApprovalHeaderLine(first, detail.toolName)) {
    block = block.slice(1);
  }
  while (block.length > 0 && APPROVAL_CONFIRM_LINE_RE.test(block.at(-1) ?? "")) {
    block = block.slice(0, -1);
  }
  if (matchesEntireCommandBlock(block, expectedLines)) return true;
  const descCandidates = extractCommandDescriptionCandidates(detail, command);
  return matchesEntireCommandBlock(stripOneTrailingDescription(block, descCandidates), expectedLines);
}

function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    if (!ZERO_WIDTH_CHAR_RE.test(char)) width += WIDE_CHAR_RE.test(char) ? 2 : 1;
  }
  return width;
}

/** Whether `next` can only be what a box `width` columns wide wrapped off `row`, `rest` being what the card still holds. */
function continuesWrappedRow(row: string, rest: string, next: string, width: number): string | null {
  const gap = rest.length - rest.trimStart().length;
  const kept = next.length - next.trimStart().length;
  const body = rest.slice(gap);
  const piece = next.slice(kept);
  if (piece.length === 0 || kept > gap || gap - kept > 1 || !body.startsWith(piece)) return null;
  const rowIsFull = displayWidth(row) + displayWidth(String.fromCodePoint(body.codePointAt(0) ?? 0)) > width;
  // Claude Code draws the space of a wrap at the start of the next row. A row filled to the edge
  // without it may as well be broken inside a word.
  if (rowIsFull) return kept === gap ? body.slice(piece.length) : null;
  // A row with room left wraps only at a space, and only when the next word did not fit.
  if (gap === 0 || displayWidth(row) + gap + displayWidth(body.split(/\s/u)[0] ?? "") <= width) return null;
  return body.slice(piece.length);
}

function matchesWrappedRows(rows: readonly string[], command: readonly string[], width: number): boolean {
  let at = 0;
  for (const line of command) {
    const first = rows[at];
    if (first === undefined || !line.startsWith(first) || (first.length === 0 && line.length > 0)) return false;
    let row = first;
    let rest = line.slice(row.length);
    at += 1;
    while (rest.length > 0) {
      const next = rows[at];
      if (next === undefined) return false;
      const left = continuesWrappedRow(row, rest, next, width);
      if (left === null) return false;
      rest = left;
      row = next;
      at += 1;
    }
  }
  return at === rows.length;
}

/** The rows between the dashed lines without the box's own indent, or `null` when one is not inside the box. */
function unindentRows(rows: readonly string[]): { readonly rows: readonly string[]; readonly indent: number } | null {
  if (rows.every((row) => ROW_GUTTER_RE.test(row))) {
    return { rows: rows.map((row) => row.replace(ROW_GUTTER_RE, "")), indent: 3 };
  }
  if (!rows.every((row) => row.length === 0 || row.startsWith(" "))) return null;
  return { rows: rows.map((row) => row.slice(1)), indent: 1 };
}

/**
 * The box of current Claude Code: title, description, a dashed line, the command, a dashed line,
 * with the description above or below the command. The first and last dashed lines are the frame,
 * so dashed lines of the command itself stay part of it.
 */
function matchesFramedCommand(
  aboveLines: readonly string[],
  detail: ApprovalQuestionDetail,
  command: string,
): boolean {
  const box = aboveLines.map((line) => line.trimEnd()).slice(aboveLines.findIndex((l) => l.trim().length > 0));
  // Without its title the box is cut off at the top, and the rest of the command cannot be seen.
  if (!isApprovalHeaderLine(box[0]?.trim() ?? "", detail.toolName)) return false;
  const top = box.findIndex((line) => DASHED_LINE_RE.test(line));
  const bottom = box.findLastIndex((line) => DASHED_LINE_RE.test(line));
  if (top < 2 || bottom <= top + 1 || box[top - 1] !== "") return false;
  const aboveFrame = box.slice(1, top).join("").replace(/\s+/gu, "");
  const descriptions = extractCommandDescriptionCandidates(detail, command);
  if (aboveFrame.length > 0 && !descriptions.some((d) => d.replace(/\s+/gu, "") === aboveFrame)) return false;
  const inner = unindentRows(box.slice(top + 1, bottom));
  if (inner === null) return false;
  const width = displayWidth(box[top]?.trim() ?? "") - 1 - inner.indent;
  const expected = command.replace(/^(?:\s*\n)+|\s+$/gu, "").split(/\r?\n/u).map((l) => l.trimEnd());
  return matchesWrappedRows(inner.rows, expected, width);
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

/**
 * Title, path, an empty row, then the dashed line above the change. The path, which Claude Code draws from the
 * terminal's directory, must be the card's whole path once joined to it; a path on two rows is not read.
 */
function matchesFileChangeBox(aboveLines: readonly string[], toolName: string, evidence: FileChangeEvidence): boolean {
  const box = aboveLines.map((line) => line.trimEnd()).slice(aboveLines.findIndex((l) => l.trim().length > 0));
  const [title = "", row = "", gap, rule = ""] = box;
  if (evidence.toolName !== toolName || gap !== "" || !DASHED_LINE_RE.test(rule)) return false;
  if (FILE_CHANGE_TITLES.get(toolName.trim().toLowerCase())?.includes(title.trim()) !== true || !row.startsWith(" ")) return false;
  return scrubHomePaths(posix.resolve(evidence.cwd, row.slice(1)), evidence.homeDir) === evidence.filePath;
}

export function matchesApprovalPromptHeader(
  aboveLines: readonly string[],
  detail: ApprovalQuestionDetail,
  fileChange?: FileChangeEvidence,
): boolean {
  if (detail.command !== null && detail.command.trim().length > 0) {
    return aboveLines.some((line) => DASHED_LINE_RE.test(line))
      ? matchesFramedCommand(aboveLines, detail, detail.command)
      : matchesExactCommandLines(aboveLines, detail, detail.command);
  }
  if (isFileChangeTool(detail.toolName)) {
    return fileChange !== undefined && matchesFileChangeBox(aboveLines, detail.toolName, fileChange);
  }
  // A command the card does not hold whole cannot be compared, and a loose match would take another one like it.
  if (isCommandTool(detail.toolName) || COMMAND_INPUT_RE.test(detail.inputPreview ?? "")) return false;
  const target = extractNonCommandApprovalTarget(detail);
  if (target === null || isCommandOrFileBox(aboveLines, detail.toolName)) return false;
  const joined = aboveLines.join(" ").toLowerCase();
  return joined.includes(detail.toolName.toLowerCase()) && matchesApprovalTargetText(aboveLines, target);
}
