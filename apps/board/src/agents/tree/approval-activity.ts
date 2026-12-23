import {
  parseJson,
  type AgentId,
  type AgentSummary,
  type ApprovalQuestionDetail,
  type PendingQuestion,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { createContext, use, useMemo } from "react";
import { z } from "zod";
import {
  COMMAND_INPUT_KEYS,
  classifyToolCategory,
  isEditToolName,
  parseToolInputObject,
  pickCleanString,
} from "../../conversation/activity/tool-preview.ts";
import { selectEarliestPendingApproval } from "../../questions/question-store.ts";

export interface ResolvedRowActivity {
  readonly text: LocalizedText | null;
  readonly title: LocalizedText | null;
}

type ApprovalToolKind = "command" | "write_file" | "open_url" | "other";

interface ExtractedApprovalFields {
  readonly toolKind: ApprovalToolKind;
  readonly description: string | null;
  readonly filePath: string | null;
  readonly url: string | null;
  readonly command: string | null;
}

const EMPTY_PENDING_APPROVALS: ReadonlyMap<AgentId, PendingQuestion> = new Map();
const DESCRIPTION_KEYS = ["description", "Description"] as const;
const FILE_PATH_KEYS = ["file_path", "TargetFile", "AbsolutePath", "Path", "path", "notebook_path"] as const;
const URL_KEYS = ["url", "Url"] as const;
const OPEN_URL_TOOL_NAMES: ReadonlySet<string> = new Set(["webfetch", "web_fetch"]);

export const PendingApprovalsContext =
  createContext<ReadonlyMap<AgentId, PendingQuestion>>(EMPTY_PENDING_APPROVALS);

export function usePendingApprovalForAgent(agentId: AgentId): PendingQuestion | null {
  return use(PendingApprovalsContext).get(agentId) ?? null;
}

function buildPendingApprovalsByAgent(
  questions: readonly PendingQuestion[],
): ReadonlyMap<AgentId, PendingQuestion> {
  if (questions.length === 0) return EMPTY_PENDING_APPROVALS;
  const agentIds = new Set<AgentId>();
  for (const question of questions) {
    if (question.agentId !== null && question.kind === "approval" && question.approval !== undefined) {
      agentIds.add(question.agentId);
    }
  }
  if (agentIds.size === 0) return EMPTY_PENDING_APPROVALS;
  const byAgent = new Map<AgentId, PendingQuestion>();
  for (const agentId of agentIds) {
    const earliest = selectEarliestPendingApproval(questions, agentId);
    if (earliest !== null) byAgent.set(agentId, earliest);
  }
  return byAgent.size > 0 ? byAgent : EMPTY_PENDING_APPROVALS;
}

export function usePendingApprovalsByAgent(
  questions: readonly PendingQuestion[],
): ReadonlyMap<AgentId, PendingQuestion> {
  return useMemo(() => buildPendingApprovalsByAgent(questions), [questions]);
}

function cleanOptional(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const collapsed = raw.replace(/\s+/gu, " ").trim();
  return collapsed.length > 0 ? collapsed : null;
}

function stripPairedOuterQuotes(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1);
  return value;
}

function cleanUnquotedField(raw: string | null | undefined, stripOuterQuotes: boolean): string | null {
  const cleaned = cleanOptional(raw);
  if (cleaned === null || !stripOuterQuotes) return cleaned;
  return cleanOptional(stripPairedOuterQuotes(cleaned));
}

function classifyApprovalToolKind(toolName: string): ApprovalToolKind {
  const normalized = toolName.trim().toLowerCase();
  if (OPEN_URL_TOOL_NAMES.has(normalized)) return "open_url";
  if (isEditToolName(toolName)) return "write_file";
  return classifyToolCategory(toolName) === "command" ? "command" : "other";
}

function skipJsonWhitespace(text: string, from: number): number {
  let idx = from;
  while (idx < text.length && /\s/u.test(text[idx] ?? "")) idx += 1;
  return idx;
}

