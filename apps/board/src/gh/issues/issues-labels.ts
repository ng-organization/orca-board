import {
  ACCOUNT_SELECTION_MAX_SKIPPED_SAMPLE,
  type AccountSelectionFailureRecord,
  type AccountSelectionRecordRead,
  type AccountSelectionSkipReason,
  type AccountSelectionStrategy,
  type AgentStatus,
  type AgentSummary,
  type IssueGroupKey,
  type IssueSummary,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText, type MessageKey } from "@orca-board/i18n";
import {
  formatAgentStatusLabel,
  formatBoardApiError,
  formatNonWaitingAgentStatusLabel,
} from "../../agents/state/labels.ts";
import { formatQuotaUnavailableShortReason } from "../../quota/quota-labels.ts";
import { resolveTreeRowLabels } from "../../terminals/tree/role-labels.ts";
import {
  GH_ACTION_BUTTON_CLASS,
  formatCiTextValue,
  formatGithubErrorLabel,
} from "../ci/ci-labels.ts";
import type { IssuesFetchFailure } from "./use-issues-list.ts";

export const ISSUES_ACTION_BUTTON_CLASS = GH_ACTION_BUTTON_CLASS;

/**
 * Explicit mapping from AccountSelectionSkipReason to bilingual dictionary keys,
 * following QUOTA_UNAVAILABLE_REASON_I18N_KEYS so `check:i18n` statically verifies usage.
 */
export const ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS = {
  no_target_binding: "quota.skip_reason_no_target_binding",
  adapter_incompatible: "quota.skip_reason_adapter_incompatible",
  account_is_default_login: "quota.skip_reason_account_is_default_login",
  recently_exhausted: "quota.skip_reason_recently_exhausted",
  account_disabled: "quota.skip_reason_account_disabled",
  account_quarantined: "quota.skip_reason_account_quarantined",
  account_unusable: "quota.skip_reason_account_unusable",
  quota_exhausted: "quota.skip_reason_quota_exhausted",
  five_hour_quota_high: "quota.skip_reason_five_hour_quota_high",
  pool_rate_limited: "quota.skip_reason_pool_rate_limited",
  "quota_unknown:remote_unmapped": "quota.skip_reason_quota_unknown_remote_unmapped",
  "quota_unknown:missing_account": "quota.skip_reason_quota_unknown_missing_account",
  "quota_unknown:rate_limited": "quota.skip_reason_quota_unknown_rate_limited",
  "quota_unknown:timeout": "quota.skip_reason_quota_unknown_timeout",
  "quota_unknown:command_failed": "quota.skip_reason_quota_unknown_command_failed",
  "quota_unknown:parse_error": "quota.skip_reason_quota_unknown_parse_error",
  "quota_unknown:no_data": "quota.skip_reason_quota_unknown_no_data",
  "quota_unknown:window_not_reported": "quota.skip_reason_quota_unknown_window_not_reported",
  "quota_unknown:stale_data": "quota.skip_reason_quota_unknown_stale_data",
} as const satisfies Readonly<Record<AccountSelectionSkipReason, MessageKey>>;

type SkipReasonI18nKey = (typeof ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS)[AccountSelectionSkipReason];

