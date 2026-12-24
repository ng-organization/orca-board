import { posix, win32 } from "node:path";
import { hasUnscrubbedHomePath } from "@orca-board/contract";
import { scrubHomePaths } from "../../adapters/path-scrubber.ts";
import { parseApprovalFrame, type ParsedApprovalFrame } from "./approval-box-frame.ts";
import { lineTerminalColumns, stripApprovalDiffPanel } from "./approval-box-panel.ts";

export interface ApprovalTerminal {
  readonly state: string;
  readonly kind: string | null;
  readonly message: string | null;
  readonly cwd: string;
  readonly homeDir: string | undefined;
}

export type ApprovalBoxRefusal =
  | "status"
  | "unreadable"
  | "mismatch"
  | "subagent"
  | "pending"
  | "home-path"
  | "too-long";

export interface ApprovalBox {
  readonly tool: "Bash" | "Update" | "Write";
  readonly original: string;
  readonly shown: string;
  readonly allowOption: number;
  readonly denyOption: number;
}

export type ApprovalBoxReading =
  | { readonly ok: true; readonly box: ApprovalBox }
  | { readonly ok: false; readonly reason: ApprovalBoxRefusal };

interface TerminalStatus {
  readonly tool: "Bash" | "Update" | "Write";
  readonly target: string;
}

