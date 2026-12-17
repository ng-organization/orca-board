import type {
  CiActiveRun,
  CiCompletedRun,
  CiJob,
  CiProject,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useId, type ReactElement } from "react";
import {
  formatCiConclusionLabel,
  formatCiStartedAgo,
  formatCiTextValue,
  formatGithubErrorLabel,
  formatRunnerKindLabel,
  formatWorkflowName,
} from "./ci-labels.ts";
import { CiRunnersSection } from "./CiRunnersSection.tsx";

export interface CiProjectCardProps {
  readonly locale: Locale;
  readonly project: CiProject;
  readonly referenceNowMs: number;
  readonly isRefreshing: boolean;
  readonly onRetry: () => void;
}

function CiJobRow(props: {
  readonly locale: Locale;
  readonly job: CiJob;
}): ReactElement {
  const runnerName =
    props.job.runnerName !== null && props.job.runnerName.trim().length > 0
      ? props.job.runnerName
      : null;

  return (
    <li className="ci-job-item">
      <span className="ci-job-name">
        {formatCiTextValue(props.locale, props.job.name)}
      </span>
      <span className="ci-job-runner-meta">
        <span className={`ci-badge ci-badge--runner-${props.job.runnerKind}`}>
          {formatRunnerKindLabel(props.locale, props.job.runnerKind)}
        </span>
        {runnerName !== null ? (
          <span className="ci-job-runner-name">
            {formatCiTextValue(props.locale, runnerName)}
          </span>
        ) : null}
      </span>
    </li>
  );
}

function CiRunLink(props: {
  readonly locale: Locale;
  readonly run: Pick<CiActiveRun, "htmlUrl" | "workflowName" | "branch" | "startedAt">;
  readonly referenceNowMs: number;
  readonly badge?: ReactElement;
}): ReactElement {
  const { locale, run, referenceNowMs, badge } = props;
  return (
    <a
      className="ci-run-link"
      href={run.htmlUrl}
      target="_blank"
      rel="noopener noreferrer"
    >
      <span className="ci-run-top">
        <span className="ci-run-workflow">
          {formatWorkflowName(locale, run.workflowName)}
        </span>
        {badge ?? null}
      </span>
      <span className="ci-run-meta">
        <span className="ci-run-branch">{formatCiTextValue(locale, run.branch)}</span>
        <span className="ci-run-time">
          {formatCiStartedAgo(locale, run.startedAt, referenceNowMs)}
        </span>
      </span>
    </a>
  );
}

function CiActiveRunRow(props: {
  readonly locale: Locale;
  readonly run: CiActiveRun;
  readonly referenceNowMs: number;
  readonly showJobs: boolean;
}): ReactElement {
  const { locale, run, referenceNowMs, showJobs } = props;
  const hasJobs = showJobs && run.jobs.length > 0;
  const showJobsError = showJobs && !hasJobs && run.jobsError !== null;

  return (
    <li className="ci-run-item">
      <CiRunLink locale={locale} run={run} referenceNowMs={referenceNowMs} />
      {hasJobs ? (
        <ul className="ci-job-list">
          {run.jobs.map((job) => (
            <CiJobRow key={job.id} locale={locale} job={job} />
          ))}
        </ul>
      ) : null}
      {showJobsError && run.jobsError !== null ? (
        <p className="ci-inline-error">{formatGithubErrorLabel(locale, run.jobsError)}</p>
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
  return (
    <li className="ci-run-item">
      <CiRunLink
        locale={locale}
        run={run}
        referenceNowMs={referenceNowMs}
        badge={(
          <span className={`ci-badge ci-badge--conclusion-${run.conclusion}`}>
            {formatCiConclusionLabel(locale, run.conclusion)}
          </span>
        )}
      />
    </li>
  );
}

function CiRunGroup(props: {
  readonly heading: LocalizedText;
  readonly children: ReactElement[];
}): ReactElement | null {
  const headingId = useId();
  if (props.children.length === 0) return null;
  return (
    <section className="ci-group" aria-labelledby={headingId}>
      <h4 id={headingId} className="ci-group-heading">
        {props.heading}
      </h4>
      <ul className="ci-run-list">{props.children}</ul>
    </section>
  );
}

function CiProjectRuns(props: {
  readonly locale: Locale;
  readonly project: CiProject;
  readonly referenceNowMs: number;
}): ReactElement {
  const { locale, project, referenceNowMs } = props;
  const hasAnyRun =
    project.queued.length > 0 ||
    project.inProgress.length > 0 ||
    project.completed.length > 0;

  if (!hasAnyRun) {
    return <p className="ci-empty-note">{t(locale, "board.ci_no_runs")}</p>;
  }

  return (
    <>
      <CiRunGroup heading={t(locale, "board.ci_group_queued")}>
        {project.queued.map((run) => (
          <CiActiveRunRow
            key={run.id}
            locale={locale}
            run={run}
            referenceNowMs={referenceNowMs}
            showJobs={false}
          />
        ))}
      </CiRunGroup>
      <CiRunGroup heading={t(locale, "board.ci_group_in_progress")}>
        {project.inProgress.map((run) => (
          <CiActiveRunRow
            key={run.id}
            locale={locale}
            run={run}
            referenceNowMs={referenceNowMs}
            showJobs
          />
        ))}
      </CiRunGroup>
      <CiRunGroup heading={t(locale, "board.ci_group_completed")}>
        {project.completed.map((run) => (
          <CiCompletedRunRow
            key={run.id}
            locale={locale}
            run={run}
            referenceNowMs={referenceNowMs}
          />
        ))}
      </CiRunGroup>
    </>
  );
}

/** Renders one GitHub project's CI runs (queued, in progress, completed) and runners. */
export function CiProjectCard(props: CiProjectCardProps): ReactElement {
  const { locale, project, referenceNowMs, isRefreshing, onRetry } = props;
  const headingId = useId();

  return (
    <section
      className="ci-project-card"
      aria-labelledby={headingId}
      data-testid={`ci-project-${project.projectId}`}
    >
      <header className="ci-project-header">
        <h3 id={headingId} className="ci-project-name">
          {t(locale, "board.project_title", { name: project.projectName })}
        </h3>
      </header>
      {project.error !== null ? (
        <div className="ci-project-error" role="alert">
          <p className="ci-inline-error">
            {formatGithubErrorLabel(locale, project.error)}
          </p>
          <button
            type="button"
            className="ci-action-button"
            disabled={isRefreshing}
            onClick={onRetry}
          >
            {t(locale, "board.ci_retry")}
          </button>
        </div>
      ) : (
        <div className="ci-project-body">
          <CiProjectRuns
            locale={locale}
            project={project}
            referenceNowMs={referenceNowMs}
          />
          <CiRunnersSection locale={locale} runners={project.runners} />
        </div>
      )}
    </section>
  );
}
