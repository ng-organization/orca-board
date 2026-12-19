import { parseJson, type ApprovalQuestionDetail } from "@orca-board/contract";
import { z } from "zod";

const APPROVAL_CONFIRM_LINE_RE =
  /^(?:do you want to proceed|would you like to proceed|do you want to (?:run|execute|allow) this(?: command)?|run this command|proceed)\??$/iu;
const GENERIC_COMMAND_HEADER_RE = /^(?:bash|shell|run|terminal)?\s*command\s*:?$/iu;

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

function matchesApprovalTargetText(
  aboveLines: readonly string[],
  expectedTarget: string,
): boolean {
  const aboveCollapsed = aboveLines.join(" ").replace(/\s+/gu, " ").trim();
  const expectedCollapsed = expectedTarget.replace(/\s+/gu, " ").trim();
  if (expectedCollapsed.length === 0) return false;
  if (aboveCollapsed.includes(expectedCollapsed)) return true;
  const aboveCompact = aboveLines.join("").replace(/\s+/gu, "");
  const expectedCompact = expectedTarget.replace(/\s+/gu, "");
  return expectedCompact.length >= 4 && aboveCompact.includes(expectedCompact);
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
    return matchesExactCommandLines(aboveLines, detail, detail.command);
  }
  const target = extractNonCommandApprovalTarget(detail);
  if (target === null) return false;
  const joined = aboveLines.join(" ").toLowerCase();
  return joined.includes(detail.toolName.toLowerCase()) && matchesApprovalTargetText(aboveLines, target);
}
