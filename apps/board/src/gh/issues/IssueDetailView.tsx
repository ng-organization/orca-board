import type {
  AgentId, AgentSummary, IssueComment, IssueDetail, IssuePullRequest,
  IssueWorkGroup, IssueWorkGroupAgent, ProjectGroup, ProjectId,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useEffect, useId, type ReactElement } from "react";
import { formatAgentDisplayName } from "../../agents/state/labels.ts";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { DetailedErrorAlert } from "../../shared/errors/DetailedErrorAlert.tsx";
import { SafeMarkdown } from "../../shared/shell/SafeMarkdown.tsx";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import { AgentStatusBadge } from "../../terminals/tree/TerminalTreeParts.tsx";
import { formatCiTextValue } from "../ci/ci-labels.ts";
import {
  ISSUES_ACTION_BUTTON_CLASS, formatIssueCommentsHeading, formatIssueNumber,
  formatIssuePrNumber, formatIssueTimestamp, formatIssuesFailureMessage, formatWorkGroupAgentStatus,
} from "./issues-labels.ts";
import { useIssueDetail, type IssueDetailEntryState, type SelectedIssueTarget } from "./use-issue-detail.ts";

const SECTION_CLASS = "flex w-full max-w-full min-w-0 flex-col gap-2 border-t border-border-subtle pt-4";
const SECTION_HEADING_CLASS = "m-0 text-caption leading-tight font-semibold text-text-muted";

function IssueMarkdown(props: { readonly locale: Locale; readonly content: string; readonly isComment?: boolean }): ReactElement {
  return (
    <SafeMarkdown
      locale={props.locale}
      className={props.isComment === true ? "issue-comment-markdown" : "issue-markdown"}
      content={formatCiTextValue(props.locale, props.content)}
    />
  );
}

function findAgentInProjects(projects: readonly ProjectGroup[], agentId: AgentId): AgentSummary | null {
  for (const project of projects) {
    for (const agent of project.agents) if (agent.id === agentId) return agent;
  }
  return null;
}

function findProjectName(projects: readonly ProjectGroup[], projectId: ProjectId): string | null {
  for (const project of projects) if (project.id === projectId) return project.name;
  return null;
}

function useEscapeToClose(onClose: () => void): void {
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => { window.removeEventListener("keydown", handleKeyDown); };
  }, [onClose]);
}

function IssueDetailHeader(props: {
  readonly locale: Locale; readonly issueNumber: number; readonly detail: IssueDetail | null; readonly onClose: () => void;
}): ReactElement {
  const { locale, issueNumber, detail, onClose } = props;
  return (
    <header className="relative z-10 flex w-full max-w-full min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-bg-page px-3 py-2">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <button
          type="button" data-testid="issue-detail-close" onClick={onClose}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-border-subtle bg-bg-subtle px-3 py-1.5 text-caption leading-tight font-medium whitespace-nowrap text-text-primary transition-colors hover:border-border-strong hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-3.5 shrink-0">
            <polyline points="15 18 9 12 15 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span>{t(locale, "board.issues_detail_close")}</span>
        </button>
        <span className="min-w-0 truncate font-mono text-project leading-tight font-semibold text-text-primary tabular-nums">
          {formatIssueNumber(locale, issueNumber)}
        </span>
      </div>
      {detail !== null ? (
        <a className={ISSUES_ACTION_BUTTON_CLASS} href={detail.url} target="_blank" rel="noopener noreferrer">
          <span>{t(locale, "board.issues_open_on_github")}</span>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-3.5 shrink-0 text-text-secondary">
            <path d="M7 17L17 7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            <polyline points="8 7 17 7 17 16" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </a>
      ) : null}
    </header>
  );
}

