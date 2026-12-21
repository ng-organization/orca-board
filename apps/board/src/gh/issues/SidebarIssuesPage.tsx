import type { IssueGroup, IssueGroupKey, IssueSummary, ProjectId } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useId, type ReactElement } from "react";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { DetailedErrorAlert } from "../../shared/errors/DetailedErrorAlert.tsx";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import { formatCiTextValue } from "../ci/ci-labels.ts";
import { IssuesProjectCard, orderIssueGroups } from "./IssuesProjectCard.tsx";
import {
  ISSUES_ACTION_BUTTON_CLASS, buildIssueSummaryMetaParts, formatIssueGroupCount,
  formatIssueGroupLabel, formatIssueNumber, formatIssuesFailureMessage,
} from "./issues-labels.ts";
import type { SelectedIssueTarget } from "./use-issue-detail.ts";
import { useIssuesExpandedProjects } from "./use-issues-expanded-projects.ts";
import { useIssuesList, type IssuesProjectEntryState, type IssuesProjectOption } from "./use-issues-list.ts";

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

const GROUP_DOT_CLASS: Readonly<Record<IssueGroupKey, string>> = {
  waiting_on_owner: "size-2 shrink-0 rounded-full bg-status-waiting-fg",
  in_progress: "size-2 shrink-0 rounded-full bg-status-working-fg",
  pr_open: "size-2 shrink-0 rounded-full bg-status-reply-fg",
  not_started: "size-2 shrink-0 rounded-full bg-border-strong",
  recently_closed: "size-2 shrink-0 rounded-full border border-border-strong bg-transparent",
};

const GROUP_TITLE_CLASS: Readonly<Record<IssueGroupKey, string>> = {
  waiting_on_owner: "text-status-waiting-fg",
  in_progress: "text-text-secondary",
  pr_open: "text-text-secondary",
  not_started: "text-text-muted",
  recently_closed: "text-text-muted",
};

function IssueRowMetaLine(props: { readonly locale: Locale; readonly parts: readonly LocalizedText[] }): ReactElement | null {
  if (props.parts.length === 0) return null;
  const separator = t(props.locale, "conversation.header_meta_separator");
  return (
    <span className="flex w-full max-w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-caption leading-tight text-text-muted">
      {props.parts.map((part, index) => (
        <span key={`${String(index)}-${part}`} className="inline-flex min-w-0 items-center gap-1.5">
          {index > 0 ? <span aria-hidden="true" className="shrink-0">{separator}</span> : null}
          <span className="min-w-0 wrap-anywhere">{part}</span>
        </span>
      ))}
    </span>
  );
}

