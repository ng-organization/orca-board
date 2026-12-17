import type {
  AgentSummary,
  ConversationBlock,
  ToolCallBlock,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { MS_PER_MINUTE, formatOfflineDuration } from "../../shared/store/duration.ts";
import {
  classifyToolCategory,
  isEditToolName,
  resolveCommandText,
  resolveNonCommandDetail,
  truncateMiddleText,
} from "./tool-preview.ts";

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

const MS_PER_SECOND = 1_000;

function isSucceededDiffBlock(block: ToolCallBlock): boolean {
  return block.fileDiff !== null && block.status === "succeeded";
}

function findAbsorbedTrailingRunningTool(
  blocks: readonly ConversationBlock[],
  absorb: boolean,
): { readonly absorbedIndex: number; readonly trailingRunningTool: ToolCallBlock | null } {
  if (!absorb) return { absorbedIndex: -1, trailingRunningTool: null };
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const candidate = blocks[i];
    if (candidate === undefined) continue;
    if (candidate.kind !== "tool_call") break;
    if (candidate.status === "running") {
      return { absorbedIndex: i, trailingRunningTool: candidate };
    }
  }
  return { absorbedIndex: -1, trailingRunningTool: null };
}

export function groupConversationBlocks(
  blocks: readonly ConversationBlock[],
  options?: { readonly absorbTrailingRunningTools?: boolean },
): GroupedConversationStream {
  const { absorbedIndex, trailingRunningTool } = findAbsorbedTrailingRunningTool(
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

  for (let i = 0; i < blocks.length; i += 1) {
    if (i === absorbedIndex) continue;
    const block = blocks[i];
    if (block === undefined) continue;
    if (block.kind !== "tool_call") {
      flushPending();
      items.push({ kind: "single_block", slotId: block.id, block });
      continue;
    }
    const targetKind = isSucceededDiffBlock(block) ? "diff_group" : "activity_group";
    if (pendingKind !== null && pendingKind !== targetKind) flushPending();
    pendingKind = targetKind;
    pendingTools.push(block);
  }
  flushPending();

  return { items, trailingRunningTool };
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
    return resolveCommandText(tool) ?? fallback;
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
