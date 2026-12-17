import type { IssueGroup, IssueSummary, ProjectId } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useId, type ReactElement } from "react";
import { formatBoardApiError } from "../../agents/state/labels.ts";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { formatCiTextValue, formatGithubErrorLabel } from "../ci/ci-labels.ts";
import {
  formatIssueGroupCount,
  formatIssueGroupLabel,
  formatIssueNumber,
} from "./issues-labels.ts";
import type { SelectedIssueTarget } from "./use-issue-detail.ts";
import {
  useIssuesList,
  type IssuesProjectEntryState,
  type IssuesProjectOption,
} from "./use-issues-list.ts";

export interface SidebarIssuesPageProps {
  readonly locale: Locale;
  readonly projects: readonly IssuesProjectOption[];
  readonly selectedProjectId: ProjectId | null;
  readonly projectFilter: ReactElement;
  readonly apiBundle: BoardApiClientBundle;
  readonly selectedIssue?: SelectedIssueTarget | null;
  readonly onSelectIssue?: (target: SelectedIssueTarget) => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

const DEFAULT_LOADING_STATE: IssuesProjectEntryState = { status: "loading" };

function IssueSummaryRow(props: {
  readonly locale: Locale;
  readonly projectId: ProjectId;
  readonly issue: IssueSummary;
  readonly isSelected: boolean;
  readonly onSelectIssue: ((target: SelectedIssueTarget) => void) | undefined;
}): ReactElement {
  const { locale, projectId, issue, isSelected, onSelectIssue } = props;
  return (
    <li className="issues-item">
      <button
        type="button"
        className={`issues-row-button${isSelected ? " issues-row-button--selected" : ""}`}
        aria-current={isSelected ? "true" : undefined}
        onClick={() => {
          onSelectIssue?.({ projectId, number: issue.number });
        }}
      >
        <span className="issues-row-number">
          {formatIssueNumber(locale, issue.number)}
        </span>
        <span className="issues-row-title">
          {formatCiTextValue(locale, issue.title)}
        </span>
      </button>
    </li>
  );
}

function IssueGroupSection(props: {
  readonly locale: Locale;
  readonly projectId: ProjectId;
  readonly group: IssueGroup;
  readonly selectedIssue: SelectedIssueTarget | null;
  readonly onSelectIssue: ((target: SelectedIssueTarget) => void) | undefined;
}): ReactElement {
  const { locale, projectId, group, selectedIssue, onSelectIssue } = props;
  const headingId = useId();
  const count = group.issues.length;

  return (
    <section className="issues-group" aria-labelledby={headingId}>
      <h4 id={headingId} className="issues-group-heading">
        <span className="issues-group-label">
          {formatIssueGroupLabel(locale, group.key)}
        </span>
        <span className="issues-group-count">
          {formatIssueGroupCount(locale, count)}
        </span>
      </h4>
      {count > 0 ? (
        <ul className="issues-list">
          {group.issues.map((issue) => (
            <IssueSummaryRow
              key={issue.number}
              locale={locale}
              projectId={projectId}
              issue={issue}
              isSelected={
                selectedIssue !== null &&
                selectedIssue.projectId === projectId &&
                selectedIssue.number === issue.number
              }
              onSelectIssue={onSelectIssue}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function IssuesProjectBody(props: {
  readonly locale: Locale;
  readonly projectId: ProjectId;
  readonly entry: IssuesProjectEntryState;
  readonly selectedIssue: SelectedIssueTarget | null;
  readonly onSelectIssue: ((target: SelectedIssueTarget) => void) | undefined;
  readonly onRetry: () => void;
}): ReactElement {
  const { locale, projectId, entry, selectedIssue, onSelectIssue, onRetry } = props;

  if (entry.status === "loading") {
    return (
      <p className="ci-state-note" role="status">
        {t(locale, "board.issues_loading")}
      </p>
    );
  }

  if (entry.status === "error") {
    const message =
      entry.failure.kind === "github"
        ? formatGithubErrorLabel(locale, entry.failure.reason)
        : formatBoardApiError(locale, entry.failure.code);

    return (
      <div className="ci-project-error" role="alert">
        <p className="ci-inline-error">{message}</p>
        <button
          type="button"
          className="ci-action-button"
          disabled={entry.isRefreshing}
          onClick={onRetry}
        >
          {t(locale, "board.ci_retry")}
        </button>
      </div>
    );
  }

  return (
    <div className="issues-groups">
      {entry.truncated ? (
        <p className="issues-truncated-note" role="status">
          {t(locale, "board.issues_truncated")}
        </p>
      ) : null}
      {entry.groups.map((group) => (
        <IssueGroupSection
          key={group.key}
          locale={locale}
          projectId={projectId}
          group={group}
          selectedIssue={selectedIssue}
          onSelectIssue={onSelectIssue}
        />
      ))}
    </div>
  );
}

function IssuesProjectCard(props: {
  readonly locale: Locale;
  readonly project: IssuesProjectOption;
  readonly entry: IssuesProjectEntryState;
  readonly selectedIssue: SelectedIssueTarget | null;
  readonly onSelectIssue: ((target: SelectedIssueTarget) => void) | undefined;
  readonly onRetry: () => void;
}): ReactElement {
  const { locale, project, entry, selectedIssue, onSelectIssue, onRetry } = props;
  const headingId = useId();

  return (
    <section
      className="ci-project-card"
      aria-labelledby={headingId}
      data-testid={`issues-project-${project.id}`}
    >
      <header className="ci-project-header">
        <h3 id={headingId} className="ci-project-name">
          {t(locale, "board.project_title", { name: project.name })}
        </h3>
      </header>
      <IssuesProjectBody
        locale={locale}
        projectId={project.id}
        entry={entry}
        selectedIssue={selectedIssue}
        onSelectIssue={onSelectIssue}
        onRetry={onRetry}
      />
    </section>
  );
}

function IssuesPageContent(props: {
  readonly locale: Locale;
  readonly showProjectSections: boolean;
  readonly targetProjects: readonly IssuesProjectOption[];
  readonly entriesById: Readonly<Record<string, IssuesProjectEntryState>>;
  readonly selectedIssue: SelectedIssueTarget | null;
  readonly onSelectIssue: ((target: SelectedIssueTarget) => void) | undefined;
  readonly onRetryProject: (projectId: ProjectId) => void;
}): ReactElement {
  const {
    locale,
    showProjectSections,
    targetProjects,
    entriesById,
    selectedIssue,
    onSelectIssue,
    onRetryProject,
  } = props;

  if (targetProjects.length === 0) {
    return (
      <p className="ci-state-note">{t(locale, "board.ci_no_github_projects")}</p>
    );
  }

  if (showProjectSections) {
    return (
      <div className="ci-project-list">
        {targetProjects.map((project) => (
          <IssuesProjectCard
            key={project.id}
            locale={locale}
            project={project}
            entry={entriesById[project.id] ?? DEFAULT_LOADING_STATE}
            selectedIssue={selectedIssue}
            onSelectIssue={onSelectIssue}
            onRetry={() => {
              onRetryProject(project.id);
            }}
          />
        ))}
      </div>
    );
  }

  return (
    <div className="issues-single-project">
      {targetProjects.map((project) => (
        <IssuesProjectBody
          key={project.id}
          locale={locale}
          projectId={project.id}
          entry={entriesById[project.id] ?? DEFAULT_LOADING_STATE}
          selectedIssue={selectedIssue}
          onSelectIssue={onSelectIssue}
          onRetry={() => {
            onRetryProject(project.id);
          }}
        />
      ))}
    </div>
  );
}

/** Left-sidebar Issues view showing GitHub issues grouped into five fixed progress buckets. */
export function SidebarIssuesPage(props: SidebarIssuesPageProps): ReactElement {
  const { targetProjects, entriesById, isBusy, refreshAll, retryProject } =
    useIssuesList({
      apiBundle: props.apiBundle,
      projects: props.projects,
      selectedProjectId: props.selectedProjectId,
      onUnauthorized: props.onUnauthorized,
      onVersionMismatch: props.onVersionMismatch,
    });

  return (
    <section className="sidebar-issues-page" data-testid="sidebar-issues-page">
      <div className="ci-toolbar">
        <div className="ci-toolbar-filter">{props.projectFilter}</div>
        <button
          type="button"
          className="ci-action-button"
          disabled={isBusy}
          onClick={refreshAll}
        >
          {t(props.locale, "board.ci_refresh")}
        </button>
      </div>
      <IssuesPageContent
        locale={props.locale}
        showProjectSections={props.selectedProjectId === null}
        targetProjects={targetProjects}
        entriesById={entriesById}
        selectedIssue={props.selectedIssue ?? null}
        onSelectIssue={props.onSelectIssue}
        onRetryProject={retryProject}
      />
    </section>
  );
}
