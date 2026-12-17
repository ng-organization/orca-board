import type { AgentStatus, AgentSummary, IssueGroupKey } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import {
  formatAgentStatusLabel,
  formatNonWaitingAgentStatusLabel,
} from "../../agents/state/labels.ts";
import { formatCiTextValue } from "../ci/ci-labels.ts";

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