function IssuePullRequestsSection(props: { readonly locale: Locale; readonly pullRequests: readonly IssuePullRequest[] }): ReactElement | null {
  const headingId = useId();
  if (props.pullRequests.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className={SECTION_CLASS}>
      <h3 id={headingId} className={SECTION_HEADING_CLASS}>{t(props.locale, "board.issues_detail_prs_heading")}</h3>
      <ul className="m-0 flex w-full max-w-full min-w-0 list-none flex-col gap-1.5 p-0">
        {props.pullRequests.map((pr) => (
          <li key={pr.number} className="min-w-0 max-w-full">
            <a
              href={pr.url} target="_blank" rel="noopener noreferrer"
              className="flex w-full max-w-full min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl bg-bg-subtle px-3 py-2 text-agent leading-tight text-text-primary no-underline transition-colors hover:bg-bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
            >
              <span className="min-w-0 font-mono font-semibold wrap-anywhere text-accent">{formatIssuePrNumber(props.locale, pr.number)}</span>
              {pr.isDraft ? (
                <span className="inline-flex shrink-0 items-center rounded-full bg-bg-raised px-2 py-0.5 text-caption leading-tight font-medium whitespace-nowrap text-text-muted">
                  {t(props.locale, "board.issues_pr_draft")}
                </span>
              ) : null}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

function IssueWorkGroupAgentRow(props: {
  readonly locale: Locale; readonly member: IssueWorkGroupAgent; readonly summary: AgentSummary | null; readonly onOpenAgent: (agentId: AgentId) => void;
}): ReactElement {
  const { locale, member, summary, onOpenAgent } = props;
  const displayName = summary !== null ? formatAgentDisplayName(locale, summary) : t(locale, "board.agent_exited_fallback_name");
  const waitingKind = member.status === "waiting" && summary?.status === "waiting" ? summary.waitingKind : null;
  const statusLabel = formatWorkGroupAgentStatus(locale, member.status, summary);
  return (
    <li className="min-w-0 max-w-full">
      <button
        type="button" aria-label={t(locale, "board.open_conversation_aria", { name: displayName })}
        onClick={() => { onOpenAgent(member.id); }}
        className="box-border flex w-full max-w-full min-w-0 cursor-pointer appearance-none flex-wrap items-center justify-between gap-2 rounded-lg border-0 bg-transparent px-2 py-1.5 text-left text-agent leading-body text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
      >
        <span className="min-w-0 flex-1 font-medium wrap-anywhere">{t(locale, "board.agent_name", { name: displayName })}</span>
        <AgentStatusBadge status={member.status} waitingKind={waitingKind} label={statusLabel} />
      </button>
    </li>
  );
}

function IssueWorkGroupsSection(props: {
  readonly locale: Locale; readonly workGroups: readonly IssueWorkGroup[]; readonly projects: readonly ProjectGroup[]; readonly onOpenAgent: (agentId: AgentId) => void;
}): ReactElement | null {
  const headingId = useId();
  if (props.workGroups.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className={SECTION_CLASS}>
      <h3 id={headingId} className={SECTION_HEADING_CLASS}>{t(props.locale, "board.issues_detail_work_groups_heading")}</h3>
      <div className="flex w-full max-w-full min-w-0 flex-col gap-2">
        {props.workGroups.map((group) => (
          <div key={group.name} className="flex w-full max-w-full min-w-0 flex-col gap-1 rounded-xl bg-bg-subtle px-3 py-2">
            <div className="px-1 py-0.5 font-mono text-caption leading-tight font-semibold wrap-anywhere text-text-secondary">
              {formatCiTextValue(props.locale, group.name)}
            </div>
            {group.agents.length > 0 ? (
              <ul className="m-0 flex w-full max-w-full min-w-0 list-none flex-col divide-y divide-border-subtle p-0">
                {group.agents.map((member) => (
                  <IssueWorkGroupAgentRow
                    key={member.id} locale={props.locale} member={member}
                    summary={findAgentInProjects(props.projects, member.id)} onOpenAgent={props.onOpenAgent}
                  />
                ))}
              </ul>
            ) : null}
          </div>
        ))}
      </div>
    </section>
  );
}

function keyIssueComments(comments: readonly IssueComment[]) {
  const counts = new Map<string, number>();
  return comments.map((comment) => {
    const base = `${comment.author}\0${comment.createdAt}`;
    const count = (counts.get(base) ?? 0) + 1;
    counts.set(base, count);
    return { key: `${base}\0${String(count)}`, comment };
  });
}

function IssueCommentsSection(props: { readonly locale: Locale; readonly comments: readonly IssueComment[] }): ReactElement | null {
  const headingId = useId();
  if (props.comments.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className={SECTION_CLASS}>
      <h3 id={headingId} className={SECTION_HEADING_CLASS}>{formatIssueCommentsHeading(props.locale, props.comments.length)}</h3>
      <ol className="m-0 flex w-full max-w-full min-w-0 list-none flex-col divide-y divide-border-subtle p-0">
        {keyIssueComments(props.comments).map(({ key, comment }) => (
          <li key={key} className="flex w-full max-w-full min-w-0 flex-col gap-1.5 py-3 first:pt-1 last:pb-0">
            <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
              <span className="min-w-0 text-caption leading-tight font-semibold wrap-anywhere text-text-primary">
                {formatCiTextValue(props.locale, comment.author)}
              </span>
              <time className="shrink-0 text-caption leading-tight text-text-muted tabular-nums" dateTime={comment.createdAt}>
                {formatIssueTimestamp(props.locale, comment.createdAt)}
              </time>
            </div>
            <IssueMarkdown locale={props.locale} content={comment.body} isComment />
          </li>
        ))}
      </ol>
    </section>
  );
}

function IssueDetailTitleBlock(props: { readonly locale: Locale; readonly projectName: string | null; readonly detail: IssueDetail }): ReactElement {
  const { locale, projectName, detail } = props;
  return (
    <div className="flex w-full max-w-full min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-caption leading-tight text-text-muted">
        {projectName !== null ? (
          <>
            <span className="min-w-0 wrap-anywhere">{t(locale, "board.project_title", { name: projectName })}</span>
            <span aria-hidden="true" className="shrink-0">{t(locale, "conversation.header_meta_separator")}</span>
          </>
        ) : null}
        <span className="shrink-0 font-mono tabular-nums">{formatIssueNumber(locale, detail.number)}</span>
      </div>
      <h2 className="m-0 w-full max-w-full min-w-0 text-project leading-body font-bold wrap-anywhere text-text-primary">
        {formatCiTextValue(locale, detail.title)}
      </h2>
    </div>
  );
}

function IssueDetailBody(props: {
  readonly locale: Locale; readonly entry: IssueDetailEntryState; readonly projectName: string | null;
  readonly projects: readonly ProjectGroup[]; readonly onRetry: () => void; readonly onOpenAgent: (agentId: AgentId) => void;
}): ReactElement {
  const { locale, entry, projectName, projects, onRetry, onOpenAgent } = props;
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  if (entry.status === "loading") {
    return <p role="status" className="m-0 rounded-xl bg-bg-subtle px-4 py-4 text-agent leading-body text-text-muted">{t(locale, "board.issues_detail_loading")}</p>;
  }
  if (entry.status === "error") {
    const retryBtn = <button type="button" className={ISSUES_ACTION_BUTTON_CLASS} onClick={onRetry}>{t(locale, "board.ci_retry")}</button>;
    if (entry.failure.kind === "api" && entry.failure.code === "INTERNAL_ERROR" && entry.failure.detail !== undefined && entry.failure.detail !== null) {
      return <DetailedErrorAlert locale={locale} detail={entry.failure.detail} variant="card" trailingAction={retryBtn} />;
    }
    return (
      <div role="alert" className="flex w-full max-w-full min-w-0 flex-col items-start gap-2 rounded-xl border border-danger-border bg-danger-bg px-4 py-3">
        <p className="m-0 min-w-0 text-agent leading-body wrap-anywhere text-danger-fg">{formatIssuesFailureMessage(locale, entry.failure, { suppressTailscaleHint })}</p>
        {retryBtn}
      </div>
    );
  }
  const { detail } = entry;
  return (
    <div className="flex w-full max-w-full min-w-0 flex-col gap-4">
      <IssueDetailTitleBlock locale={locale} projectName={projectName} detail={detail} />
      <div className="w-full max-w-full min-w-0">
        {detail.body.trim().length > 0
          ? <IssueMarkdown locale={locale} content={detail.body} />
          : <p className="m-0 text-body leading-body text-text-muted">{t(locale, "board.issues_detail_no_body")}</p>}
      </div>
      <IssuePullRequestsSection locale={locale} pullRequests={detail.pullRequests} />
      <IssueWorkGroupsSection locale={locale} workGroups={detail.workGroups} projects={projects} onOpenAgent={onOpenAgent} />
      <IssueCommentsSection locale={locale} comments={detail.comments} />
    </div>
  );
}

export interface IssueDetailViewProps {
  readonly locale: Locale; readonly apiBundle: BoardApiClientBundle; readonly target: SelectedIssueTarget;
  readonly projects: readonly ProjectGroup[]; readonly alertsNode?: ReactElement | null | undefined;
  readonly onClose: () => void; readonly onOpenAgent: (agentId: AgentId) => void;
  readonly onUnauthorized: () => void; readonly onVersionMismatch: () => void;
}

/** GitHub issue detail panel rendering Markdown body/comments, linked PRs, and active work groups. */
export function IssueDetailView(props: IssueDetailViewProps): ReactElement {
  useEscapeToClose(props.onClose);
  const { entry, retry } = useIssueDetail({
    apiBundle: props.apiBundle, target: props.target,
    onUnauthorized: props.onUnauthorized, onVersionMismatch: props.onVersionMismatch,
  });
  const detail = entry.status === "ready" ? entry.detail : null;
  const projectName = findProjectName(props.projects, props.target.projectId);
  return (
    <section
      data-testid="issue-detail-view"
      className="flex min-h-0 w-full max-w-full min-w-0 flex-1 flex-col overflow-hidden lg:mx-auto lg:max-w-(--size-desktop-content-max)"
    >
      <IssueDetailHeader locale={props.locale} issueNumber={props.target.number} detail={detail} onClose={props.onClose} />
      {props.alertsNode ?? null}
      <div className="flex min-h-0 w-full max-w-full min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-y-contain pb-(--space-safe-bottom)">
        <div className="flex w-full max-w-full min-w-0 flex-col px-4 pt-4 pb-6">
          <IssueDetailBody
            locale={props.locale} entry={entry} projectName={projectName}
            projects={props.projects} onRetry={retry} onOpenAgent={props.onOpenAgent}
          />
        </div>
      </div>
    </section>
  );
}