function findJsonStringEnd(text: string, quoteIdx: number): number | null {
  let idx = quoteIdx + 1;
  while (idx < text.length) {
    const ch = text[idx];
    if (ch === "\\") idx += 2;
    else if (ch === '"') return idx + 1;
    else idx += 1;
  }
  return null;
}

function decodeJsonStringSlice(text: string, startIdx: number, endIdx: number): string | null {
  try {
    return parseJson(text.slice(startIdx, endIdx), z.string());
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

function skipCompositeJsonValue(text: string, startIdx: number): number | null {
  let depth = 0;
  let idx = startIdx;
  while (idx < text.length) {
    const ch = text[idx];
    if (ch === '"') {
      const nextIdx = findJsonStringEnd(text, idx);
      if (nextIdx === null) return null;
      idx = nextIdx;
    } else if (ch === "{" || ch === "[") {
      depth += 1;
      idx += 1;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
      idx += 1;
      if (depth === 0) return idx;
    } else {
      idx += 1;
    }
  }
  return null;
}

function readTopLevelProperty(text: string, keyQuoteIdx: number, out: Map<string, string>): number | null {
  const keyEnd = findJsonStringEnd(text, keyQuoteIdx);
  if (keyEnd === null) return null;
  const key = decodeJsonStringSlice(text, keyQuoteIdx, keyEnd);
  const colonIdx = skipJsonWhitespace(text, keyEnd);
  if (key === null || text[colonIdx] !== ":") return null;
  const valIdx = skipJsonWhitespace(text, colonIdx + 1);
  if (valIdx >= text.length) return null;
  const first = text[valIdx];
  if (first === '"') {
    const valEnd = findJsonStringEnd(text, valIdx);
    if (valEnd === null) return null;
    const cleaned = cleanOptional(decodeJsonStringSlice(text, valIdx, valEnd));
    if (cleaned !== null && !out.has(key)) out.set(key, cleaned);
    return valEnd;
  }
  if (first === "{" || first === "[") return skipCompositeJsonValue(text, valIdx);
  let idx = valIdx;
  while (idx < text.length && !/[\s,}\]]/u.test(text[idx] ?? "")) idx += 1;
  return idx;
}

function extractTopLevelJsonStrings(raw: string | null): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  if (raw === null) return out;
  const openIdx = skipJsonWhitespace(raw, 0);
  if (raw[openIdx] !== "{") return out;
  let idx = skipJsonWhitespace(raw, openIdx + 1);
  while (idx < raw.length && raw[idx] === '"') {
    const afterVal = readTopLevelProperty(raw, idx, out);
    if (afterVal === null) break;
    const sepIdx = skipJsonWhitespace(raw, afterVal);
    if (raw[sepIdx] !== ",") break;
    idx = skipJsonWhitespace(raw, sepIdx + 1);
  }
  return out;
}

function pickFromMap(fields: ReadonlyMap<string, string>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = fields.get(key);
    if (val !== undefined && val.length > 0) return val;
  }
  return null;
}

function isCommandSummaryFallback(
  rawSummary: string | null,
  cleanSummary: string,
  rawCommand: string | null,
  cleanCommand: string,
): boolean {
  return (
    (rawSummary !== null && rawCommand !== null && rawCommand.startsWith(rawSummary)) ||
    cleanCommand.startsWith(cleanSummary)
  );
}

function extractFromTruncatedApproval(
  question: PendingQuestion,
  approval: ApprovalQuestionDetail,
  toolKind: ApprovalToolKind,
  stripOuterQuotes: boolean,
): ExtractedApprovalFields {
  const topLevel = extractTopLevelJsonStrings(approval.inputPreview);
  const prefixDesc = cleanUnquotedField(pickFromMap(topLevel, DESCRIPTION_KEYS), stripOuterQuotes);
  const command =
    toolKind === "command"
      ? (cleanOptional(approval.command) ?? pickFromMap(topLevel, COMMAND_INPUT_KEYS))
      : null;
  const summary = cleanOptional(approval.summary);
  const hookCommandDesc =
    toolKind === "command" &&
    question.source === "hook" &&
    summary !== null &&
    command !== null &&
    !isCommandSummaryFallback(approval.summary, summary, approval.command, command)
      ? cleanUnquotedField(summary, stripOuterQuotes)
      : null;
  return {
    toolKind,
    description: prefixDesc ?? hookCommandDesc,
    filePath: cleanUnquotedField(pickFromMap(topLevel, FILE_PATH_KEYS), stripOuterQuotes),
    url: cleanUnquotedField(pickFromMap(topLevel, URL_KEYS), stripOuterQuotes),
    command,
  };
}

