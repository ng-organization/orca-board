import type {
  AccountSelectionFailureRecord,
  AccountSelectionRecordRead,
  AgentId,
  AgentSummary,
  IssueWorkGroup,
  IssueWorkGroupAgent,
  ProjectGroup,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useId, useState, type ReactElement } from "react";
import { formatAgentDisplayName } from "../../agents/state/labels.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { AgentStatusBadge } from "../../terminals/tree/TerminalTreeParts.tsx";
import { formatCiTextValue } from "../ci/ci-labels.ts";
import {
  formatAccountSelectionQuotaStatus,
  formatAccountSelectionStrategyLabel,
  formatIssueTimestamp,
  formatSelectionFailureCode,
  formatSelectionFailureRole,
  formatSkippedByReasonItems,
  formatSkippedSampleDetail,
  formatWorkGroupAgentStatus,
  sliceSkippedSamples,
} from "./issues-labels.ts";

const WORK_GROUPS_SECTION_CLASS =
  "flex w-full max-w-full min-w-0 flex-col gap-2 border-t border-border-subtle pt-4";
const WORK_GROUPS_HEADING_CLASS =
  "m-0 text-caption leading-tight font-semibold text-text-muted";

function findAgentInProjects(
  projects: readonly ProjectGroup[],
  agentId: AgentId,
): AgentSummary | null {
  for (const project of projects) {
    for (const agent of project.agents) {
      if (agent.id === agentId) return agent;
    }
  }
  return null;
}

function SkippedReasonsSummary(props: {
  readonly locale: Locale;
  readonly skippedByReason: Readonly<Record<string, number>>;
  readonly showHeading: boolean;
}): ReactElement {
  const items = formatSkippedByReasonItems(props.locale, props.skippedByReason);
  return (
    <div className="flex w-full max-w-full min-w-0 flex-col gap-1">
      {props.showHeading ? (
        <span className="text-compact leading-tight font-semibold wrap-anywhere text-text-muted">
          {t(props.locale, "quota.selection_skipped_heading")}
        </span>
      ) : null}
      {items.length > 0 ? (
        <div className="flex w-full max-w-full min-w-0 flex-wrap items-center gap-1">
          {items.map((item) => (
            <span
              key={item.reasonCode}
              className="inline-flex max-w-full min-w-0 items-center rounded-md border border-border-subtle bg-bg-surface px-2 py-0.5 text-compact leading-compact wrap-anywhere text-text-secondary"
            >
              {item.text}
            </span>
          ))}
        </div>
      ) : (
        <span className="text-compact leading-compact wrap-anywhere text-text-muted">
          {t(props.locale, "quota.selection_no_skipped")}
        </span>
      )}
    </div>
  );
}

