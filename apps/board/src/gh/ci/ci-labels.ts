import {
  GITHUB_UNAVAILABLE_REASON_I18N_KEYS,
  type CiActiveRun,
  type CiProject,
  type CiRunConclusion,
  type CiRunner,
  type CiRunnerKind,
  type GithubUnavailableReason,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { formatStatusDuration } from "../../shared/store/duration.ts";

const MS_PER_MINUTE = 60_000;
export const CI_STUCK_QUEUED_THRESHOLD_MS = 24 * 60 * 60 * 1000;

const UNSTARTED_CI_JOB_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "waiting",
  "pending",
  "requested",
]);

export const GH_ACTION_BUTTON_CLASS =
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-border-subtle bg-bg-raised px-3 py-1.5 text-caption leading-tight font-medium whitespace-nowrap text-text-primary no-underline transition-colors hover:border-border-strong hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50";

export interface CiHeaderCounts {
  readonly projectCount: number;
  readonly runnerCount: number;
}

export interface AggregatedCiRunners {
  readonly items: readonly CiRunner[];
  readonly unavailableReasons: readonly GithubUnavailableReason[];
}

export interface PartitionedQueuedCiRuns {
  readonly queued: readonly CiActiveRun[];
  readonly stuck: readonly CiActiveRun[];
}

function isStuckQueuedCiRun(
  run: CiActiveRun,
  referenceNowMs: number,
): boolean {
  if (run.jobsError !== null) return false;
  if (!Number.isFinite(referenceNowMs)) return false;
  const startedMs = Date.parse(run.startedAt);
  if (!Number.isFinite(startedMs)) return false;
  if (referenceNowMs - startedMs <= CI_STUCK_QUEUED_THRESHOLD_MS) return false;
  return run.jobs.every((job) =>
    UNSTARTED_CI_JOB_STATUSES.has(job.status.trim().toLowerCase()),
  );
}

/** Splits queued CI runs into normal queued runs and runs stuck > 24h without any started job. */
export function partitionQueuedCiRuns(
  runs: readonly CiActiveRun[],
  referenceNowMs: number,
): PartitionedQueuedCiRuns {
  const queued: CiActiveRun[] = [];
  const stuck: CiActiveRun[] = [];
  for (const run of runs) {
    if (isStuckQueuedCiRun(run, referenceNowMs)) {
      stuck.push(run);
    } else {
      queued.push(run);
    }
  }
  return { queued, stuck };
}

function runnerPriority(runner: CiRunner): number {
  return (runner.online ? 2 : 0) + (runner.busy ? 1 : 0);
}

/** Deduplicates self-hosted runners across visible CI projects by runner name, preferring online/busy state. */
export function aggregateCiRunners(
  projects: readonly CiProject[],
): AggregatedCiRunners {
  const byName = new Map<string, CiRunner>();
  const seenReasons = new Set<GithubUnavailableReason>();
  const unavailableReasons: GithubUnavailableReason[] = [];

  for (const project of projects) {
    if (project.error !== null) continue;
    if (project.runners.status === "unavailable") {
      if (!seenReasons.has(project.runners.reason)) {
        seenReasons.add(project.runners.reason);
        unavailableReasons.push(project.runners.reason);
      }
      continue;
    }
    for (const runner of project.runners.items) {
      const existing = byName.get(runner.name);
      if (
        existing === undefined ||
        runnerPriority(runner) >= runnerPriority(existing)
      ) {
        byName.set(runner.name, runner);
      }
    }
  }

  return {
    items: [...byName.values()],
    unavailableReasons,
  };
}

/** Computes visible project count and deduplicated available self-hosted runner count for the CI header. */
export function computeCiHeaderCounts(
  projects: readonly CiProject[],
): CiHeaderCounts {
  return {
    projectCount: projects.length,
    runnerCount: aggregateCiRunners(projects).items.length,
  };
}

/** Formats the CI subpage header summary line ("N projects · M self-hosted runners"). */
export function formatCiHeaderSummary(
  locale: Locale,
  counts: CiHeaderCounts,
): LocalizedText {
  const projects = t(locale, "board.ci_header_project_count", {
    count: counts.projectCount,
  });
  const runners = t(locale, "board.ci_header_runner_count", {
    count: counts.runnerCount,
  });
  return t(locale, "board.ci_header_summary", { projects, runners });
}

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

/** Formats a job's runner kind together with its assigned runner name when present. */
export function formatJobRunnerLabel(
  locale: Locale,
  runnerKind: CiRunnerKind,
  runnerName: string | null,
): LocalizedText {
  const trimmed = runnerName !== null ? runnerName.trim() : "";
  if (trimmed.length === 0) {
    return formatRunnerKindLabel(locale, runnerKind);
  }
  switch (runnerKind) {
    case "self_hosted":
      return t(locale, "board.ci_job_runner_self_hosted", { name: trimmed });
    case "github_hosted":
      return t(locale, "board.ci_job_runner_github_hosted", { name: trimmed });
    case "unassigned":
      return t(locale, "board.ci_job_runner_unassigned", { name: trimmed });
    case "unknown":
      return t(locale, "board.ci_job_runner_unknown", { name: trimmed });
  }
}

/** Formats a GitHub unavailable reason using the shared `errors.github.*` dictionary keys. */
export function formatGithubErrorLabel(
  locale: Locale,
  reason: GithubUnavailableReason,
): LocalizedText {
  return t(locale, GITHUB_UNAVAILABLE_REASON_I18N_KEYS[reason]);
}
