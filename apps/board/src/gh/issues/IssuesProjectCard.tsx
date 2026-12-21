import { ISSUE_GROUP_KEYS, type IssueGroup, type IssueGroupKey } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { Fragment, useId, type ReactElement } from "react";
import { DetailedErrorAlert } from "../../shared/errors/DetailedErrorAlert.tsx";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import {
  ISSUES_ACTION_BUTTON_CLASS,
  formatIssueGroupCount,
  formatIssueGroupLabel,
  formatIssuesFailureMessage,
} from "./issues-labels.ts";
import type { IssuesProjectEntryState, IssuesProjectOption } from "./use-issues-list.ts";

/** Returns the five fixed issue groups strictly ordered by `ISSUE_GROUP_KEYS`. */
export function orderIssueGroups(groups: readonly IssueGroup[]): readonly IssueGroup[] {
  return ISSUE_GROUP_KEYS.map(
    (key) => groups.find((group) => group.key === key) ?? { key, issues: [] },
  );
}

function IssueSummaryPill(props: {
  readonly locale: Locale;
  readonly groupKey: IssueGroupKey;
  readonly count: number;
}): ReactElement {
  const { locale, groupKey, count } = props;
  const isWaiting = groupKey === "waiting_on_owner";
  const pillClass = isWaiting
    ? "inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border border-warning-border bg-status-waiting-bg px-2 py-0.5 text-caption leading-tight font-medium text-status-waiting-fg"
    : "inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border border-border-subtle bg-bg-raised px-2 py-0.5 text-caption leading-tight font-medium text-text-secondary";
  const countClass = isWaiting
    ? "shrink-0 font-mono font-semibold text-status-waiting-fg tabular-nums"
    : "shrink-0 font-mono font-semibold text-text-primary tabular-nums";
  const label = formatIssueGroupLabel(locale, groupKey);
  const countText = formatIssueGroupCount(locale, count);
  return (
    <span className={pillClass}>
      <span className="min-w-0 wrap-anywhere">{label}</span> <span className={countClass}>{countText}</span>
    </span>
  );
}

function ProjectHeaderTitleRow(props: {
  readonly locale: Locale;
  readonly projectName: string;
  readonly isExpanded: boolean;
}): ReactElement {
  const { locale, projectName, isExpanded } = props;
  return (
    <span className="flex w-full max-w-full min-w-0 items-center gap-2">
      <span aria-hidden="true" className="inline-flex size-4 shrink-0 items-center justify-center text-text-muted">
        <span className={mergeClassNames("disclosure-chevron", isExpanded && "disclosure-chevron--open")} />
      </span>
      <span className="min-w-0 flex-1 truncate text-project leading-tight font-bold text-text-primary">
        {t(locale, "board.project_title", { name: projectName })}
      </span>
    </span>
  );
}

function ProjectHeaderNonErrorSummary(props: {
  readonly locale: Locale;
  readonly entry: Exclude<IssuesProjectEntryState, { readonly status: "error" }>;
}): ReactElement {
  const { locale, entry } = props;
  if (entry.status === "loading") {
    return (
      <Fragment> <span className="flex w-full max-w-full min-w-0 items-center pl-6 text-caption leading-tight text-text-muted">{t(locale, "board.issues_loading")}</span></Fragment>
    );
  }
  const nonZeroGroups = orderIssueGroups(entry.groups).filter((group) => group.issues.length > 0);
  if (nonZeroGroups.length === 0) {
    return (
      <Fragment> <span className="flex w-full max-w-full min-w-0 items-center pl-6 text-caption leading-tight text-text-muted">{t(locale, "board.issues_empty")}</span></Fragment>
    );
  }
  return (
    <span className="flex w-full max-w-full min-w-0 flex-wrap items-center gap-1.5 pl-6">
      {nonZeroGroups.map((group) => (
        <Fragment key={group.key}> <IssueSummaryPill locale={locale} groupKey={group.key} count={group.issues.length} /></Fragment>
      ))}
    </span>
  );
}

function ProjectDetailedErrorHeader(props: {
  readonly locale: Locale;
  readonly headingId: string;
  readonly panelId: string;
  readonly projectName: string;
  readonly isExpanded: boolean;
  readonly detail: NonNullable<Extract<IssuesProjectEntryState, { readonly status: "error" }>["failure"] & { readonly kind: "api" }>["detail"];
  readonly retryButton: ReactElement;
  readonly onToggle: () => void;
}): ReactElement {
  return (
    <div className="flex w-full max-w-full min-w-0 flex-col gap-2 rounded-xl border border-danger-border bg-danger-bg p-2">
      <div className="flex w-full max-w-full min-w-0 items-center justify-between gap-2">
        <h3 id={props.headingId} className="m-0 min-w-0 flex-1">
          <button
            type="button" aria-expanded={props.isExpanded} aria-controls={props.panelId} onClick={props.onToggle}
            className="box-border flex min-h-(--size-quote-btn-min) w-full max-w-full min-w-0 cursor-pointer appearance-none items-center rounded-lg border-0 bg-transparent px-2 py-1 text-left transition-colors hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
          >
            <ProjectHeaderTitleRow locale={props.locale} projectName={props.projectName} isExpanded={props.isExpanded} />
          </button>
        </h3>
        {props.retryButton}
      </div>
      {props.detail !== undefined && props.detail !== null ? (
        <DetailedErrorAlert locale={props.locale} detail={props.detail} variant="inline" />
      ) : null}
    </div>
  );
}