function IssueSummaryRow(props: {
  readonly locale: Locale;
  readonly projectId: ProjectId;
  readonly issue: IssueSummary;
  readonly isSelected: boolean;
  readonly onSelectIssue: ((target: SelectedIssueTarget) => void) | undefined;
}): ReactElement {
  const { locale, projectId, issue, isSelected, onSelectIssue } = props;
  const metaParts = buildIssueSummaryMetaParts(locale, issue);
  return (
    <li className="min-w-0 max-w-full py-0.5 first:pt-0 last:pb-0">
      <button
        type="button"
        aria-current={isSelected ? "true" : undefined}
        onClick={() => { onSelectIssue?.({ projectId, number: issue.number }); }}
        className={mergeClassNames(
          "box-border flex w-full max-w-full min-w-0 cursor-pointer appearance-none flex-col gap-0.5 rounded-lg border-0 px-2 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
          isSelected ? "bg-bg-selected" : "bg-transparent hover:bg-bg-hover",
        )}
      >
        <span className="flex w-full max-w-full min-w-0 items-baseline gap-2">
          <span className="shrink-0 font-mono text-caption leading-body whitespace-nowrap text-text-muted tabular-nums">
            {formatIssueNumber(locale, issue.number)}
          </span>
          <span className="min-w-0 flex-1 text-agent leading-body font-medium wrap-anywhere text-text-primary">
            {formatCiTextValue(locale, issue.title)}
          </span>
        </span>
        <IssueRowMetaLine locale={locale} parts={metaParts} />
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
    <section aria-labelledby={headingId} className="flex w-full max-w-full min-w-0 flex-col gap-1 rounded-xl bg-bg-subtle px-3 py-2">
      <h4
        id={headingId}
        className={mergeClassNames(
          "m-0 flex min-w-0 items-center justify-between gap-2 px-1 py-0.5 text-caption leading-tight font-semibold",
          GROUP_TITLE_CLASS[group.key],
        )}
      >
        <span className="inline-flex min-w-0 items-center gap-2">
          <span aria-hidden="true" className={GROUP_DOT_CLASS[group.key]} />
          <span className="min-w-0 wrap-anywhere">{formatIssueGroupLabel(locale, group.key)}</span>
        </span>
        <span className="shrink-0 font-mono text-caption leading-tight font-medium text-text-muted tabular-nums">
          {formatIssueGroupCount(locale, count)}
        </span>
      </h4>
      {count > 0 ? (
        <ul className="m-0 flex w-full max-w-full min-w-0 list-none flex-col divide-y divide-border-subtle p-0">
          {group.issues.map((issue) => (
            <IssueSummaryRow
              key={issue.number} locale={locale} projectId={projectId} issue={issue}
              isSelected={selectedIssue !== null && selectedIssue.projectId === projectId && selectedIssue.number === issue.number}
              onSelectIssue={onSelectIssue}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function IssuesReadyGroups(props: {
  readonly locale: Locale;
  readonly projectId: ProjectId;
  readonly groups: readonly IssueGroup[];
  readonly truncated: boolean;
  readonly selectedIssue: SelectedIssueTarget | null;
  readonly onSelectIssue: ((target: SelectedIssueTarget) => void) | undefined;
}): ReactElement {
  const { locale, projectId, groups, truncated, selectedIssue, onSelectIssue } = props;
  const orderedGroups = orderIssueGroups(groups);
  return (
    <div className="flex w-full max-w-full min-w-0 flex-col gap-2">
      {truncated ? (
        <p role="status" className="m-0 rounded-lg border border-warning-border bg-status-waiting-bg px-3 py-2 text-caption leading-body wrap-anywhere text-status-waiting-fg">
          {t(locale, "board.issues_truncated")}
        </p>
      ) : null}
      {orderedGroups.map((group) => (
        <IssueGroupSection
          key={group.key} locale={locale} projectId={projectId} group={group}
          selectedIssue={selectedIssue} onSelectIssue={onSelectIssue}
        />
      ))}
    </div>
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
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  if (entry.status === "loading") {
    return <p role="status" className="m-0 rounded-xl bg-bg-subtle px-3 py-3 text-agent leading-body text-text-muted">{t(locale, "board.issues_loading")}</p>;
  }
  if (entry.status === "error") {
    const retryBtn = (
      <button type="button" className={ISSUES_ACTION_BUTTON_CLASS} disabled={entry.isRefreshing} onClick={onRetry}>{t(locale, "board.ci_retry")}</button>
    );
    if (entry.failure.kind === "api" && entry.failure.code === "INTERNAL_ERROR" && entry.failure.detail !== undefined && entry.failure.detail !== null) {
      return <DetailedErrorAlert locale={locale} detail={entry.failure.detail} variant="card" trailingAction={retryBtn} />;
    }
    return (
      <div role="alert" className="flex w-full max-w-full min-w-0 flex-col items-start gap-2 rounded-xl border border-danger-border bg-danger-bg px-3 py-3">
        <p className="m-0 min-w-0 text-agent leading-body wrap-anywhere text-danger-fg">{formatIssuesFailureMessage(locale, entry.failure, { suppressTailscaleHint })}</p>
        {retryBtn}
      </div>
    );
  }
  return (
    <IssuesReadyGroups
      locale={locale} projectId={projectId} groups={entry.groups} truncated={entry.truncated}
      selectedIssue={selectedIssue} onSelectIssue={onSelectIssue}
    />
  );
}

function IssuesPageContent(props: {
  readonly locale: Locale;
  readonly showProjectSections: boolean;
  readonly targetProjects: readonly IssuesProjectOption[];
  readonly entriesById: Readonly<Record<string, IssuesProjectEntryState>>;
  readonly expandedProjectIds: ReadonlySet<string>;
  readonly onToggleProject: (projectId: ProjectId) => void;
  readonly selectedIssue: SelectedIssueTarget | null;
  readonly onSelectIssue: ((target: SelectedIssueTarget) => void) | undefined;
  readonly onRetryProject: (projectId: ProjectId) => void;
}): ReactElement {
  const {
    locale, showProjectSections, targetProjects, entriesById,
    expandedProjectIds, onToggleProject, selectedIssue, onSelectIssue, onRetryProject,
  } = props;
  if (targetProjects.length === 0) {
    return <p className="m-0 px-1 py-3 text-body leading-body text-text-muted">{t(locale, "board.ci_no_github_projects")}</p>;
  }
  if (showProjectSections) {
    return (
      <div className="flex w-full max-w-full min-w-0 shrink-0 flex-col gap-3">
        {targetProjects.map((project) => (
          <IssuesProjectCard
            key={project.id} locale={locale} project={project}
            entry={entriesById[project.id] ?? DEFAULT_LOADING_STATE}
            isExpanded={expandedProjectIds.has(project.id)}
            onToggle={() => { onToggleProject(project.id); }}
            onRetry={() => { onRetryProject(project.id); }}
            renderReadyBody={(groups, truncated) => (
              <IssuesReadyGroups
                locale={locale} projectId={project.id} groups={groups} truncated={truncated}
                selectedIssue={selectedIssue} onSelectIssue={onSelectIssue}
              />
            )}
          />
        ))}
      </div>
    );
  }
  return (
    <div className="flex w-full max-w-full min-w-0 shrink-0 flex-col gap-2">
      {targetProjects.map((project) => (
        <IssuesProjectBody
          key={project.id} locale={locale} projectId={project.id}
          entry={entriesById[project.id] ?? DEFAULT_LOADING_STATE}
          selectedIssue={selectedIssue} onSelectIssue={onSelectIssue}
          onRetry={() => { onRetryProject(project.id); }}
        />
      ))}
    </div>
  );
}

/** Main-stage Issues view showing GitHub issues grouped into five fixed progress buckets. */
export function SidebarIssuesPage(props: SidebarIssuesPageProps): ReactElement {
  const showProjectSections = props.selectedProjectId === null;
  const selectedIssue = props.selectedIssue ?? null;
  const { targetProjects, entriesById, isBusy, refreshAll, retryProject } = useIssuesList({
    apiBundle: props.apiBundle, projects: props.projects, selectedProjectId: props.selectedProjectId,
    onUnauthorized: props.onUnauthorized, onVersionMismatch: props.onVersionMismatch,
  });
  const { expandedProjectIds, toggleProject } = useIssuesExpandedProjects({ selectedIssue, showProjectSections });
  return (
    <section data-testid="sidebar-issues-page" className="box-border flex w-full max-w-full min-w-0 shrink-0 flex-col gap-3 px-3 pt-3 pb-4">
      <div className="flex w-full max-w-full min-w-0 items-center gap-2">
        <div className="min-w-0 flex-1">{props.projectFilter}</div>
        <button type="button" className={ISSUES_ACTION_BUTTON_CLASS} disabled={isBusy} onClick={refreshAll}>
          {t(props.locale, "board.ci_refresh")}
        </button>
      </div>
      <IssuesPageContent
        locale={props.locale} showProjectSections={showProjectSections} targetProjects={targetProjects}
        entriesById={entriesById} expandedProjectIds={expandedProjectIds} onToggleProject={toggleProject}
        selectedIssue={selectedIssue} onSelectIssue={props.onSelectIssue} onRetryProject={retryProject}
      />
    </section>
  );
}
