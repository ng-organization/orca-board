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

const MERGE_QUEUE_BRANCH_PR_RE = /^gh-readonly-queue\/[^/]+\/pr-(\d+)(?:-|$)/u;

export const GH_ACTION_BUTTON_CLASS =
  "inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-border-subtle bg-bg-raised px-3 py-1.5 text-caption leading-tight font-medium whitespace-nowrap text-text-primary no-underline transition-colors hover:border-border-strong hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-0 lg:min-w-0";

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

export interface CiBranchLabel {
  readonly text: LocalizedText;
  readonly fullBranch: LocalizedText;
  readonly isShortened: boolean;
}

/** Formats a branch name, shortening GitHub merge-queue branches with a PR number while keeping the full name. */
export function formatCiBranchLabel(
  locale: Locale,
  branch: string,
): CiBranchLabel {
  const fullBranch = formatCiTextValue(locale, branch);
  const match = MERGE_QUEUE_BRANCH_PR_RE.exec(branch);
  const pr = match?.[1];
  if (pr !== undefined) {
    return {
      text: t(locale, "board.ci_branch_merge_queue", { pr }),
      fullBranch,
      isShortened: true,
    };
  }
  return {
    text: fullBranch,
    fullBranch,
    isShortened: false,
  };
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
