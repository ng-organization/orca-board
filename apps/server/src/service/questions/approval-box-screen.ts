import { posix, win32 } from "node:path";
import type { ApprovalBoxRefusalReason } from "@orca-board/contract";
import { parseApprovalFrame, type ParsedApprovalFrame } from "./approval-box-frame.ts";
import {
  HOME_MARKER,
  isDisallowedResolvedTarget,
  renderShownApprovalBox,
} from "./approval-box-home.ts";
import { stripApprovalDiffPanel } from "./approval-box-panel.ts";

export interface ApprovalTerminal {
  readonly state: string;
  readonly kind: string | null;
  readonly message: string | null;
  readonly cwd: string;
  readonly homeDir: string | undefined;
}

export type ApprovalBoxRefusal = ApprovalBoxRefusalReason;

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

interface TranscriptFileCall {
  readonly candidates: readonly string[];
  readonly endAt: number;
}

type TargetVerification =
  | { readonly ok: true; readonly bashTarget: string | null }
  | { readonly ok: false; readonly reason: ApprovalBoxRefusal };

const MAX_SHOWN_CARD_CHARS = 8000;
const STATUS_PREFIXES: readonly (readonly ["Bash" | "Update" | "Write", string])[] = [
  ["Bash", "approve Bash: "],
  ["Update", "approve Update: "],
  ["Write", "approve Write: "],
];
const FILE_CALL_START_RE = /^\s*[\u25cf\u23fa]\s+(?:Update|Write|Edit)\((.*)$/u;
const INDENTED_CONTINUATION_RE = /^\s+\S/u;
const NEXT_TRANSCRIPT_ITEM_RE = /^\s*[\u25cf\u23fa\u276f>\u273b\u2736\u273d\u2722\u2733]/u;
const TOOL_RESULT_ROW_RE = /^\s*\u23bf/u;
const WAITING_RESULT_ROW_RE = /^\s*\u23bf\s+Waiting(?:\u2026|\.{3})?\s*$/iu;
const RUNNING_COMMAND_ROW_RE = /^\s*\u23bf\s+\$(?:\s|$)/u;
const DENIED_COMMAND_CONTINUATION_RE = /^ {5,}\S/u;
const BACKGROUND_HINT_ROW_RE = /^\s*\(ctrl\+b\b/iu;
const DENIED_COMMAND_HEADER_RE = /^\s*Did not run [1-9]\d* calls?\s*$/u;
const DENIED_COMMAND_FOOTER_RE =
  /^\s*\u23bf\s+Interrupted\s+\u00b7\s+What should Claude do instead\?\s*$/u;
const COMMAND_ELAPSED_SUFFIX_RE = /\s\(\d+(?:ms|[smhd])(?:\s+\d+(?:ms|[smhd]))*\)\s*$/u;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/u;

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
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
      return resolveAgainstCwd(cwd, `${cleanHome}${trimmed.slice(1)}`);
    }
  }
  return resolveAgainstCwd(cwd, trimmed);
}

function collectContinuationRows(
  transcriptLines: readonly string[],
  startAt: number,
): { readonly rows: readonly string[]; readonly endAt: number } {
  const rows: string[] = [];
  let endAt = startAt;
  for (let idx = startAt + 1; idx < transcriptLines.length; idx += 1) {
    const row = transcriptLines[idx] ?? "";
    const isContinuation =
      INDENTED_CONTINUATION_RE.test(row) &&
      !NEXT_TRANSCRIPT_ITEM_RE.test(row) &&
      !TOOL_RESULT_ROW_RE.test(row);
    if (!isContinuation) break;
    rows.push(row.trim());
    endAt = idx;
  }
  return { rows, endAt };
}

function joinCallParts(parts: readonly string[]): readonly string[] {
  if (parts.length === 0) return [];
  if (parts.length > 5) {
    const tight = parts.join("");
    const spaced = parts.join(" ");
    return tight === spaced ? [tight] : [tight, spaced];
  }
  let acc = [parts[0] ?? ""];
  for (let idx = 1; idx < parts.length; idx += 1) {
    const next = parts[idx] ?? "";
    acc = acc.flatMap((prev) => [`${prev}${next}`, `${prev} ${next}`]);
  }
  return [...new Set(acc)];
}

function collectClosingCandidates(rawParts: readonly string[]): readonly string[] {
  const candidates: string[] = [];
  for (const [idx, part] of rawParts.entries()) {
    if (!part.endsWith(")")) continue;
    const closing = part.slice(0, -1).trimEnd();
    const prefixParts = [...rawParts.slice(0, idx), closing].filter(
      (piece) => piece.length > 0,
    );
    candidates.push(...joinCallParts(prefixParts));
  }
  return [...new Set(candidates)];
}

function readTranscriptFileCall(
  transcriptLines: readonly string[],
  startAt: number,
): TranscriptFileCall | null {
  const match = FILE_CALL_START_RE.exec(transcriptLines[startAt] ?? "");
  if (match === null) return null;
  const first = (match[1] ?? "").trim();
  const { rows, endAt } = collectContinuationRows(transcriptLines, startAt);
  const candidates = collectClosingCandidates([first, ...rows]);
  return candidates.length > 0 ? { candidates, endAt } : null;
}

function isFileCallUnfinished(transcriptLines: readonly string[], callEndAt: number): boolean {
  for (let idx = callEndAt + 1; idx < transcriptLines.length; idx += 1) {
    const row = transcriptLines[idx] ?? "";
    if (NEXT_TRANSCRIPT_ITEM_RE.test(row)) return true;
    if (TOOL_RESULT_ROW_RE.test(row)) return WAITING_RESULT_ROW_RE.test(row);
  }
  return true;
}

