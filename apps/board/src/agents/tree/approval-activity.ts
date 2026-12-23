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
  classifyToolCategory,
  isEditToolName,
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
const ToolInputObjectSchema = z.record(z.string(), z.unknown());
const FILE_PATH_KEYS = ["file_path", "TargetFile", "AbsolutePath", "Path", "notebook_path"] as const;
const COMMAND_KEYS = ["command", "CommandLine"] as const;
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

function classifyApprovalToolKind(toolName: string): ApprovalToolKind {
  const normalized = toolName.trim().toLowerCase();
  if (OPEN_URL_TOOL_NAMES.has(normalized)) return "open_url";
  if (isEditToolName(toolName)) return "write_file";
  if (classifyToolCategory(toolName) === "command") return "command";
  return "other";
}

function tryParseFullInput(raw: string | null): Readonly<Record<string, unknown>> | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return parseJson(trimmed, ToolInputObjectSchema);
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

function readCleanField(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") {
      const cleaned = cleanOptional(value);
      if (cleaned !== null) return cleaned;
    }
  }
  return null;
}

function extractJsonStringFieldFromPrefix(
  raw: string | null,
  keys: readonly string[],
): string | null {
  if (raw === null) return null;
  for (const key of keys) {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const pattern = new RegExp(`"${escapedKey}"\\s*:\\s*("(?:\\\\.|[^"\\\\])*")`, "u");
    const literal = pattern.exec(raw)?.[1];
    if (literal === undefined) continue;
    try {
      const cleaned = cleanOptional(parseJson(literal, z.string()));
      if (cleaned !== null) return cleaned;
    } catch (err: unknown) {
      if (!(err instanceof Error)) throw err;
    }
  }
  return null;
}

function looksLikeHttpUrl(value: string): boolean {
  return /^https?:\/\/\S+$/iu.test(value);
}

function looksLikeFilePath(value: string): boolean {
  if (looksLikeHttpUrl(value)) return false;
  if (/^(?:\/|~\/|\.\.?\/|[A-Za-z]:[/\\])/u.test(value)) return true;
  if (/\s/u.test(value)) return false;
  return value.includes("/") || value.includes("\\") || /^[^/\\]+\.[A-Za-z0-9]{1,12}$/u.test(value);
}

function matchesOrTruncates(summary: string, candidate: string | null): boolean {
  return candidate !== null && (summary === candidate || candidate.startsWith(summary));
}

function extractFromTruncatedApproval(
  question: PendingQuestion,
  approval: ApprovalQuestionDetail,
  toolKind: ApprovalToolKind,
): ExtractedApprovalFields {
  const prefixDesc = extractJsonStringFieldFromPrefix(approval.inputPreview, ["description"]);
  const prefixFile = extractJsonStringFieldFromPrefix(approval.inputPreview, FILE_PATH_KEYS);
  const prefixUrl = extractJsonStringFieldFromPrefix(approval.inputPreview, ["url"]);
  const command =
    cleanOptional(approval.command) ??
    extractJsonStringFieldFromPrefix(approval.inputPreview, COMMAND_KEYS);
  const summary = cleanOptional(approval.summary);
  const filePath =
    prefixFile ??
    (toolKind === "write_file" && summary !== null && looksLikeFilePath(summary) ? summary : null);
  const url =
    prefixUrl ??
    (toolKind === "open_url" && summary !== null && looksLikeHttpUrl(summary) ? summary : null);
  const isFallbackSummary =
    summary === null ||
    matchesOrTruncates(summary, command) ||
    matchesOrTruncates(summary, filePath) ||
    matchesOrTruncates(summary, url);
  const description =
    prefixDesc ?? (!isFallbackSummary && question.source === "hook" ? summary : null);
  return { toolKind, description, filePath, url, command };
}

function extractApprovalFields(
  question: PendingQuestion,
  approval: ApprovalQuestionDetail,
): ExtractedApprovalFields | null {
  const normalizedTool = approval.toolName.trim().toLowerCase();
  if (question.source === "observed" && (normalizedTool === "permission" || normalizedTool === "question")) {
    return null;
  }
  const toolKind = classifyApprovalToolKind(approval.toolName);
  const fullInput = tryParseFullInput(approval.inputPreview);
  if (fullInput === null) {
    return extractFromTruncatedApproval(question, approval, toolKind);
  }
  return {
    toolKind,
    description: readCleanField(fullInput, ["description"]),
    filePath: readCleanField(fullInput, FILE_PATH_KEYS),
    url: readCleanField(fullInput, ["url"]),
    command: cleanOptional(approval.command) ?? readCleanField(fullInput, COMMAND_KEYS),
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

function formatCategoryFallbackText(
  locale: Locale,
  fields: ExtractedApprovalFields,
): LocalizedText | null {
  switch (fields.toolKind) {
    case "command":
      return t(locale, "board_approval.run_command");
    case "write_file": {
      const file = extractFileBaseName(fields.filePath);
      return file !== null
        ? t(locale, "board_approval.write_file_named", { file })
        : t(locale, "board_approval.write_file");
    }
    case "open_url":
      return fields.url !== null
        ? t(locale, "board_approval.open_url_target", { url: fields.url })
        : t(locale, "board_approval.open_url");
    case "other":
      return null;
  }
}

function resolveApprovalRowActivity(
  locale: Locale,
  question: PendingQuestion | null,
): ResolvedRowActivity {
  if (question === null || question.kind !== "approval" || question.approval === undefined) {
    return { text: null, title: null };
  }
  const fields = extractApprovalFields(question, question.approval);
  if (fields === null) return { text: null, title: null };
  const text =
    fields.description !== null
      ? t(locale, "board.agent_activity", { activity: fields.description })
      : formatCategoryFallbackText(locale, fields);
  if (text === null) return { text: null, title: null };
  const title =
    fields.command !== null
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
    return resolveApprovalRowActivity(locale, pendingApproval);
  }
  if (agent.activity === null || agent.activity.length === 0) {
    return { text: null, title: null };
  }
  const text = t(locale, "board.agent_activity", { activity: agent.activity });
  return { text, title: text };
}