const SKIP_REASON_KEY_MAP: ReadonlyMap<string, SkipReasonI18nKey> = new Map<string, SkipReasonI18nKey>([
  ["no_target_binding", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS.no_target_binding],
  ["adapter_incompatible", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS.adapter_incompatible],
  ["account_is_default_login", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS.account_is_default_login],
  ["recently_exhausted", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS.recently_exhausted],
  ["account_disabled", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS.account_disabled],
  ["account_quarantined", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS.account_quarantined],
  ["account_unusable", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS.account_unusable],
  ["quota_exhausted", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS.quota_exhausted],
  ["five_hour_quota_high", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS.five_hour_quota_high],
  ["pool_rate_limited", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS.pool_rate_limited],
  ["quota_unknown:remote_unmapped", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS["quota_unknown:remote_unmapped"]],
  ["quota_unknown:missing_account", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS["quota_unknown:missing_account"]],
  ["quota_unknown:rate_limited", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS["quota_unknown:rate_limited"]],
  ["quota_unknown:timeout", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS["quota_unknown:timeout"]],
  ["quota_unknown:command_failed", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS["quota_unknown:command_failed"]],
  ["quota_unknown:parse_error", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS["quota_unknown:parse_error"]],
  ["quota_unknown:no_data", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS["quota_unknown:no_data"]],
  ["quota_unknown:window_not_reported", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS["quota_unknown:window_not_reported"]],
  ["quota_unknown:stale_data", ACCOUNT_SELECTION_SKIP_REASON_I18N_KEYS["quota_unknown:stale_data"]],
]);

type FailureCodeI18nKey =
  | "quota.selection_failure_no_account_available"
  | "quota.selection_failure_device_unavailable";

const FAILURE_CODE_KEY_MAP: ReadonlyMap<string, FailureCodeI18nKey> = new Map<string, FailureCodeI18nKey>([
  ["NO_ACCOUNT_AVAILABLE", "quota.selection_failure_no_account_available"],
  ["DEVICE_UNAVAILABLE", "quota.selection_failure_device_unavailable"],
]);

export function formatIssueGroupLabel(locale: Locale, groupKey: IssueGroupKey): LocalizedText {
  switch (groupKey) {
    case "waiting_on_owner": return t(locale, "board.issues_group_waiting_on_owner");
    case "in_progress": return t(locale, "board.issues_group_in_progress");
    case "pr_open": return t(locale, "board.issues_group_pr_open");
    case "not_started": return t(locale, "board.issues_group_not_started");
    case "recently_closed": return t(locale, "board.issues_group_recently_closed");
  }
}

export function formatIssueGroupCount(locale: Locale, count: number): LocalizedText {
  return t(locale, "board.issues_group_count", { count });
}

export function formatIssueNumber(locale: Locale, issueNumber: number): LocalizedText {
  return t(locale, "board.issues_number", { number: issueNumber });
}

export function formatIssuePrNumber(locale: Locale, prNumber: number): LocalizedText {
  return t(locale, "board.issues_pr_number", { number: prNumber });
}

export function formatIssueCommentsHeading(locale: Locale, count: number): LocalizedText {
  return t(locale, "board.issues_detail_comments_heading", { count });
}

export function buildIssueSummaryMetaParts(
  locale: Locale,
  issue: Pick<IssueSummary, "workGroups" | "pullRequests">,
): readonly LocalizedText[] {
  const parts: LocalizedText[] = issue.workGroups.map((group) => formatCiTextValue(locale, group.name));
  if (issue.pullRequests.length > 0) {
    parts.push(t(locale, "board.issues_linked_prs_count", { count: issue.pullRequests.length }));
  }
  return parts;
}

export function formatIssuesFailureMessage(
  locale: Locale,
  failure: IssuesFetchFailure,
  options: { readonly suppressTailscaleHint: boolean },
): LocalizedText {
  return failure.kind === "github"
    ? formatGithubErrorLabel(locale, failure.reason)
    : formatBoardApiError(locale, failure.code, options);
}

export function formatIssueTimestamp(locale: Locale, isoTimestamp: string): LocalizedText {
  const parsedMs = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsedMs)) return formatCiTextValue(locale, isoTimestamp);
  const formatted = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(parsedMs);
  return formatCiTextValue(locale, formatted);
}

export function formatWorkGroupAgentStatus(
  locale: Locale,
  status: AgentStatus,
  agentSummary: AgentSummary | null,
): LocalizedText {
  if (status === "waiting") {
    return agentSummary !== null && agentSummary.status === "waiting"
      ? formatAgentStatusLabel(locale, agentSummary)
      : t(locale, "board.agent_waiting_mark");
  }
  return formatNonWaitingAgentStatusLabel(locale, status);
}