function AccountSelectionBasisPanel(props: {
  readonly id: string;
  readonly locale: Locale;
  readonly selection: AccountSelectionRecordRead;
}): ReactElement {
  const { id, locale, selection } = props;
  const samples = sliceSkippedSamples(selection.skippedSample);
  const sep = t(locale, "conversation.header_meta_separator");
  return (
    <div
      id={id}
      className="box-border flex w-full max-w-full min-w-0 flex-col gap-2 rounded-lg border border-border-subtle bg-bg-raised p-2"
    >
      <div className="flex w-full max-w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-compact leading-compact text-text-secondary">
        <span className="min-w-0 wrap-anywhere">
          {formatAccountSelectionStrategyLabel(locale, selection.strategy)}
        </span>
        <span aria-hidden="true" className="text-text-muted">{sep}</span>
        <span className="min-w-0 wrap-anywhere">
          {formatAccountSelectionQuotaStatus(locale, selection)}
        </span>
        <span aria-hidden="true" className="text-text-muted">{sep}</span>
        <span className="min-w-0 wrap-anywhere">
          {t(locale, "quota.selection_candidates_count", { count: selection.totalCandidates })}
        </span>
      </div>
      <SkippedReasonsSummary locale={locale} skippedByReason={selection.skippedByReason} showHeading />
      {samples.length > 0 ? (
        <div className="flex w-full max-w-full min-w-0 flex-col gap-1">
          <span className="text-compact leading-tight font-semibold wrap-anywhere text-text-muted">
            {t(locale, "quota.selection_samples_heading")}
          </span>
          <div className="flex w-full max-w-full min-w-0 flex-col gap-1">
            {samples.map((sample, index) => (
              <div
                key={`${sample.accountAlias}-${String(index)}`}
                className="box-border flex w-full max-w-full min-w-0 flex-col gap-0.5 rounded-md bg-bg-surface px-2 py-1.5"
              >
                <div className="w-full max-w-full min-w-0 font-mono text-caption leading-compact font-medium break-all wrap-anywhere text-text-primary">
                  {formatCiTextValue(locale, sample.accountAlias)}
                </div>
                <div className="w-full max-w-full min-w-0 text-compact leading-compact wrap-anywhere text-text-muted">
                  {formatSkippedSampleDetail(locale, sample)}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function IssueMemberAccountSelection(props: {
  readonly locale: Locale;
  readonly selection: AccountSelectionRecordRead;
}): ReactElement {
  const { locale, selection } = props;
  const [isExpanded, setIsExpanded] = useState(false);
  const panelId = useId();
  return (
    <div className="box-border flex w-full max-w-full min-w-0 flex-col gap-1.5 px-2 pb-1">
      <div className="flex w-full max-w-full min-w-0 flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          {selection.selectedAlias !== null ? (
            <span className="inline-flex max-w-full min-w-0 items-center rounded-md border border-border-subtle bg-bg-surface px-2 py-0.5 font-mono text-compact leading-compact font-medium break-all wrap-anywhere text-text-secondary">
              {t(locale, "quota.selection_selected_alias", { alias: selection.selectedAlias })}
            </span>
          ) : null}
          {selection.borrowedExpiring ? (
            <span className="inline-flex max-w-full min-w-0 items-center rounded-full border border-warning-border bg-status-waiting-bg px-2 py-0.5 text-compact leading-tight font-medium wrap-anywhere text-status-waiting-fg">
              {t(locale, "quota.selection_borrowed_expiring")}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          aria-expanded={isExpanded}
          aria-controls={panelId}
          onClick={() => { setIsExpanded((prev) => !prev); }}
          className="inline-flex min-h-(--size-quote-btn-min) max-w-full min-w-0 shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-border-subtle bg-bg-raised px-2 py-1 text-compact leading-tight font-medium wrap-anywhere text-text-primary transition-colors hover:border-border-strong hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent md:min-h-0"
        >
          <span aria-hidden="true" className="inline-flex size-3.5 shrink-0 items-center justify-center text-text-muted">
            <span className={mergeClassNames("disclosure-chevron", isExpanded && "disclosure-chevron--open")} />
          </span>
          <span className="min-w-0 wrap-anywhere">{t(locale, "quota.selection_basis_toggle")}</span>
        </button>
      </div>
      {isExpanded ? (
        <AccountSelectionBasisPanel id={panelId} locale={locale} selection={selection} />
      ) : null}
    </div>
  );
}

function IssueWorkGroupAgentRow(props: {
  readonly locale: Locale;
  readonly member: IssueWorkGroupAgent;
  readonly summary: AgentSummary | null;
  readonly onOpenAgent: (agentId: AgentId) => void;
}): ReactElement {
  const { locale, member, summary, onOpenAgent } = props;
  const displayName =
    summary !== null ? formatAgentDisplayName(locale, summary) : t(locale, "board.agent_exited_fallback_name");
  const waitingKind =
    member.status === "waiting" && summary?.status === "waiting" ? summary.waitingKind : null;
  const statusLabel = formatWorkGroupAgentStatus(locale, member.status, summary);
  const selection = member.accountSelection ?? null;
  return (
    <li className="flex w-full max-w-full min-w-0 flex-col gap-0.5 py-0.5">
      <button
        type="button"
        aria-label={t(locale, "board.open_conversation_aria", { name: displayName })}
        onClick={() => { onOpenAgent(member.id); }}
        className="box-border flex w-full max-w-full min-w-0 cursor-pointer appearance-none flex-wrap items-center justify-between gap-2 rounded-lg border-0 bg-transparent px-2 py-1.5 text-left text-agent leading-body text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
      >
        <span className="min-w-0 flex-1 font-medium wrap-anywhere">
          {t(locale, "board.agent_name", { name: displayName })}
        </span>
        <AgentStatusBadge status={member.status} waitingKind={waitingKind} label={statusLabel} />
      </button>
      {selection !== null ? (
        <IssueMemberAccountSelection locale={locale} selection={selection} />
      ) : null}
    </li>
  );
}

function IssueWorkGroupFailuresBlock(props: {
  readonly locale: Locale;
  readonly failures: readonly AccountSelectionFailureRecord[];
}): ReactElement | null {
  const { locale, failures } = props;
  if (failures.length === 0) return null;
  const sep = t(locale, "conversation.header_meta_separator");
  return (
    <div className="box-border flex w-full max-w-full min-w-0 flex-col gap-1.5 rounded-lg border border-danger-border bg-danger-bg px-2 py-2">
      <div className="text-compact leading-tight font-semibold wrap-anywhere text-danger-fg">
        {t(locale, "quota.selection_failures_heading")}
      </div>
      <div className="flex w-full max-w-full min-w-0 flex-col gap-1.5">
        {failures.map((failure, index) => (
          <div
            key={`${failure.role}-${failure.at}-${String(index)}`}
            className="flex w-full max-w-full min-w-0 flex-col gap-1"
          >
            <div className="flex w-full max-w-full min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-compact leading-compact">
                <span className="font-semibold wrap-anywhere text-text-primary">
                  {formatSelectionFailureRole(locale, failure.role)}
                </span>
                <span aria-hidden="true" className="text-text-muted">{sep}</span>
                <span className="wrap-anywhere text-danger-fg">
                  {formatSelectionFailureCode(locale, failure.code)}
                </span>
              </div>
              <time
                className="text-compact leading-tight wrap-anywhere text-text-muted tabular-nums"
                dateTime={failure.at}
              >
                {formatIssueTimestamp(locale, failure.at)}
              </time>
            </div>
            {failure.accountSelection !== undefined ? (
              <div className="flex w-full max-w-full min-w-0 flex-wrap items-center gap-1.5">
                <span className="text-compact leading-compact wrap-anywhere text-text-muted">
                  {t(locale, "quota.selection_candidates_count", {
                    count: failure.accountSelection.totalCandidates,
                  })}
                </span>
                <SkippedReasonsSummary
                  locale={locale}
                  skippedByReason={failure.accountSelection.skippedByReason}
                  showHeading={false}
                />
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}

export function IssueWorkGroupsSection(props: {
  readonly locale: Locale;
  readonly workGroups: readonly IssueWorkGroup[];
  readonly projects: readonly ProjectGroup[];
  readonly onOpenAgent: (agentId: AgentId) => void;
}): ReactElement | null {
  const headingId = useId();
  if (props.workGroups.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className={WORK_GROUPS_SECTION_CLASS}>
      <h3 id={headingId} className={WORK_GROUPS_HEADING_CLASS}>
        {t(props.locale, "board.issues_detail_work_groups_heading")}
      </h3>
      <div className="flex w-full max-w-full min-w-0 flex-col gap-2">
        {props.workGroups.map((group) => (
          <div
            key={group.name}
            className="box-border flex w-full max-w-full min-w-0 flex-col gap-1.5 rounded-xl bg-bg-subtle px-3 py-2"
          >
            <div className="px-1 py-0.5 font-mono text-caption leading-tight font-semibold wrap-anywhere text-text-secondary">
              {formatCiTextValue(props.locale, group.name)}
            </div>
            {group.agents.length > 0 ? (
              <ul className="m-0 flex w-full max-w-full min-w-0 list-none flex-col divide-y divide-border-subtle p-0">
                {group.agents.map((member) => (
                  <IssueWorkGroupAgentRow
                    key={member.id}
                    locale={props.locale}
                    member={member}
                    summary={findAgentInProjects(props.projects, member.id)}
                    onOpenAgent={props.onOpenAgent}
                  />
                ))}
              </ul>
            ) : null}
            <IssueWorkGroupFailuresBlock
              locale={props.locale}
              failures={group.recentSelectionFailures ?? []}
            />
          </div>
        ))}
      </div>
    </section>
  );
}
