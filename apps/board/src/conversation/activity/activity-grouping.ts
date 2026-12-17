import {
  parseJson,
  type AgentSummary,
  type ConversationBlock,
  type ToolCallBlock,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { z } from "zod";
import { MS_PER_MINUTE, formatOfflineDuration } from "../../shared/store/duration.ts";

export type TraceToolCategory = "command" | "read" | "search" | "list" | "other";
export type NonToolConversationBlock = Exclude<ConversationBlock, ToolCallBlock>;

export type GroupedConversationItem =
  | { readonly kind: "single_block"; readonly slotId: string; readonly block: NonToolConversationBlock }
  | { readonly kind: "activity_group"; readonly slotId: string; readonly blocks: readonly ToolCallBlock[] }
  | { readonly kind: "diff_group"; readonly slotId: string; readonly blocks: readonly ToolCallBlock[] };

export interface GroupedConversationStream {
  readonly items: readonly GroupedConversationItem[];
  readonly trailingRunningTool: ToolCallBlock | null;
}

export interface LiveActivityDescriptor {
  readonly verb: LocalizedText;
  readonly detail: string | null;
  readonly elapsed: LocalizedText;
}

const COMMAND_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash", "run_command", "execute_bash", "execute_command", "shell", "terminal", "cmd",
]);
const READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read", "read_file", "view_file", "notebookread",
]);
const SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set([
  "grep", "glob", "grep_search", "find_by_name", "search", "find", "websearch", "webfetch",
]);
const LIST_TOOL_NAMES: ReadonlySet<string> = new Set(["ls", "list_dir", "list_directory"]);
const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "edit", "multiedit", "write", "write_to_file", "edit_file",
  "replace_file_content", "multi_replace_file_content", "str_replace_editor", "notebookedit",
]);

const DEFAULT_MIDDLE_TRUNCATE_MAX = 56;
const MS_PER_SECOND = 1_000;
const ToolInputObjectSchema = z.record(z.string(), z.unknown());
const COMMAND_INPUT_KEYS = ["command", "CommandLine"] as const;
const SEARCH_TERM_KEYS = ["pattern", "Pattern", "query", "Query"] as const;
const SEARCH_SCOPE_KEYS = [
  "path", "Path", "SearchPath", "SearchDirectory", "DirectoryPath",
  "file_path", "AbsolutePath", "glob", "include",
] as const;
const DETAIL_FALLBACK_KEYS = [
  "file_path", "AbsolutePath", "Path", "TargetFile", "notebook_path",
  "DirectoryPath", "SearchPath", "SearchDirectory", "path", "url", "description",
] as const;

export function classifyToolCategory(toolName: string): TraceToolCategory {
  const key = toolName.trim().toLowerCase();
  if (COMMAND_TOOL_NAMES.has(key)) return "command";
  if (READ_TOOL_NAMES.has(key)) return "read";
  if (SEARCH_TOOL_NAMES.has(key)) return "search";
  if (LIST_TOOL_NAMES.has(key)) return "list";
  return "other";
}

function isEditToolName(toolName: string): boolean {
  return EDIT_TOOL_NAMES.has(toolName.trim().toLowerCase());
}

function stripTrailingRunningTools(
  blocks: readonly ConversationBlock[],
  absorb: boolean,
): { readonly end: number; readonly trailingRunningTool: ToolCallBlock | null } {
  if (!absorb) return { end: blocks.length, trailingRunningTool: null };
  let end = blocks.length;
  let trailingRunningTool: ToolCallBlock | null = null;
  while (end > 0) {
    const candidate = blocks[end - 1];
    if (candidate?.kind !== "tool_call" || candidate.status !== "running") break;
    trailingRunningTool ??= candidate;
    end -= 1;
  }
  return { end, trailingRunningTool };
}

