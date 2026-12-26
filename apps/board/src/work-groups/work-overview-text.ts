import type { ContractOutputs } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { formatGithubErrorLabel } from "../gh/ci/ci-labels.ts";
import { MS_PER_MINUTE, formatStatusDuration } from "../shared/store/duration.ts";

export type WorkOverview = ContractOutputs["workGroups"]["overview"];
export type BlockKey = Exclude<keyof WorkOverview, "generatedAt" | "githubRefreshSeconds">;
export type OverviewItem<Key extends BlockKey> = Extract<WorkOverview[Key], { status: "ok" }>["items"][number];
export type IssueRef = OverviewItem<"queued">["issue"];
export type Progress = NonNullable<OverviewItem<"inProgress">["progress"]>;
type Gap = WorkOverview[BlockKey]["gaps"][number];

export const issueKey = ({ projectId, number }: IssueRef): string => `${projectId}#${String(number)}`;

export function formatBlockName(locale: Locale, key: BlockKey): LocalizedText {
  switch (key) {
    case "waiting": return t(locale, "work_overview.waiting");
    case "inProgress": return t(locale, "work_overview.in_progress");
    case "queued": return t(locale, "work_overview.queued");
    case "justMerged": return t(locale, "work_overview.just_merged");
  }
}

export function formatEmptyBlock(locale: Locale, key: BlockKey): LocalizedText {
  switch (key) {
    case "waiting": return t(locale, "work_overview.waiting_empty");
    case "inProgress": return t(locale, "work_overview.in_progress_empty");
    case "queued": return t(locale, "work_overview.queued_empty");
    case "justMerged": return t(locale, "work_overview.just_merged_empty");
  }
}

/** Whether the block was read, but something may be missing from its items. */
export const isPartial = (block: WorkOverview[BlockKey]): boolean =>
  block.status === "ok" && (block.gaps.length > 0 || block.unrecordedCount > 0);

export function formatBlockCount(locale: Locale, block: WorkOverview[BlockKey]): LocalizedText {
  if (block.status === "unavailable") return t(locale, "quota.account_unavailable");
  const count = block.items.length;
  return isPartial(block) ? t(locale, "work_overview.at_least", { value: count }) : t(locale, "work_overview.count", { count });
}

export function formatStage(locale: Locale, stage: Progress["stage"]): LocalizedText {
  switch (stage) {
    case "breakdown": return t(locale, "work_overview.stage_breakdown");
    case "write_tests": return t(locale, "work_overview.stage_write_tests");
    case "coding": return t(locale, "work_overview.stage_coding");
    case "awaiting_review": return t(locale, "work_overview.stage_awaiting_review");
    case "reviewing": return t(locale, "work_overview.stage_reviewing");
    case "awaiting_judge": return t(locale, "work_overview.stage_awaiting_judge");
    case "judging": return t(locale, "work_overview.stage_judging");
    case "awaiting_merge": return t(locale, "work_overview.stage_awaiting_merge");
    case "merging": return t(locale, "work_overview.stage_merging");
    case "ejected": return t(locale, "work_overview.stage_ejected");
    case "pr_closed": return t(locale, "work_overview.stage_pr_closed");
  }
}

export function formatStageDuration(locale: Locale, { since, precision }: Progress, nowMs: number): LocalizedText {
  if (since === null || precision === "unknown") return t(locale, "work_overview.duration_unknown");
  if (precision === "exact") return formatStatusDuration(locale, since, nowMs);
  // A lower bound under a minute says nothing about how long it has been.
  if (nowMs - Date.parse(since) < MS_PER_MINUTE) return t(locale, "work_overview.duration_unknown");
  return t(locale, "work_overview.at_least", { value: formatStatusDuration(locale, since, nowMs) });
}

export function formatWaitingFor(locale: Locale, waitingFor: OverviewItem<"queued">["waitingFor"]): LocalizedText {
  return waitingFor.type === "unknown"
    ? t(locale, "work_overview.waits_for_unknown")
    : t(locale, "work_overview.waits_for_issue", { number: waitingFor.number });
}

function formatGapReason(locale: Locale, gap: Gap): string {
  switch (gap.source) {
    case "journal": return t(locale, "work_overview.reason_journal");
    case "inbox": return t(locale, "work_overview.reason_inbox");
    case "terminals": return t(locale, "work_overview.reason_terminals");
    case "github":
      return gap.githubReason === "timeout" || gap.githubReason === "failed"
        ? t(locale, "work_overview.reason_github")
        : formatGithubErrorLabel(locale, gap.githubReason).replace(/[。.]$/u, "");
  }
}

function formatGap(locale: Locale, key: BlockKey, gap: Gap): LocalizedText {
  const reason = formatGapReason(locale, gap);
  switch (`${key}/${gap.source}` as const) {
    case "waiting/github": return t(locale, "work_overview.gap_waiting_github", { reason });
    case "waiting/inbox": return t(locale, "work_overview.gap_waiting_inbox", { reason });
    case "waiting/terminals": return t(locale, "work_overview.gap_waiting_terminals", { reason });
    case "inProgress/github":
    case "queued/github": return t(locale, "work_overview.gap_parent_github", { reason });
    case "inProgress/terminals": return t(locale, "work_overview.gap_in_progress_terminals");
    case "inProgress/journal": return t(locale, "work_overview.gap_in_progress_journal");
    case "queued/journal": return t(locale, "work_overview.gap_queued_journal");
    case "queued/terminals": return t(locale, "work_overview.gap_queued_terminals");
    case "justMerged/journal": return t(locale, "work_overview.gap_just_merged_journal");
    case "waiting/journal":
    case "inProgress/inbox":
    case "queued/inbox":
    case "justMerged/github":
    case "justMerged/inbox":
    case "justMerged/terminals": return t(locale, "work_overview.gap_other", { reason });
  }
}

/** What a block with some sources missing says above its rows, each sentence once. */
export function formatGaps(locale: Locale, key: BlockKey, gaps: readonly Gap[]): readonly LocalizedText[] {
  return [...new Set(gaps.map((gap) => formatGap(locale, key, gap)))];
}

/** What a block that could not be read at all says, with every reason once. */
export function formatUnavailable(locale: Locale, gaps: readonly Gap[]): LocalizedText {
  const separator = ` ${t(locale, "conversation.header_meta_separator")} `;
  const reasons = [...new Set(gaps.map((gap) => formatGapReason(locale, gap)))].join(separator);
  return t(locale, "work_overview.unavailable", { reasons });
}
