import type {
  CiActiveRun,
  CiCompletedRun,
  CiJob,
  CiProject,
  CiRunConclusion,
  CiRunnerKind,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useId, type ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import {
  GH_ACTION_BUTTON_CLASS,
  formatCiBranchLabel,
  formatCiConclusionLabel,
  formatCiStartedAgo,
  formatCiTextValue,
  formatGithubErrorLabel,
  formatJobRunnerLabel,
  formatRunnerKindLabel,
  formatWorkflowName,
  partitionQueuedCiRuns,
} from "./ci-labels.ts";

const RUNNER_KIND_TEXT_CLASS: Readonly<Record<CiRunnerKind, string>> = {
  self_hosted: "text-status-reply-fg",
  github_hosted: "text-status-working-fg",
  unassigned: "text-status-waiting-fg",
  unknown: "text-text-muted",
};

const CONCLUSION_DOT_CLASS: Readonly<Record<CiRunConclusion, string>> = {
  success: "bg-status-reply-fg",
  failure: "bg-status-error-fg",
  cancelled: "bg-border-strong",
  other: "bg-status-unreported-fg",
};

const CONCLUSION_TEXT_CLASS: Readonly<Record<CiRunConclusion, string>> = {
  success: "text-diff-added-fg",
  failure: "font-medium text-status-error-fg",
  cancelled: "text-text-muted",
  other: "text-text-muted",
};

function CiJobRow(props: { readonly locale: Locale; readonly job: CiJob }): ReactElement {
  const { locale, job } = props;
  const trimmedName = job.runnerName !== null ? job.runnerName.trim() : "";
  const fullRunnerLabel = formatJobRunnerLabel(locale, job.runnerKind, job.runnerName);
  const isShortenedHosted = job.runnerKind === "github_hosted" && trimmedName.length > 0;
  const visibleRunnerLabel = isShortenedHosted
    ? formatRunnerKindLabel(locale, "github_hosted")
    : fullRunnerLabel;
  return (
    <li className="flex w-full max-w-full min-w-0 flex-col gap-0.5 border-l-2 border-border-strong py-0.5 pr-1 pl-2 text-caption leading-body">
      <span className="min-w-0 font-medium wrap-anywhere text-text-primary">
        {formatCiTextValue(locale, job.name)}
      </span>
      <span
        title={trimmedName.length > 0 ? fullRunnerLabel : undefined}
        className={mergeClassNames("min-w-0 truncate font-mono", RUNNER_KIND_TEXT_CLASS[job.runnerKind])}
      >
        {isShortenedHosted ? (
          <>
            <span aria-hidden="true">{visibleRunnerLabel}</span>
            <span className="sr-only">{fullRunnerLabel}</span>
          </>
        ) : (
          visibleRunnerLabel
        )}
      </span>
    </li>
  );
}

function CiRunLink(props: {
  readonly locale: Locale;
  readonly run: Pick<CiActiveRun, "htmlUrl" | "workflowName" | "branch" | "startedAt">;
  readonly referenceNowMs: number;
  readonly dotClassName: string;
  readonly conclusionNode?: ReactElement;
}): ReactElement {
  const { locale, run, referenceNowMs, dotClassName, conclusionNode } = props;
  const branchLabel = formatCiBranchLabel(locale, run.branch);
  return (
    <a
      href={run.htmlUrl}
      target="_blank"
      rel="noopener noreferrer"
      className="box-border flex w-full max-w-full min-w-0 items-start gap-2 rounded-lg px-1.5 py-1.5 text-text-primary no-underline transition-colors hover:bg-bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
    >
      <span aria-hidden="true" className={mergeClassNames("mt-1.5 size-2 shrink-0 rounded-full", dotClassName)} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex w-full max-w-full min-w-0 items-baseline justify-between gap-2">
          <span className="min-w-0 flex-1 text-agent leading-body font-medium wrap-anywhere text-text-primary">
            {formatWorkflowName(locale, run.workflowName)}
          </span>
          {conclusionNode ?? null}
        </span>
        <span className="flex w-full max-w-full min-w-0 flex-nowrap items-center justify-between gap-x-2 text-caption leading-tight text-text-muted">
          <span
            title={branchLabel.fullBranch}
            className="min-w-0 flex-1 truncate font-mono text-text-secondary"
          >
            {branchLabel.isShortened ? (
              <>
                <span aria-hidden="true">{branchLabel.text}</span>
                <span className="sr-only">{branchLabel.fullBranch}</span>
              </>
            ) : (
              branchLabel.text
            )}
          </span>
          <span className="shrink-0 whitespace-nowrap text-text-muted tabular-nums">
            {formatCiStartedAgo(locale, run.startedAt, referenceNowMs)}
          </span>
        </span>
      </span>
    </a>
  );
}

function CiActiveRunRow(props: {
  readonly locale: Locale;
  readonly run: CiActiveRun;
  readonly referenceNowMs: number;
  readonly dotClassName: string;
  readonly showJobs: boolean;
}): ReactElement {
  const { locale, run, referenceNowMs, dotClassName, showJobs } = props;
  const hasJobs = showJobs && run.jobs.length > 0;
  const showJobsError = showJobs && !hasJobs && run.jobsError !== null;

  return (
    <li className="flex w-full max-w-full min-w-0 flex-col gap-1 py-0.5 first:pt-0 last:pb-0">
      <CiRunLink locale={locale} run={run} referenceNowMs={referenceNowMs} dotClassName={dotClassName} />
      {hasJobs ? (
        <ul className="m-0 flex w-full max-w-full min-w-0 list-none flex-col gap-1 pr-1 pb-1.5 pl-4">
          {run.jobs.map((job) => (
            <CiJobRow key={job.id} locale={locale} job={job} />
          ))}
        </ul>
      ) : null}
      {showJobsError && run.jobsError !== null ? (
        <p className="m-0 pr-1 pb-1.5 pl-4 text-caption leading-body wrap-anywhere text-danger-fg">
          {formatGithubErrorLabel(locale, run.jobsError)}
        </p>
      ) : null}
    </li>
  );
}

function CiCompletedRunRow(props: {
  readonly locale: Locale;
  readonly run: CiCompletedRun;
  readonly referenceNowMs: number;
}): ReactElement {
  const { locale, run, referenceNowMs } = props;
  const conclusionClass = mergeClassNames(
    "shrink-0 text-caption leading-tight whitespace-nowrap",
    CONCLUSION_TEXT_CLASS[run.conclusion],
  );
  return (
    <li className="flex w-full max-w-full min-w-0 flex-col py-0.5 first:pt-0 last:pb-0">
      <CiRunLink
        locale={locale}
        run={run}
        referenceNowMs={referenceNowMs}
        dotClassName={CONCLUSION_DOT_CLASS[run.conclusion]}
        conclusionNode={<span className={conclusionClass}>{formatCiConclusionLabel(locale, run.conclusion)}</span>}
      />
    </li>
  );
}

function CiRunGroup(props: {
  readonly locale: Locale;
  readonly heading: LocalizedText;
  readonly count?: number;
  readonly children: ReactElement[];
}): ReactElement | null {
  const headingId = useId();
  if (props.children.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className="flex w-full max-w-full min-w-0 flex-col gap-1">
      <h4
        id={headingId}
        className="m-0 flex min-w-0 items-center gap-1.5 px-1 pt-1 text-caption leading-tight font-semibold text-text-muted"
      >
        <span className="min-w-0 wrap-anywhere">{props.heading}</span>
        {props.count !== undefined ? (
          <>
            <span aria-hidden="true">{t(props.locale, "conversation.header_meta_separator")}</span>
            <span className="shrink-0 font-mono tabular-nums">
              {t(props.locale, "board.issues_group_count", { count: props.count })}
            </span>
          </>
        ) : null}
      </h4>
      <ul className="m-0 flex w-full max-w-full min-w-0 list-none flex-col divide-y divide-border-subtle p-0">
        {props.children}
      </ul>
    </section>
  );
}

function CiProjectRuns(props: {
  readonly locale: Locale;
  readonly project: CiProject;
  readonly referenceNowMs: number;
}): ReactElement {
  const { locale, project, referenceNowMs } = props;
  const { queued, stuck } = partitionQueuedCiRuns(project.queued, referenceNowMs);
  if (
    queued.length === 0 &&
    project.inProgress.length === 0 &&
    project.completed.length === 0 &&
    stuck.length === 0
  ) {
    return <p className="m-0 px-1 py-1 text-caption leading-body text-text-muted">{t(locale, "board.ci_no_runs")}</p>;
  }
  return (
    <>
      <CiRunGroup locale={locale} heading={t(locale, "board.ci_group_queued")} count={queued.length}>
        {queued.map((run) => (
          <CiActiveRunRow
            key={run.id} locale={locale} run={run} referenceNowMs={referenceNowMs}
            dotClassName="bg-status-waiting-fg" showJobs={false}
          />
        ))}
      </CiRunGroup>
      <CiRunGroup locale={locale} heading={t(locale, "board.ci_group_in_progress")} count={project.inProgress.length}>
        {project.inProgress.map((run) => (
          <CiActiveRunRow
            key={run.id} locale={locale} run={run} referenceNowMs={referenceNowMs}
            dotClassName="bg-status-working-fg" showJobs
          />
        ))}
      </CiRunGroup>
      <CiRunGroup locale={locale} heading={t(locale, "board.ci_group_completed")}>
        {project.completed.map((run) => (
          <CiCompletedRunRow key={run.id} locale={locale} run={run} referenceNowMs={referenceNowMs} />
        ))}
      </CiRunGroup>
      <CiRunGroup locale={locale} heading={t(locale, "board.ci_group_stuck")} count={stuck.length}>
        {stuck.map((run) => (
          <CiActiveRunRow
            key={run.id} locale={locale} run={run} referenceNowMs={referenceNowMs}
            dotClassName="bg-status-unreported-fg" showJobs={false}
          />
        ))}
      </CiRunGroup>
    </>
  );
}

/** Renders one GitHub project's CI runs grouped into queued, in progress, recently completed, and stuck. */
export function CiProjectCard(props: {
  readonly locale: Locale;
  readonly project: CiProject;
  readonly referenceNowMs: number;
  readonly isRefreshing: boolean;
  readonly onRetry: () => void;
}): ReactElement {
  const { locale, project, referenceNowMs, isRefreshing, onRetry } = props;
  const headingId = useId();

  return (
    <section
      aria-labelledby={headingId}
      data-testid={`ci-project-${project.projectId}`}
      className="flex w-full max-w-full min-w-0 flex-col gap-2 rounded-xl bg-bg-subtle px-3 py-3"
    >
      <header className="flex min-w-0 items-center justify-between gap-2 px-1">
        <h3
          id={headingId}
          title={t(locale, "board.project_title", { name: project.projectName })}
          className="m-0 min-w-0 truncate text-project leading-tight font-bold text-text-primary"
        >
          {t(locale, "board.project_title", { name: project.projectName })}
        </h3>
      </header>
      {project.error !== null ? (
        <div
          role="alert"
          className="flex w-full max-w-full min-w-0 flex-col items-start gap-2 rounded-lg border border-danger-border bg-danger-bg px-3 py-2"
        >
          <p className="m-0 min-w-0 text-caption leading-body wrap-anywhere text-danger-fg">
            {formatGithubErrorLabel(locale, project.error)}
          </p>
          <button type="button" className={GH_ACTION_BUTTON_CLASS} disabled={isRefreshing} onClick={onRetry}>
            {t(locale, "board.ci_retry")}
          </button>
        </div>
      ) : (
        <div className="flex w-full max-w-full min-w-0 flex-col gap-2">
          <CiProjectRuns locale={locale} project={project} referenceNowMs={referenceNowMs} />
        </div>
      )}
    </section>
  );
}
