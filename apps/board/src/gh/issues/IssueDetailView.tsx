import type {
  AgentId, AgentSummary, IssueComment, IssueDetail, IssuePullRequest,
  IssueWorkGroup, IssueWorkGroupAgent, ProjectGroup,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useEffect, useId, type ReactElement } from "react";
import { formatAgentDisplayName, formatBoardApiError } from "../../agents/state/labels.ts";
import { SafeMarkdown } from "../../shared/shell/SafeMarkdown.tsx";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { AgentStatusBadge } from "../../terminals/tree/TerminalTreeParts.tsx";
import { formatCiTextValue, formatGithubErrorLabel } from "../ci/ci-labels.ts";
import {
  formatIssueNumber, formatIssuePrNumber, formatIssueTimestamp, formatWorkGroupAgentStatus,
} from "./issues-labels.ts";
import {
  useIssueDetail, type IssueDetailEntryState, type SelectedIssueTarget,
} from "./use-issue-detail.ts";

function IssueMarkdown(props: { readonly locale: Locale; readonly content: string }): ReactElement {
  return (
    <SafeMarkdown
      className="issue-markdown"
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
  readonly locale: Locale;
  readonly issueNumber: number;
  readonly detail: IssueDetail | null;
  readonly onClose: () => void;
}): ReactElement {
  const { locale, issueNumber, detail, onClose } = props;
  return (
    <header className="detail-header issue-detail-header">
      <div className="detail-header-left issue-detail-header-left">
        <button type="button" className="detail-back-button" data-testid="issue-detail-close" onClick={onClose}>
          {t(locale, "board.issues_detail_close")}
        </button>
        <div className="issue-detail-heading">
          <span className="issue-detail-number">{formatIssueNumber(locale, issueNumber)}</span>
          {detail !== null ? <h2 className="issue-detail-title">{formatCiTextValue(locale, detail.title)}</h2> : null}
        </div>
      </div>
      {detail !== null ? (
        <div className="detail-header-right issue-detail-header-right">
          <a className="issue-detail-gh-link" href={detail.url} target="_blank" rel="noopener noreferrer">
            {t(locale, "board.issues_open_on_github")}
          </a>
        </div>
      ) : null}
    </header>
  );
}