/** Formats a known skip reason code via dictionary or degrades unknown future codes cleanly. */
export function formatAccountSkipReason(locale: Locale, reasonCode: string): LocalizedText {
  const knownKey = SKIP_REASON_KEY_MAP.get(reasonCode);
  if (knownKey !== undefined) return t(locale, knownKey);
  const readable = reasonCode.replace(/[:_]+/gu, " ").trim();
  return t(locale, "quota.skip_reason_unknown", { reason: readable.length > 0 ? readable : reasonCode });
}

export function formatAccountSelectionStrategyLabel(
  locale: Locale,
  strategy: AccountSelectionStrategy,
): LocalizedText {
  const strategyName =
    strategy === "quota_and_load"
      ? t(locale, "quota.selection_strategy_quota_and_load")
      : t(locale, "quota.selection_strategy_ordered_first_available");
  return t(locale, "quota.selection_strategy_label", { strategy: strategyName });
}

export function formatAccountSelectionQuotaStatus(
  locale: Locale,
  selection: Pick<AccountSelectionRecordRead, "quotaDataStatus" | "quotaUnavailableReason">,
): LocalizedText {
  if (selection.quotaDataStatus === "ok") return t(locale, "quota.selection_quota_status_ok");
  if (selection.quotaUnavailableReason !== undefined) {
    return t(locale, "quota.selection_quota_status_unavailable_reason", {
      reason: formatQuotaUnavailableShortReason(locale, selection.quotaUnavailableReason),
    });
  }
  return t(locale, "quota.selection_quota_status_unavailable");
}

interface FormattedSkippedReasonCount {
  readonly reasonCode: string;
  readonly text: LocalizedText;
}

export function formatSkippedByReasonItems(
  locale: Locale,
  skippedByReason: Readonly<Record<string, number>>,
): readonly FormattedSkippedReasonCount[] {
  const items: FormattedSkippedReasonCount[] = [];
  for (const [reasonCode, count] of Object.entries(skippedByReason)) {
    if (count <= 0) continue;
    items.push({
      reasonCode,
      text: t(locale, "quota.selection_skipped_reason_count", {
        reason: formatAccountSkipReason(locale, reasonCode),
        count,
      }),
    });
  }
  return items;
}

export function sliceSkippedSamples(
  samples: AccountSelectionRecordRead["skippedSample"],
): AccountSelectionRecordRead["skippedSample"] {
  return samples.slice(0, ACCOUNT_SELECTION_MAX_SKIPPED_SAMPLE);
}

export function formatSkippedSampleDetail(
  locale: Locale,
  sample: AccountSelectionRecordRead["skippedSample"][number],
): LocalizedText {
  const rawCodes = sample.allReasons !== undefined && sample.allReasons.length > 0 ? sample.allReasons : [sample.reason];
  const reasons = [...new Set(rawCodes)]
    .map((code) => formatAccountSkipReason(locale, code))
    .join(t(locale, "quota.selection_sample_reason_sep"));
  return sample.liveLoad !== undefined
    ? t(locale, "quota.selection_sample_with_load", { reasons, load: sample.liveLoad })
    : formatCiTextValue(locale, reasons);
}

export function formatSelectionFailureRole(locale: Locale, roleId: string): LocalizedText {
  const resolved = resolveTreeRowLabels(locale, roleId, null, true).roleLabel ?? roleId;
  return formatCiTextValue(locale, resolved);
}

export function formatSelectionFailureCode(
  locale: Locale,
  code: AccountSelectionFailureRecord["code"],
): LocalizedText {
  const key = FAILURE_CODE_KEY_MAP.get(code.trim().toUpperCase());
  return key !== undefined ? t(locale, key) : t(locale, "quota.selection_failure_other");
}