function ProjectErrorHeader(props: {
  readonly locale: Locale;
  readonly headingId: string;
  readonly panelId: string;
  readonly projectName: string;
  readonly isExpanded: boolean;
  readonly entry: Extract<IssuesProjectEntryState, { readonly status: "error" }>;
  readonly onToggle: () => void;
  readonly onRetry: () => void;
}): ReactElement {
  const { locale, headingId, panelId, projectName, isExpanded, entry, onToggle, onRetry } = props;
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  const internalDetail =
    entry.failure.kind === "api" && entry.failure.code === "INTERNAL_ERROR" ? (entry.failure.detail ?? null) : null;
  const retryButton = (
    <button
      type="button"
      className={mergeClassNames(ISSUES_ACTION_BUTTON_CLASS, "min-h-(--size-quote-btn-min) md:min-h-0")}
      disabled={entry.isRefreshing}
      onClick={onRetry}
    >
      {t(locale, "board.ci_retry")}
    </button>
  );
  if (internalDetail !== null) {
    return (
      <ProjectDetailedErrorHeader
        locale={locale} headingId={headingId} panelId={panelId} projectName={projectName}
        isExpanded={isExpanded} detail={internalDetail} retryButton={retryButton} onToggle={onToggle}
      />
    );
  }
  const errorText = formatIssuesFailureMessage(locale, entry.failure, { suppressTailscaleHint });
  return (
    <div
      role="alert"
      className="box-border flex w-full max-w-full min-w-0 flex-col gap-2 rounded-xl border border-danger-border bg-danger-bg p-2 md:flex-row md:items-center"
    >
      <h3 id={headingId} className="m-0 w-full max-w-full min-w-0 md:flex-1">
        <button
          type="button" aria-expanded={isExpanded} aria-controls={panelId} onClick={onToggle}
          className="box-border flex min-h-(--size-quote-btn-min) w-full max-w-full min-w-0 cursor-pointer appearance-none flex-col items-start gap-1 rounded-lg border-0 bg-transparent px-2 py-1 text-left transition-colors hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
        >
          <ProjectHeaderTitleRow locale={locale} projectName={projectName} isExpanded={isExpanded} />
          <Fragment> <span className="min-w-0 pl-6 text-caption leading-body wrap-anywhere text-danger-fg">{errorText}</span></Fragment>
        </button>
      </h3>
      <div className="flex shrink-0 items-center pl-8 md:pr-1 md:pl-0">{retryButton}</div>
    </div>
  );
}

export interface IssuesProjectCardProps {
  readonly locale: Locale;
  readonly project: IssuesProjectOption;
  readonly entry: IssuesProjectEntryState;
  readonly isExpanded: boolean;
  readonly onToggle: () => void;
  readonly onRetry: () => void;
  readonly renderReadyBody: (groups: readonly IssueGroup[], truncated: boolean) => ReactElement;
}

/** Collapsible project card in the Issues "All projects" view with inline group-count summary. */
export function IssuesProjectCard(props: IssuesProjectCardProps): ReactElement {
  const { locale, project, entry, isExpanded, onToggle, onRetry, renderReadyBody } = props;
  const headingId = useId();
  const panelId = useId();
  return (
    <section
      aria-labelledby={headingId}
      data-testid={`issues-project-${project.id}`}
      className="flex w-full max-w-full min-w-0 shrink-0 flex-col gap-2"
    >
      {entry.status === "error" ? (
        <ProjectErrorHeader
          locale={locale}
          headingId={headingId}
          panelId={panelId}
          projectName={project.name}
          isExpanded={isExpanded}
          entry={entry}
          onToggle={onToggle}
          onRetry={onRetry}
        />
      ) : (
        <h3 id={headingId} className="m-0 w-full max-w-full min-w-0">
          <button
            type="button"
            aria-expanded={isExpanded}
            aria-controls={panelId}
            onClick={onToggle}
            className="box-border flex min-h-(--size-quote-btn-min) w-full max-w-full min-w-0 cursor-pointer appearance-none flex-col items-start gap-1.5 rounded-xl border border-border-subtle bg-bg-subtle px-3 py-2 text-left transition-colors hover:border-border-strong hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
          >
            <ProjectHeaderTitleRow locale={locale} projectName={project.name} isExpanded={isExpanded} />
            <ProjectHeaderNonErrorSummary locale={locale} entry={entry} />
          </button>
        </h3>
      )}
      <div
        id={panelId}
        hidden={!isExpanded}
        className={isExpanded ? "flex w-full max-w-full min-w-0 flex-col gap-2" : "hidden"}
      >
        {entry.status === "ready" ? renderReadyBody(entry.groups, entry.truncated) : null}
      </div>
    </section>
  );
}