function callMatchesTarget(
  call: TranscriptFileCall,
  targetPath: string,
  terminal: ApprovalTerminal,
): boolean {
  return call.candidates.some(
    (arg) => resolveTranscriptCallPath(arg, terminal.cwd, terminal.homeDir) === targetPath,
  );
}

function isDeniedCommandStartRow(row: string): boolean {
  return RUNNING_COMMAND_ROW_RE.test(row) && !COMMAND_ELAPSED_SUFFIX_RE.test(row);
}

function isDeniedCommandContinuationRow(row: string): boolean {
  return (
    DENIED_COMMAND_CONTINUATION_RE.test(row) &&
    !NEXT_TRANSCRIPT_ITEM_RE.test(row) &&
    !TOOL_RESULT_ROW_RE.test(row) &&
    !BACKGROUND_HINT_ROW_RE.test(row) &&
    !COMMAND_ELAPSED_SUFFIX_RE.test(row)
  );
}

function readDeniedBlockCommandRows(
  transcriptLines: readonly string[],
  headerAt: number,
): { readonly cmdRows: readonly number[]; readonly footerAt: number } | null {
  if (!DENIED_COMMAND_HEADER_RE.test(transcriptLines[headerAt] ?? "")) return null;
  const cmdRows: number[] = [];
  let cursor = headerAt + 1;
  while (cursor < transcriptLines.length && isDeniedCommandStartRow(transcriptLines[cursor] ?? "")) {
    cmdRows.push(cursor);
    cursor += 1;
    while (
      cursor < transcriptLines.length &&
      isDeniedCommandContinuationRow(transcriptLines[cursor] ?? "")
    ) {
      cursor += 1;
    }
  }
  if (cmdRows.length === 0 || !DENIED_COMMAND_FOOTER_RE.test(transcriptLines[cursor] ?? "")) {
    return null;
  }
  return { cmdRows, footerAt: cursor };
}

function collectExplicitlyDeniedCommandRows(
  transcriptLines: readonly string[],
): ReadonlySet<number> {
  const denied = new Set<number>();
  for (let idx = 0; idx < transcriptLines.length; idx += 1) {
    const block = readDeniedBlockCommandRows(transcriptLines, idx);
    if (block === null) continue;
    for (const rowIdx of block.cmdRows) denied.add(rowIdx);
    idx = block.footerAt;
  }
  return denied;
}

function hasUnfinishedCommandRow(transcriptLines: readonly string[]): boolean {
  const deniedRows = collectExplicitlyDeniedCommandRows(transcriptLines);
  return transcriptLines.some(
    (row, idx) => RUNNING_COMMAND_ROW_RE.test(row) && !deniedRows.has(idx),
  );
}

function hasPendingFileHazard(
  transcriptLines: readonly string[],
  targetPath: string,
  terminal: ApprovalTerminal,
): boolean {
  if (hasUnfinishedCommandRow(transcriptLines)) return true;
  let pendingSamePath = 0;
  for (let idx = 0; idx < transcriptLines.length; idx += 1) {
    const call = readTranscriptFileCall(transcriptLines, idx);
    if (call === null) continue;
    if (callMatchesTarget(call, targetPath, terminal) && isFileCallUnfinished(transcriptLines, call.endAt)) {
      pendingSamePath += 1;
    }
    idx = call.endAt;
  }
  return pendingSamePath > 1;
}

function verifyToolTarget(
  frame: ParsedApprovalFrame,
  status: TerminalStatus,
  terminal: ApprovalTerminal,
): TargetVerification {
  if (frame.tool !== status.tool) return { ok: false, reason: "mismatch" };
  if (frame.tool === "Bash") {
    const boxCompact = frame.unindentedBashLines.join("\n").replace(/\s+/gu, "");
    const statusCompact = status.target.replace(/\s+/gu, "");
    return boxCompact === statusCompact
      ? { ok: true, bashTarget: status.target }
      : { ok: false, reason: "mismatch" };
  }
  const rawBoxPath = frame.subtitleLines.map((row) => row.trim()).join("");
  const resolvedPath = resolveAgainstCwd(terminal.cwd, rawBoxPath);
  if (resolvedPath === null || resolvedPath !== status.target) {
    return { ok: false, reason: "mismatch" };
  }
  if (frame.fromSubagent) return { ok: false, reason: "subagent" };
  if (hasPendingFileHazard(frame.transcriptLines, resolvedPath, terminal)) {
    return { ok: false, reason: "pending" };
  }
  if (isDisallowedResolvedTarget(resolvedPath, terminal.homeDir)) {
    return { ok: false, reason: "home-path" };
  }
  return { ok: true, bashTarget: null };
}

export function readApprovalBox(screen: string, terminal: ApprovalTerminal): ApprovalBoxReading {
  const status = parseTerminalStatus(terminal);
  if (status === null) return { ok: false, reason: "status" };

  const frame = parseApprovalFrame(stripApprovalDiffPanel(screen));
  if (frame === null) return { ok: false, reason: "unreadable" };

  const verified = verifyToolTarget(frame, status, terminal);
  if (!verified.ok) return verified;

  if (frame.original.includes(HOME_MARKER) || status.target.includes(HOME_MARKER)) {
    return { ok: false, reason: "home-path" };
  }

  const shown = renderShownApprovalBox(frame, verified.bashTarget, terminal.homeDir);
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