function IssuePullRequestsSection(props: {
  readonly locale: Locale;
  readonly pullRequests: readonly IssuePullRequest[];
}): ReactElement | null {
  const headingId = useId();
  if (props.pullRequests.length === 0) return null;
  return (
    <section className="issue-detail-section" aria-labelledby={headingId}>
      <h3 id={headingId} className="issue-detail-section-heading">{t(props.locale, "board.issues_detail_prs_heading")}</h3>
      <ul className="issue-detail-pr-list">
        {props.pullRequests.map((pr) => (
          <li key={pr.number} className="issue-detail-pr-item">
            <a className="issue-detail-pr-link" href={pr.url} target="_blank" rel="noopener noreferrer">
              <span className="issue-detail-pr-number">{formatIssuePrNumber(props.locale, pr.number)}</span>
              {pr.isDraft ? <span className="issue-detail-pr-draft">{t(props.locale, "board.issues_pr_draft")}</span> : null}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

function IssueWorkGroupAgentRow(props: {
  readonly locale: Locale;
  readonly member: IssueWorkGroupAgent;
  readonly summary: AgentSummary | null;
  readonly onOpenAgent: (agentId: AgentId) => void;
}): ReactElement {
  const { locale, member, summary, onOpenAgent } = props;
  const displayName = summary !== null
    ? formatAgentDisplayName(locale, summary)
    : t(locale, "board.agent_exited_fallback_name");
  const waitingKind = member.status === "waiting" && summary?.status === "waiting" ? summary.waitingKind : null;
  const statusLabel = formatWorkGroupAgentStatus(locale, member.status, summary);
  return (
    <li className="issue-detail-agent-item">
      <button
        type="button" className="issue-detail-agent-button"
        aria-label={t(locale, "board.open_conversation_aria", { name: displayName })}
        onClick={() => { onOpenAgent(member.id); }}
      >
        <span className="issue-detail-agent-name">{t(locale, "board.agent_name", { name: displayName })}</span>
        <AgentStatusBadge status={member.status} waitingKind={waitingKind} label={statusLabel} />
      </button>
    </li>
  );
}

function IssueWorkGroupsSection(props: {
  readonly locale: Locale;
  readonly workGroups: readonly IssueWorkGroup[];
  readonly projects: readonly ProjectGroup[];
  readonly onOpenAgent: (agentId: AgentId) => void;
}): ReactElement | null {
  const headingId = useId();
  if (props.workGroups.length === 0) return null;
  return (
    <section className="issue-detail-section" aria-labelledby={headingId}>
      <h3 id={headingId} className="issue-detail-section-heading">{t(props.locale, "board.issues_detail_work_groups_heading")}</h3>
      <div className="issue-detail-work-groups">
        {props.workGroups.map((group) => (
          <div key={group.name} className="issue-detail-work-group">
            <div className="issue-detail-work-group-name">{formatCiTextValue(props.locale, group.name)}</div>
            {group.agents.length > 0 ? (
              <ul className="issue-detail-agent-list">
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

function IssueCommentsSection(props: {
  readonly locale: Locale;
  readonly comments: readonly IssueComment[];
}): ReactElement | null {
  const headingId = useId();
  if (props.comments.length === 0) return null;
  return (
    <section className="issue-detail-section" aria-labelledby={headingId}>
      <h3 id={headingId} className="issue-detail-section-heading">{t(props.locale, "board.issues_detail_comments_heading")}</h3>
      <ol className="issue-detail-comment-list">
        {keyIssueComments(props.comments).map(({ key, comment }) => (
          <li key={key} className="issue-detail-comment-item">
            <div className="issue-detail-comment-header">
              <span className="issue-detail-comment-author">{formatCiTextValue(props.locale, comment.author)}</span>
              <time className="issue-detail-comment-time" dateTime={comment.createdAt}>
                {formatIssueTimestamp(props.locale, comment.createdAt)}
              </time>
            </div>
            <IssueMarkdown locale={props.locale} content={comment.body} />
          </li>
        ))}
      </ol>
    </section>
  );
}

function IssueDetailBody(props: {
  readonly locale: Locale;
  readonly entry: IssueDetailEntryState;
  readonly projects: readonly ProjectGroup[];
  readonly onRetry: () => void;
  readonly onOpenAgent: (agentId: AgentId) => void;
}): ReactElement {
  const { locale, entry, projects, onRetry, onOpenAgent } = props;
  if (entry.status === "loading") {
    return <p className="ci-state-note issue-detail-status" role="status">{t(locale, "board.issues_detail_loading")}</p>;
  }
  if (entry.status === "error") {
    const message = entry.failure.kind === "github"
      ? formatGithubErrorLabel(locale, entry.failure.reason)
      : formatBoardApiError(locale, entry.failure.code);
    return (
      <div className="ci-project-error issue-detail-error" role="alert">
        <p className="ci-inline-error">{message}</p>
        <button type="button" className="ci-action-button" onClick={onRetry}>{t(locale, "board.ci_retry")}</button>
      </div>
    );
  }
  const { detail } = entry;
  return (
    <div className="issue-detail-content">
      <div className="issue-detail-body-card">
        {detail.body.trim().length > 0
          ? <IssueMarkdown locale={locale} content={detail.body} />
          : <p className="issue-detail-empty-body">{t(locale, "board.issues_detail_no_body")}</p>}
      </div>
      <IssuePullRequestsSection locale={locale} pullRequests={detail.pullRequests} />
      <IssueWorkGroupsSection locale={locale} workGroups={detail.workGroups} projects={projects} onOpenAgent={onOpenAgent} />
      <IssueCommentsSection locale={locale} comments={detail.comments} />
    </div>
  );
}

export interface IssueDetailViewProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly target: SelectedIssueTarget;
  readonly projects: readonly ProjectGroup[];
  readonly onClose: () => void;
  readonly onOpenAgent: (agentId: AgentId) => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

/** GitHub issue detail panel rendering Markdown body/comments, linked PRs, and active work groups. */
export function IssueDetailView(props: IssueDetailViewProps): ReactElement {
  useEscapeToClose(props.onClose);
  const { entry, retry } = useIssueDetail({
    apiBundle: props.apiBundle, target: props.target,
    onUnauthorized: props.onUnauthorized, onVersionMismatch: props.onVersionMismatch,
  });
  const detail = entry.status === "ready" ? entry.detail : null;
  return (
    <section className="issue-detail-view" data-testid="issue-detail-view">
      <IssueDetailHeader locale={props.locale} issueNumber={props.target.number} detail={detail} onClose={props.onClose} />
      <div className="issue-detail-scroll">
        <IssueDetailBody locale={props.locale} entry={entry} projects={props.projects} onRetry={retry} onOpenAgent={props.onOpenAgent} />
      </div>
    </section>
  );
}
