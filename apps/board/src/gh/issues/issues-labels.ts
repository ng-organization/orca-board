import type {
  AgentStatus,
  AgentSummary,
  IssueGroupKey,
  IssueSummary,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import {
  formatAgentStatusLabel,
  formatBoardApiError,
  formatNonWaitingAgentStatusLabel,
} from "../../agents/state/labels.ts";
import { formatCiTextValue, formatGithubErrorLabel } from "../ci/ci-labels.ts";
import type { IssuesFetchFailure } from "./use-issues-list.ts";

export const ISSUES_ACTION_BUTTON_CLASS =
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-border-subtle bg-bg-raised px-3 py-1.5 text-caption leading-tight font-medium whitespace-nowrap text-text-primary no-underline transition-colors hover:border-border-strong hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50";

/** Maps one of the five fixed issue progress buckets to its localized heading label. */
export function formatIssueGroupLabel(
  locale: Locale,
  groupKey: IssueGroupKey,
): LocalizedText {
  switch (groupKey) {
    case "waiting_on_owner":
      return t(locale, "board.issues_group_waiting_on_owner");
    case "in_progress":
      return t(locale, "board.issues_group_in_progress");
    case "pr_open":
      return t(locale, "board.issues_group_pr_open");
    case "not_started":
      return t(locale, "board.issues_group_not_started");
    case "recently_closed":
      return t(locale, "board.issues_group_recently_closed");
  }
}

/** Formats the item count badge shown next to an issue group heading. */
export function formatIssueGroupCount(
  locale: Locale,
  count: number,
): LocalizedText {
  return t(locale, "board.issues_group_count", { count });
}

/** Formats a GitHub issue number with its leading hash prefix. */
export function formatIssueNumber(
  locale: Locale,
  issueNumber: number,
): LocalizedText {
  return t(locale, "board.issues_number", { number: issueNumber });
}

/** Formats a linked pull request number using the localized PR prefix. */
export function formatIssuePrNumber(
  locale: Locale,
  prNumber: number,
): LocalizedText {
  return t(locale, "board.issues_pr_number", { number: prNumber });
}

/** Formats the issue detail comments section heading including the total comment count. */
export function formatIssueCommentsHeading(
  locale: Locale,
  count: number,
): LocalizedText {
  return t(locale, "board.issues_detail_comments_heading", { count });
}

/** Builds optional secondary metadata tokens (work groups and linked PR count) for an issue row. */
export function buildIssueSummaryMetaParts(
  locale: Locale,
  issue: Pick<IssueSummary, "workGroups" | "pullRequests">,
): readonly LocalizedText[] {
  const parts: LocalizedText[] = [];
  for (const group of issue.workGroups) {
    parts.push(formatCiTextValue(locale, group.name));
  }
  if (issue.pullRequests.length > 0) {
    parts.push(
      t(locale, "board.issues_linked_prs_count", {
        count: issue.pullRequests.length,
      }),
    );
  }
  return parts;
}

/** Formats an issue list or issue detail fetch failure using localized GitHub or API error copy. */
export function formatIssuesFailureMessage(
  locale: Locale,
  failure: IssuesFetchFailure,
): LocalizedText {
  return failure.kind === "github"
    ? formatGithubErrorLabel(locale, failure.reason)
    : formatBoardApiError(locale, failure.code);
}

/** Formats an ISO timestamp for an issue comment using built-in locale date/time formatting. */
export function formatIssueTimestamp(
  locale: Locale,
  isoTimestamp: string,
): LocalizedText {
  const parsedMs = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsedMs)) {
    return formatCiTextValue(locale, isoTimestamp);
  }
  const formatted = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(parsedMs);
  return formatCiTextValue(locale, formatted);
}

/** Formats a work-group member status, preferring live waiting sub-kind when available. */
export function formatWorkGroupAgentStatus(
  locale: Locale,
  status: AgentStatus,
  agentSummary: AgentSummary | null,
): LocalizedText {
  if (status === "waiting") {
    if (agentSummary !== null && agentSummary.status === "waiting") {
      return formatAgentStatusLabel(locale, agentSummary);
    }
    return t(locale, "board.agent_waiting_mark");
  }
  return formatNonWaitingAgentStatusLabel(locale, status);
}
