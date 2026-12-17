import {
  GITHUB_UNAVAILABLE_REASON_I18N_KEYS,
  type CiRunConclusion,
  type CiRunnerKind,
  type GithubUnavailableReason,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { formatStatusDuration } from "../../shared/store/duration.ts";

const MS_PER_MINUTE = 60_000;

/** Wraps a dynamic CI identifier or name as LocalizedText via the dictionary. */
export function formatCiTextValue(locale: Locale, value: string): LocalizedText {
  return t(locale, "board.ci_text_value", { value });
}

/** Formats a workflow name, falling back to the localized placeholder when null or blank. */
export function formatWorkflowName(
  locale: Locale,
  workflowName: string | null,
): LocalizedText {
  if (workflowName === null) {
    return t(locale, "board.ci_workflow_unnamed");
  }
  const trimmed = workflowName.trim();
  return trimmed.length > 0
    ? formatCiTextValue(locale, trimmed)
    : t(locale, "board.ci_workflow_unnamed");
}

/** Formats how long ago a workflow run started relative to `referenceNowMs`. */
export function formatCiStartedAgo(
  locale: Locale,
  startedAtIso: string,
  referenceNowMs: number,
): LocalizedText {
  const startedMs = Date.parse(startedAtIso);
  if (!Number.isFinite(startedMs)) {
    return t(locale, "board.ci_started_just_now");
  }
  const elapsedMs = Math.max(0, referenceNowMs - startedMs);
  if (elapsedMs < MS_PER_MINUTE) {
    return t(locale, "board.ci_started_just_now");
  }
  return t(locale, "board.ci_started_ago", {
    duration: formatStatusDuration(locale, startedAtIso, referenceNowMs),
  });
}

/** Formats a completed workflow run conclusion into localized text. */
export function formatCiConclusionLabel(
  locale: Locale,
  conclusion: CiRunConclusion,
): LocalizedText {
  switch (conclusion) {
    case "success":
      return t(locale, "board.ci_conclusion_success");
    case "failure":
      return t(locale, "board.ci_conclusion_failure");
    case "cancelled":
      return t(locale, "board.ci_conclusion_cancelled");
    case "other":
      return t(locale, "board.ci_conclusion_other");
  }
}

/** Formats a job runner kind into localized text. */
export function formatRunnerKindLabel(
  locale: Locale,
  runnerKind: CiRunnerKind,
): LocalizedText {
  switch (runnerKind) {
    case "self_hosted":
      return t(locale, "board.ci_runner_kind_self_hosted");
    case "github_hosted":
      return t(locale, "board.ci_runner_kind_github_hosted");
    case "unassigned":
      return t(locale, "board.ci_runner_kind_unassigned");
    case "unknown":
      return t(locale, "board.ci_runner_kind_unknown");
  }
}

/** Formats a GitHub unavailable reason using the shared `errors.github.*` dictionary keys. */
export function formatGithubErrorLabel(
  locale: Locale,
  reason: GithubUnavailableReason,
): LocalizedText {
  return t(locale, GITHUB_UNAVAILABLE_REASON_I18N_KEYS[reason]);
}