export function groupConversationBlocks(
  blocks: readonly ConversationBlock[],
  options?: { readonly absorbTrailingRunningTools?: boolean },
): GroupedConversationStream {
  const { end, trailingRunningTool } = stripTrailingRunningTools(
    blocks,
    options?.absorbTrailingRunningTools === true,
  );
  const items: GroupedConversationItem[] = [];
  let pendingKind: "activity_group" | "diff_group" | null = null;
  let pendingTools: ToolCallBlock[] = [];

  const flushPending = (): void => {
    const first = pendingTools[0];
    if (pendingKind !== null && first !== undefined) {
      items.push({ kind: pendingKind, slotId: first.id, blocks: pendingTools });
    }
    pendingKind = null;
    pendingTools = [];
  };

  for (let i = 0; i < end; i += 1) {
    const block = blocks[i];
    if (block === undefined) continue;
    if (block.kind !== "tool_call") {
      flushPending();
      items.push({ kind: "single_block", slotId: block.id, block });
      continue;
    }
    const targetKind = block.fileDiff !== null ? "diff_group" : "activity_group";
    if (pendingKind !== null && pendingKind !== targetKind) flushPending();
    pendingKind = targetKind;
    pendingTools.push(block);
  }
  flushPending();

  return { items, trailingRunningTool };
}

function formatSingleOtherToolLabel(locale: Locale, block: ToolCallBlock): LocalizedText {
  const summary = block.summary?.trim() ?? "";
  if (summary.length === 0) return t(locale, "conversation.raw_text", { text: block.toolName });
  if (summary.startsWith(block.toolName)) return t(locale, "conversation.raw_text", { text: summary });
  return t(locale, "conversation.trace_single_tool_with_summary", { name: block.toolName, summary });
}

export function formatTraceGroupLabel(
  locale: Locale,
  blocks: readonly ToolCallBlock[],
): LocalizedText {
  const only = blocks.length === 1 ? blocks[0] : undefined;
  if (only !== undefined && classifyToolCategory(only.toolName) === "other") {
    return formatSingleOtherToolLabel(locale, only);
  }

  const counts: Record<TraceToolCategory, number> = { command: 0, read: 0, search: 0, list: 0, other: 0 };
  for (const block of blocks) counts[classifyToolCategory(block.toolName)] += 1;

  const parts: LocalizedText[] = [];
  if (counts.command > 0) parts.push(t(locale, "conversation.trace_ran_commands", { count: counts.command }));
  if (counts.read > 0) parts.push(t(locale, "conversation.trace_read_files", { count: counts.read }));
  if (counts.search > 0) parts.push(t(locale, "conversation.trace_searched", { count: counts.search }));
  if (counts.list > 0) parts.push(t(locale, "conversation.trace_listed_dirs", { count: counts.list }));
  if (counts.other > 0) parts.push(t(locale, "conversation.trace_other_tools", { count: counts.other }));

  const first = parts[0];
  if (first === undefined) return t(locale, "conversation.trace_other_tools", { count: blocks.length });
  const sep = t(locale, "conversation.trace_join_separator");
  let acc = first;
  for (let i = 1; i < parts.length; i += 1) {
    const next = parts[i];
    if (next !== undefined) acc = t(locale, "conversation.trace_pair", { left: acc, sep, right: next });
  }
  return acc;
}

function parseToolInputObject(raw: string | null): Readonly<Record<string, unknown>> | null {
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

function pickCleanString(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string") {
      const clean = val.replace(/\s+/gu, " ").trim();
      if (clean.length > 0) return clean;
    }
  }
  return null;
}

function resolveNonCommandDetail(block: ToolCallBlock): string {
  const inputObj = parseToolInputObject(block.inputPreview);
  if (inputObj !== null) {
    const searchTerm = pickCleanString(inputObj, SEARCH_TERM_KEYS);
    if (searchTerm !== null) {
      const scope =
        pickCleanString(inputObj, SEARCH_SCOPE_KEYS) ??
        (block.summary !== null ? block.summary.replace(/\s+/gu, " ").trim() : "");
      return scope.length > 0 && scope !== searchTerm
        ? `${searchTerm} · ${scope}`
        : searchTerm;
    }
  }
  const summary = block.summary !== null ? block.summary.replace(/\s+/gu, " ").trim() : "";
  if (summary.length > 0) return summary;
  if (inputObj !== null) {
    const extracted = pickCleanString(inputObj, DETAIL_FALLBACK_KEYS);
    if (extracted !== null) return extracted;
  }
  return (block.inputPreview ?? "").replace(/\s+/gu, " ").trim();
}