function extractApprovalFields(
  question: PendingQuestion,
  approval: ApprovalQuestionDetail,
  stripOuterQuotes: boolean,
): ExtractedApprovalFields | null {
  const normalizedTool = approval.toolName.trim().toLowerCase();
  if (question.source === "observed" && (normalizedTool === "permission" || normalizedTool === "question")) {
    return null;
  }
  const toolKind = classifyApprovalToolKind(approval.toolName);
  const fullInput = parseToolInputObject(approval.inputPreview);
  if (fullInput === null) return extractFromTruncatedApproval(question, approval, toolKind, stripOuterQuotes);
  return {
    toolKind,
    description: cleanUnquotedField(pickCleanString(fullInput, DESCRIPTION_KEYS), stripOuterQuotes),
    filePath: cleanUnquotedField(pickCleanString(fullInput, FILE_PATH_KEYS), stripOuterQuotes),
    url: cleanUnquotedField(pickCleanString(fullInput, URL_KEYS), stripOuterQuotes),
    command:
      toolKind === "command"
        ? (cleanOptional(approval.command) ?? pickCleanString(fullInput, COMMAND_INPUT_KEYS))
        : null,
  };
}

function extractFileBaseName(rawPath: string | null): string | null {
  if (rawPath === null) return null;
  const trimmed = rawPath.trim().replace(/[/\\]+$/u, "");
  if (trimmed.length === 0) return null;
  const lastSep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const base = (lastSep >= 0 ? trimmed.slice(lastSep + 1) : trimmed).trim();
  return base.length > 0 ? base : null;
}

function formatCategoryFallbackText(locale: Locale, fields: ExtractedApprovalFields): LocalizedText | null {
  switch (fields.toolKind) {
    case "command":
      return t(locale, "board_approval.run_command");
    case "write_file": {
      const file = extractFileBaseName(fields.filePath);
      return file !== null ? t(locale, "board_approval.write_file_named", { file }) : t(locale, "board_approval.write_file");
    }
    case "open_url":
      return fields.url !== null ? t(locale, "board_approval.open_url_target", { url: fields.url }) : t(locale, "board_approval.open_url");
    case "other":
      return null;
  }
}

function resolveApprovalRowActivity(
  locale: Locale,
  provider: AgentSummary["provider"],
  question: PendingQuestion | null,
): ResolvedRowActivity {
  if (question === null || question.kind !== "approval" || question.approval === undefined) {
    return { text: null, title: null };
  }
  const fields = extractApprovalFields(question, question.approval, provider === "agy");
  if (fields === null) return { text: null, title: null };
  const text =
    fields.description !== null
      ? t(locale, "board.agent_activity", { activity: fields.description })
      : formatCategoryFallbackText(locale, fields);
  if (text === null) return { text: null, title: null };
  const title =
    fields.toolKind === "command" && fields.command !== null
      ? t(locale, "board_approval.title_with_command", { summary: text, command: fields.command })
      : text;
  return { text, title };
}

export function resolveRowActivity(
  locale: Locale,
  agent: AgentSummary,
  pendingApproval: PendingQuestion | null,
): ResolvedRowActivity {
  if (agent.status === "waiting" && agent.waitingKind === "approval") {
    return resolveApprovalRowActivity(locale, agent.provider, pendingApproval);
  }
  if (agent.activity === null || agent.activity.length === 0) return { text: null, title: null };
  const text = t(locale, "board.agent_activity", { activity: agent.activity });
  return { text, title: text };
}