const MAX_SHOWN_CARD_CHARS = 8000;
const STATUS_PREFIXES: readonly (readonly ["Bash" | "Update" | "Write", string])[] = [
  ["Bash", "approve Bash: "],
  ["Update", "approve Update: "],
  ["Write", "approve Write: "],
];
const FILE_CALL_ROW_RE = /^\s*[\u25cf\u23fa]\s+(?:Update|Write|Edit)\((.+)\)\s*$/u;
const NEXT_TRANSCRIPT_ITEM_RE = /^\s*[\u25cf\u23fa\u276f>\u273b\u2736\u273d\u2722\u2733]/u;
const TOOL_RESULT_ROW_RE = /^\s*\u23bf/u;
const WAITING_RESULT_ROW_RE = /^\s*\u23bf\s+Waiting(?:\u2026|\.{3})?\s*$/iu;
const RUNNING_COMMAND_ROW_RE = /^\s*\u23bf\s+\$(?:\s|$)/u;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/u;
const LOOSE_POSIX_HOME_RE =
  /(?<![A-Za-z0-9_./~])\/+(?:(?:home|Users)\/+[^/\s"'`<>)}\],;:]+|root(?=\/|[\s"'`<>)}\],;:]|$))/u;
const PATH_CONTINUATION_CHAR_RE = /^[^\s"'`<>)}\],;:]/u;

function parseTerminalStatus(terminal: ApprovalTerminal): TerminalStatus | null {
  if (terminal.state !== "blocked" || terminal.kind !== "permission" || terminal.message === null) {
    return null;
  }
  for (const [tool, prefix] of STATUS_PREFIXES) {
    if (terminal.message.startsWith(prefix)) {
      const target = terminal.message.slice(prefix.length);
      return target.trim().length > 0 ? { tool, target } : null;
    }
  }
  return null;
}

function resolveAgainstCwd(cwd: string, rawPath: string): string | null {
  if (rawPath.length === 0) return null;
  if (cwd.startsWith("/")) return posix.resolve(cwd, rawPath);
  if (WINDOWS_DRIVE_RE.test(cwd)) return win32.resolve(cwd, rawPath);
  return null;
}

function resolveTranscriptCallPath(
  rawArg: string,
  cwd: string,
  homeDir: string | undefined,
): string | null {
  const trimmed = rawArg.trim();
  const cleanHome = homeDir?.trim().replace(/[\\/]+$/u, "");
  if (cleanHome !== undefined && cleanHome.length > 1) {
    if (trimmed === "~") return resolveAgainstCwd(cwd, cleanHome);
    if (trimmed.startsWith("~/")) return resolveAgainstCwd(cwd, `${cleanHome}${trimmed.slice(1)}`);
  }
  return resolveAgainstCwd(cwd, trimmed);
}

function isFileCallUnfinished(transcriptLines: readonly string[], callAt: number): boolean {
  for (let idx = callAt + 1; idx < transcriptLines.length; idx += 1) {
    const row = transcriptLines[idx] ?? "";
    if (NEXT_TRANSCRIPT_ITEM_RE.test(row)) return true;
    if (TOOL_RESULT_ROW_RE.test(row)) return WAITING_RESULT_ROW_RE.test(row);
  }
  return true;
}

function hasPendingFileHazard(
  transcriptLines: readonly string[],
  targetPath: string,
  terminal: ApprovalTerminal,
): boolean {
  if (transcriptLines.some((row) => RUNNING_COMMAND_ROW_RE.test(row))) return true;
  let pendingSamePath = 0;
  for (const [idx, row] of transcriptLines.entries()) {
    const match = FILE_CALL_ROW_RE.exec(row);
    if (match === null) continue;
    const callPath = resolveTranscriptCallPath(match[1] ?? "", terminal.cwd, terminal.homeDir);
    if (callPath === targetPath && isFileCallUnfinished(transcriptLines, idx)) {
      pendingSamePath += 1;
    }
  }
  return pendingSamePath > 1;
}

function verifyToolTarget(
  frame: ParsedApprovalFrame,
  status: TerminalStatus,
  terminal: ApprovalTerminal,
): ApprovalBoxRefusal | null {
  if (frame.tool !== status.tool) return "mismatch";
  if (frame.tool === "Bash") {
    const boxCompact = frame.unindentedBashLines.join("\n").replace(/\s+/gu, "");
    const statusCompact = status.target.replace(/\s+/gu, "");
    return boxCompact === statusCompact ? null : "mismatch";
  }
  const rawBoxPath = frame.subtitleLines.map((row) => row.trim()).join("");
  const resolvedPath = resolveAgainstCwd(terminal.cwd, rawBoxPath);
  if (resolvedPath === null || resolvedPath !== status.target) return "mismatch";
  if (frame.fromSubagent) return "subagent";
  if (hasPendingFileHazard(frame.transcriptLines, resolvedPath, terminal)) return "pending";
  return null;
}

function normalizeOwnHome(homeDir: string | undefined): string | null {
  if (homeDir === undefined) return null;
  const trimmed = homeDir.trim().replace(/[\\/]+$/u, "");
  if (trimmed.length <= 1 || /^\/+root$/iu.test(trimmed)) return null;
  return trimmed;
}

function replaceOwnHome(text: string, ownHome: string | null): string {
  if (ownHome === null) return text;
  const escaped = ownHome.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_./~])${escaped}(?=[\\\\/\\s"'\\x60<>)}\\]\\x2c;:]|$)`,
    "gu",
  );
  return text.replace(pattern, "~");
}

function holdsAnyHomePath(text: string, ownHome: string | null): boolean {
  if (ownHome !== null && text.includes(ownHome)) return true;
  if (hasUnscrubbedHomePath(text) || LOOSE_POSIX_HOME_RE.test(text)) return true;
  return scrubHomePaths(text, ownHome ?? undefined) !== text;
}

function stripSegmentGutter(lines: readonly string[]): readonly string[] {
  if (lines.length > 0 && lines.every((row) => /^ \u2502(?: |$)/u.test(row))) {
    return lines.map((row) => row.replace(/^ \u2502 ?/u, ""));
  }
  return lines.map((row) => (row.startsWith(" ") ? row.slice(1) : row));
}

function isWrappedRowPairBroken(
  rawRow: string,
  prevRawUnindented: string,
  nextRawUnindented: string,
  joinedShown: string,
  ownHome: string | null,
  columns: number,
): boolean {
  if (lineTerminalColumns(rawRow) < columns - 4) return false;
  if (holdsAnyHomePath(joinedShown, ownHome)) return true;
  if (ownHome === null || !prevRawUnindented.endsWith(ownHome)) return false;
  return PATH_CONTINUATION_CHAR_RE.test(nextRawUnindented) && !nextRawUnindented.startsWith("/");
}

function hasBrokenWrappedHomePath(
  rawLines: readonly string[],
  shownLines: readonly string[],
  ownHome: string | null,
  columns: number,
): boolean {
  const rawBody = stripSegmentGutter(rawLines);
  const shownBody = stripSegmentGutter(shownLines);
  if (ownHome !== null && shownBody.join("").replace(/\s+/gu, "").includes(ownHome)) return true;

  for (let idx = 0; idx + 1 < rawLines.length; idx += 1) {
    const joinedShown = `${shownBody[idx] ?? ""}${shownBody[idx + 1] ?? ""}`;
    const broken = isWrappedRowPairBroken(
      rawLines[idx] ?? "",
      rawBody[idx] ?? "",
      rawBody[idx + 1] ?? "",
      joinedShown,
      ownHome,
      columns,
    );
    if (broken) return true;
  }
  return false;
}

function scrubSegment(
  segLines: readonly string[],
  ownHome: string | null,
  columns: number,
): string | null {
  const rawText = segLines.join("\n");
  const shownText = replaceOwnHome(rawText, ownHome);
  if (shownText !== rawText && rawText.includes("~")) return null;
  if (holdsAnyHomePath(shownText, ownHome)) return null;
  if (hasBrokenWrappedHomePath(segLines, shownText.split("\n"), ownHome, columns)) return null;
  return shownText;
}

function bashShownMatchesStatus(
  shownBody: string,
  statusCommand: string,
  ownHome: string | null,
): boolean {
  const scrubbedStatus = replaceOwnHome(statusCommand, ownHome);
  if (holdsAnyHomePath(scrubbedStatus, ownHome)) return false;
  const compactShown = stripSegmentGutter(shownBody.split("\n")).join("").replace(/\s+/gu, "");
  return compactShown === scrubbedStatus.replace(/\s+/gu, "");
}

function renderShownBoxText(
  frame: ParsedApprovalFrame,
  status: TerminalStatus,
  homeDir: string | undefined,
): string | null {
  const ownHome = normalizeOwnHome(homeDir);
  const header = scrubSegment(frame.headerLines, ownHome, frame.columns);
  const body = scrubSegment(frame.bodyLines, ownHome, frame.columns);
  const prompt = scrubSegment(frame.promptLines, ownHome, frame.columns);
  if (header === null || body === null || prompt === null) return null;
  if (frame.tool === "Bash" && !bashShownMatchesStatus(body, status.target, ownHome)) return null;
  const shown = [header, frame.dashedLine, body, frame.dashedLine, prompt].join("\n");
  return holdsAnyHomePath(shown, ownHome) ? null : shown;
}

export function readApprovalBox(screen: string, terminal: ApprovalTerminal): ApprovalBoxReading {
  const status = parseTerminalStatus(terminal);
  if (status === null) return { ok: false, reason: "status" };

  const frame = parseApprovalFrame(stripApprovalDiffPanel(screen));
  if (frame === null) return { ok: false, reason: "unreadable" };

  const targetRefusal = verifyToolTarget(frame, status, terminal);
  if (targetRefusal !== null) return { ok: false, reason: targetRefusal };

  const shown = renderShownBoxText(frame, status, terminal.homeDir);
  if (shown === null) return { ok: false, reason: "home-path" };
  if (shown.length > MAX_SHOWN_CARD_CHARS) return { ok: false, reason: "too-long" };

  return {
    ok: true,
    box: {
      tool: frame.tool,
      original: frame.original,
      shown,
      allowOption: frame.allowOption,
      denyOption: frame.denyOption,
    },
  };
}

export function isSameApprovalBox(card: ApprovalBox, now: ApprovalBox): boolean {
  return card.tool === now.tool && card.original === now.original;
}