export function splitToolRowPreview(block: ToolCallBlock): {
  readonly primary: string;
  readonly secondary: string | null;
} {
  if (classifyToolCategory(block.toolName) === "command") {
    const inputObj = parseToolInputObject(block.inputPreview);
    const inputCmd = inputObj !== null ? pickCleanString(inputObj, COMMAND_INPUT_KEYS) : null;
    const raw = (block.summary ?? inputCmd ?? block.inputPreview ?? block.toolName)
      .replace(/\s+/gu, " ")
      .trim();
    const spaceIdx = raw.indexOf(" ");
    if (spaceIdx <= 0) return { primary: raw, secondary: null };
    const rest = raw.slice(spaceIdx + 1).trim();
    return { primary: raw.slice(0, spaceIdx), secondary: rest.length > 0 ? rest : null };
  }
  const detail = resolveNonCommandDetail(block);
  return { primary: block.toolName, secondary: detail.length > 0 ? detail : null };
}

export function truncateMiddleText(
  raw: string,
  maxChars: number = DEFAULT_MIDDLE_TRUNCATE_MAX,
): string {
  const clean = raw.replace(/\s+/gu, " ").trim();
  if (clean.length <= maxChars) return clean;
  const budget = Math.max(12, maxChars - 1);
  const headLen = Math.ceil(budget * 0.58);
  const tailLen = Math.max(4, budget - headLen);
  return `${clean.slice(0, headLen).trimEnd()}…${clean.slice(clean.length - tailLen).trimStart()}`;
}

export function formatLiveElapsedDuration(
  locale: Locale,
  sinceIso: string | null | undefined,
  nowMs: number,
): LocalizedText {
  const sinceMs = sinceIso !== null && sinceIso !== undefined ? Date.parse(sinceIso) : Number.NaN;
  if (!Number.isFinite(sinceMs)) return t(locale, "conversation.live_duration_seconds", { count: 0 });
  const elapsedMs = Math.max(0, nowMs - sinceMs);
  if (elapsedMs < MS_PER_MINUTE) {
    return t(locale, "conversation.live_duration_seconds", { count: Math.floor(elapsedMs / MS_PER_SECOND) });
  }
  return formatOfflineDuration(locale, sinceMs, nowMs);
}

function resolveRunningToolVerb(locale: Locale, tool: ToolCallBlock): LocalizedText {
  if (tool.fileDiff !== null || isEditToolName(tool.toolName)) {
    return t(locale, "conversation.live_editing_file");
  }
  switch (classifyToolCategory(tool.toolName)) {
    case "command":
      return t(locale, "conversation.live_running_command");
    case "read":
      return t(locale, "conversation.live_reading_file");
    case "search":
      return t(locale, "conversation.live_searching");
    case "list":
      return t(locale, "conversation.live_listing_dir");
    case "other":
      return t(locale, "conversation.live_processing");
  }
}

function resolveRunningToolDetail(tool: ToolCallBlock, fallback: string | null): string | null {
  if (tool.fileDiff !== null) return tool.fileDiff.path;
  if (classifyToolCategory(tool.toolName) === "command") {
    const inputObj = parseToolInputObject(tool.inputPreview);
    const inputCmd = inputObj !== null ? pickCleanString(inputObj, COMMAND_INPUT_KEYS) : null;
    return tool.summary ?? inputCmd ?? fallback;
  }
  const detail = resolveNonCommandDetail(tool);
  return detail.length > 0 ? detail : fallback;
}

export function resolveLiveActivity(params: {
  readonly locale: Locale;
  readonly agent: AgentSummary | null;
  readonly viewingPreviousSession: boolean;
  readonly trailingRunningTool: ToolCallBlock | null;
  readonly nowMs: number;
}): LiveActivityDescriptor | null {
  const { locale, agent, viewingPreviousSession, trailingRunningTool, nowMs } = params;
  if (viewingPreviousSession || agent === null || agent.status !== "working") return null;
  const verb =
    trailingRunningTool !== null
      ? resolveRunningToolVerb(locale, trailingRunningTool)
      : t(locale, "conversation.live_processing");
  const rawDetail =
    trailingRunningTool !== null
      ? resolveRunningToolDetail(trailingRunningTool, agent.activity)
      : agent.activity;
  const sinceIso =
    trailingRunningTool !== null
      ? (trailingRunningTool.timestamp ?? agent.statusSince)
      : agent.statusSince;
  const trimmedDetail = rawDetail !== null ? rawDetail.trim() : "";
  return {
    verb,
    detail: trimmedDetail.length > 0 ? truncateMiddleText(trimmedDetail) : null,
    elapsed: formatLiveElapsedDuration(locale, sinceIso, nowMs),
  };
}
