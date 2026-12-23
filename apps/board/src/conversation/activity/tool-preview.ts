import { parseJson, type ToolCallBlock } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { z } from "zod";

export type TraceToolCategory = "command" | "read" | "search" | "list" | "other";

const COMMAND_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash", "run_command", "execute_bash", "execute_command", "shell", "terminal", "cmd",
]);
const READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read", "read_file", "view_file", "notebookread",
]);
const CONTENT_SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set([
  "grep", "grep_search", "search", "websearch", "webfetch",
]);
const FIND_FILE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "glob", "find_by_name", "find",
]);
const LIST_TOOL_NAMES: ReadonlySet<string> = new Set(["ls", "list_dir", "list_directory"]);
const EDIT_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "edit", "multiedit", "edit_file",
  "replace_file_content", "multi_replace_file_content", "str_replace_editor", "notebookedit",
]);
const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(["write", "write_file", "write_to_file"]);

const DEFAULT_MIDDLE_TRUNCATE_MAX = 56;
const ToolInputObjectSchema = z.record(z.string(), z.unknown());
export const COMMAND_INPUT_KEYS = ["command", "CommandLine"] as const;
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
  if (CONTENT_SEARCH_TOOL_NAMES.has(key) || FIND_FILE_TOOL_NAMES.has(key)) return "search";
  if (LIST_TOOL_NAMES.has(key)) return "list";
  return "other";
}

export function isEditToolName(toolName: string): boolean {
  const key = toolName.trim().toLowerCase();
  return EDIT_ONLY_TOOL_NAMES.has(key) || WRITE_TOOL_NAMES.has(key);
}

export function formatToolActionLabel(locale: Locale, toolName: string): LocalizedText {
  const key = toolName.trim().toLowerCase();
  if (COMMAND_TOOL_NAMES.has(key)) return t(locale, "conversation.tool_action_command");
  if (READ_TOOL_NAMES.has(key)) return t(locale, "conversation.tool_action_read");
  if (CONTENT_SEARCH_TOOL_NAMES.has(key)) return t(locale, "conversation.tool_action_search");
  if (FIND_FILE_TOOL_NAMES.has(key) || LIST_TOOL_NAMES.has(key)) {
    return t(locale, "conversation.tool_action_find");
  }
  if (EDIT_ONLY_TOOL_NAMES.has(key)) return t(locale, "conversation.tool_action_edit");
  if (WRITE_TOOL_NAMES.has(key)) return t(locale, "conversation.tool_action_write");
  return t(locale, "conversation.raw_text", { text: toolName });
}

function cleanSingleLine(raw: string | null | undefined): string {
  return raw !== null && raw !== undefined ? raw.replace(/\s+/gu, " ").trim() : "";
}

function stripLeadingToolName(raw: string, toolName: string): string {
  const clean = cleanSingleLine(raw);
  const prefix = toolName.trim();
  if (clean.length === 0 || prefix.length === 0) return clean;
  if (clean.toLowerCase() === prefix.toLowerCase()) return "";
  if (!clean.toLowerCase().startsWith(prefix.toLowerCase())) return clean;
  const rest = clean.slice(prefix.length);
  return /^[\s:·]/u.test(rest) ? rest.replace(/^[\s:·]+/u, "").trim() : clean;
}

export function parseToolInputObject(raw: string | null): Readonly<Record<string, unknown>> | null {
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

export function pickCleanString(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string") {
      const clean = cleanSingleLine(val);
      if (clean.length > 0) return clean;
    }
  }
  return null;
}

export function resolveCommandText(block: ToolCallBlock): string | null {
  const summary = cleanSingleLine(block.summary);
  const trimmedTool = block.toolName.trim();
  if (summary.length > 0 && summary !== trimmedTool) return summary;
  const inputObj = parseToolInputObject(block.inputPreview);
  if (inputObj !== null) return pickCleanString(inputObj, COMMAND_INPUT_KEYS);
  const rawInput = cleanSingleLine(block.inputPreview);
  return rawInput.length > 0 && rawInput !== trimmedTool ? rawInput : null;
}

function resolveSearchDetail(
  inputObj: Readonly<Record<string, unknown>>,
  block: ToolCallBlock,
): string | null {
  const searchTerm = pickCleanString(inputObj, SEARCH_TERM_KEYS);
  if (searchTerm === null) return null;
  const scope =
    pickCleanString(inputObj, SEARCH_SCOPE_KEYS) ??
    stripLeadingToolName(block.summary ?? "", block.toolName);
  return scope.length > 0 && scope !== searchTerm ? `${searchTerm} · ${scope}` : searchTerm;
}

export function resolveNonCommandDetail(block: ToolCallBlock): string {
  const inputObj = parseToolInputObject(block.inputPreview);
  if (inputObj !== null) {
    const searchDetail = resolveSearchDetail(inputObj, block);
    if (searchDetail !== null) return searchDetail;
  }
  const summary = stripLeadingToolName(block.summary ?? "", block.toolName);
  if (summary.length > 0) return summary;
  const diffPath = cleanSingleLine(block.fileDiff?.path);
  if (diffPath.length > 0) return diffPath;
  if (inputObj !== null) return pickCleanString(inputObj, DETAIL_FALLBACK_KEYS) ?? "";
  return stripLeadingToolName(block.inputPreview ?? "", block.toolName);
}

function formatSingleOtherToolLabel(locale: Locale, block: ToolCallBlock): LocalizedText {
  const name = formatToolActionLabel(locale, block.toolName);
  const detail = resolveNonCommandDetail(block);
  if (detail.length === 0) return name;
  return t(locale, "conversation.trace_single_tool_with_summary", { name, summary: detail });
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

export function splitToolRowPreview(
  locale: Locale,
  block: ToolCallBlock,
): { readonly primary: LocalizedText; readonly secondary: string | null } {
  if (classifyToolCategory(block.toolName) === "command") {
    const rawCmd = resolveCommandText(block);
    if (rawCmd === null) {
      return { primary: formatToolActionLabel(locale, block.toolName), secondary: null };
    }
    const spaceIdx = rawCmd.indexOf(" ");
    if (spaceIdx <= 0) {
      return { primary: t(locale, "conversation.raw_text", { text: rawCmd }), secondary: null };
    }
    const rest = rawCmd.slice(spaceIdx + 1).trim();
    return {
      primary: t(locale, "conversation.raw_text", { text: rawCmd.slice(0, spaceIdx) }),
      secondary: rest.length > 0 ? rest : null,
    };
  }
  const detail = resolveNonCommandDetail(block);
  return {
    primary: formatToolActionLabel(locale, block.toolName),
    secondary: detail.length > 0 ? detail : null,
  };
}

export function truncateMiddleText(
  raw: string,
  maxChars: number = DEFAULT_MIDDLE_TRUNCATE_MAX,
): string {
  const clean = cleanSingleLine(raw);
  if (clean.length <= maxChars) return clean;
  const budget = Math.max(12, maxChars - 1);
  const headLen = Math.ceil(budget * 0.58);
  const tailLen = Math.max(4, budget - headLen);
  return `${clean.slice(0, headLen).trimEnd()}…${clean.slice(clean.length - tailLen).trimStart()}`;
}
