import type { AgentId, ProjectId } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useState, type ReactElement } from "react";
import { mergeClassNames } from "../shared/shell/class-names.ts";
import { ShellCollapsiblePanel, ShellCollapsibleRoot, ShellCollapsibleTrigger } from "../shared/shell/ShellCollapsible.tsx";
import { formatRelativeActivity, formatStatusDuration } from "../shared/store/duration.ts";
import {
  formatStage, formatStageDuration, formatWaitingFor, issueKey, type IssueRef, type OverviewItem, type Progress, type WorkOverview,
} from "./work-overview-text.ts";

export interface RowContext {
  readonly locale: Locale;
  readonly nowMs: number;
  readonly onOpenAgent: (agentId: AgentId) => void;
  readonly onOpenIssue: (target: { readonly projectId: ProjectId; readonly number: number }) => void;
}

/** Phone: title on its own line, the rest below it. From `md` up: `RowMain` on the left, `RowSide` on the right. */
const ROW_CLASS =
  "box-border flex min-h-13 w-full min-w-0 flex-wrap content-center items-center gap-y-0.5 rounded-lg border-0 bg-transparent px-2 py-2 text-left text-caption leading-compact text-text-muted md:flex-nowrap md:gap-x-4";
const ROW_BUTTON_CLASS =
  "cursor-pointer appearance-none transition-colors hover:bg-bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";
const TITLE_CLASS = "line-clamp-2 w-full min-w-0 text-agent leading-compact font-medium wrap-anywhere text-text-primary";

type RowChildren = ReactElement | readonly (ReactElement | null)[];

function Row(props: { readonly onOpen: (() => void) | null; readonly className?: string; readonly children: RowChildren }): ReactElement {
  if (props.onOpen === null) return <div className={ROW_CLASS}>{props.children}</div>;
  return (
    <button type="button" onClick={props.onOpen} className={mergeClassNames(ROW_CLASS, ROW_BUTTON_CLASS, props.className)}>
      {props.children}
    </button>
  );
}

/** On phones its children take part in the row's own wrapping, so the project can follow the duration. */
function RowMain(props: { readonly children: RowChildren }): ReactElement {
  return <span className="contents md:block md:min-w-0 md:flex-1">{props.children}</span>;
}

function IssueNumber(props: { readonly locale: Locale; readonly issue: IssueRef }): ReactElement {
  return <span className="mr-0.5 font-mono text-caption font-normal text-text-muted">{t(props.locale, "work_overview.issue_number", { number: props.issue.number })}</span>;
}

function IssueTitle(props: { readonly locale: Locale; readonly issue: IssueRef; readonly isChild?: boolean }): ReactElement {
  const { locale, issue } = props;
  const title = issue.title === null ? null : t(locale, "work_overview.verbatim", { text: issue.title });
  return (
    <span className={mergeClassNames(TITLE_CLASS, props.isChild === true && "text-subhead")} {...(title === null ? {} : { title })}>
      <IssueNumber locale={locale} issue={issue} /> {title}
    </span>
  );
}

function MetaSeparator(props: { readonly locale: Locale }): ReactElement {
  return <span className="md:hidden"> {t(props.locale, "conversation.header_meta_separator")} </span>;
}

function RowSide(props: {
  readonly locale: Locale;
  readonly label: LocalizedText;
  readonly detail: LocalizedText;
  readonly isWaiting?: boolean;
}): ReactElement {
  return (
    <span className="tabular-nums md:shrink-0 md:text-right md:whitespace-nowrap">
      <span className={mergeClassNames("font-medium text-text-secondary md:block md:text-subhead", props.isWaiting === true && "text-status-waiting-fg")}>{props.label}</span>
      <MetaSeparator locale={props.locale} />
      <span>{props.detail}</span>
    </span>
  );
}

function ProgressSide(props: { readonly context: RowContext; readonly progress: Progress }): ReactElement {
  const { context: { locale, nowMs }, progress } = props;
  return <RowSide locale={locale} label={formatStage(locale, progress.stage)} detail={formatStageDuration(locale, progress, nowMs)} />;
}

function formatWaitingKind(locale: Locale, kind: OverviewItem<"waiting">["kind"]): LocalizedText {
  switch (kind) {
    case "answer": return t(locale, "work_overview.kind_answer");
    case "approval": return t(locale, "work_overview.kind_approval");
    case "login": return t(locale, "work_overview.kind_login");
    case "act": return t(locale, "work_overview.kind_act");
    case "review": return t(locale, "work_overview.kind_review");
  }
}

function WaitingHeadline(props: { readonly locale: Locale; readonly item: OverviewItem<"waiting"> }): ReactElement {
  const { locale, item: { question, agentName, issue } } = props;
  const isQuestion = question !== null && question !== issue?.title;
  if (!isQuestion && issue !== null && issue.title !== null) return <IssueTitle locale={locale} issue={issue} />;
  const standIn = agentName === null ? t(locale, "work_overview.something_waits") : t(locale, "work_overview.agent_waits", { name: agentName });
  const text = isQuestion ? t(locale, "work_overview.verbatim", { text: question }) : standIn;
  return <span className={TITLE_CLASS} title={text}>{text}</span>;
}

function WaitingSubline(props: { readonly locale: Locale; readonly item: OverviewItem<"waiting"> }): ReactElement | null {
  const { locale, item: { kind, question, issue } } = props;
  if (issue === null) return null;
  const isTitleInHeadline = issue.title !== null && (question === null || question === issue.title);
  if (isTitleInHeadline) return kind === "review" ? <span className="block w-full min-w-0">{t(locale, "work_overview.review_hint")}</span> : null;
  const title = issue.title === null ? null : t(locale, "work_overview.verbatim", { text: issue.title });
  return (
    <span className="block w-full min-w-0 truncate" {...(title === null ? {} : { title })}>
      <IssueNumber locale={locale} issue={issue} /> {title}
    </span>
  );
}

export function WaitingRow(props: { readonly context: RowContext; readonly item: OverviewItem<"waiting"> }): ReactElement {
  const { context: { locale, nowMs, onOpenAgent, onOpenIssue }, item } = props;
  const { target, since } = item;
  const open = target === null ? null : (): void => {
    if (target.type === "agent") onOpenAgent(target.agentId);
    else onOpenIssue({ projectId: target.projectId, number: target.number });
  };
  const waited = since === null
    ? t(locale, "work_overview.duration_unknown")
    : t(locale, "work_overview.waited", { duration: formatStatusDuration(locale, since, nowMs) });
  const label = item.unrecorded ? t(locale, "work_overview.kind_unrecorded") : formatWaitingKind(locale, item.kind);
  return (
    <Row onOpen={open}>
      <RowMain>
        <WaitingHeadline locale={locale} item={item} />
        <WaitingSubline locale={locale} item={item} />
      </RowMain>
      <RowSide locale={locale} label={label} detail={waited} isWaiting />
    </Row>
  );
}

/** Reports from before answers could be recorded, folded into one row under the waiting list. */
export function BeforeUpdateSection(props: {
  readonly context: RowContext;
  readonly items: Extract<WorkOverview["waiting"], { status: "ok" }>["beforeUpdate"];
}): ReactElement | null {
  const { context: { locale, nowMs }, items } = props;
  const [isExpanded, setIsExpanded] = useState(false);
  if (items.length === 0) return null;
  const summary = t(locale, "work_overview.before_update_summary", { count: items.length });
  return (
    <ShellCollapsibleRoot open={isExpanded} onOpenChange={setIsExpanded} className="mt-1 border-t border-border-subtle pt-1">
      <ShellCollapsibleTrigger
        className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 text-left text-caption text-text-secondary transition-colors hover:bg-bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
      >
        <span className="min-w-0 wrap-anywhere">{summary}</span>
        <span aria-hidden="true" className={mergeClassNames("disclosure-chevron shrink-0", isExpanded && "disclosure-chevron--open")} />
      </ShellCollapsibleTrigger>
      <ShellCollapsiblePanel>
        <ul className="m-0 list-none divide-y divide-border-subtle p-0">
          {items.map((item) => (
            <li key={item.id} className={ROW_CLASS}>
              <RowMain>
                <span className="block w-full min-w-0 wrap-anywhere text-subhead text-text-primary">{t(locale, "work_overview.verbatim", { text: item.question })}</span>
              </RowMain>
              <span className="tabular-nums md:shrink-0 md:whitespace-nowrap">{formatRelativeActivity(locale, item.since, nowMs)}</span>
            </li>
          ))}
        </ul>
      </ShellCollapsiblePanel>
    </ShellCollapsibleRoot>
  );
}

function openIssue({ onOpenIssue }: RowContext, { projectId, number }: IssueRef): () => void {
  return () => { onOpenIssue({ projectId, number }); };
}

function ChildRow(props: { readonly context: RowContext; readonly child: OverviewItem<"inProgress">["children"][number] }): ReactElement {
  const { context, child: { issue, progress, waitingFor } } = props;
  const { locale } = context;
  return (
    <Row onOpen={openIssue(context, issue)}>
      <RowMain>
        <IssueTitle locale={locale} issue={issue} isChild />
        {waitingFor === null ? null : (
          <span className="block w-full min-w-0 wrap-anywhere">
            {t(locale, "work_overview.queued")} {t(locale, "conversation.header_meta_separator")} {formatWaitingFor(locale, waitingFor)}
          </span>
        )}
      </RowMain>
      {progress === null ? null : <ProgressSide context={context} progress={progress} />}
    </Row>
  );
}

function InProgressSummary(props: { readonly context: RowContext; readonly item: OverviewItem<"inProgress"> }): ReactElement {
  const { context, item: { issue, progress, children, childrenTotal } } = props;
  const { locale } = context;
  const separator = t(locale, "conversation.header_meta_separator");
  const project = issue.projectName === null ? null : t(locale, "work_overview.verbatim", { text: issue.projectName });
  // `children` leaves out what is finished or unknown and may outnumber `childrenTotal`: never subtract one from the other.
  const started = children.filter((child) => child.progress !== null).length;
  return (
    <Row onOpen={openIssue(context, issue)} className={children.length > 0 ? "hover:bg-transparent" : ""}>
      <RowMain>
        <IssueTitle locale={locale} issue={issue} />
        {progress === null ? (
          <span className="block w-full min-w-0 wrap-anywhere">
            {project}{project === null ? null : <span> {separator} </span>}{t(locale, "work_overview.split_summary", { total: childrenTotal, started })}
          </span>
        ) : null}
        {progress === null || project === null ? null : (
          <span className="order-last min-w-0 wrap-anywhere whitespace-pre-wrap md:block"><MetaSeparator locale={locale} />{project}</span>
        )}
      </RowMain>
      {progress === null ? null : <ProgressSide context={context} progress={progress} />}
    </Row>
  );
}

export function InProgressRow(props: {
  readonly context: RowContext;
  readonly item: OverviewItem<"inProgress">;
  readonly isExpanded: boolean;
  readonly onToggle: () => void;
}): ReactElement {
  const { context, item, isExpanded, onToggle } = props;
  const { locale } = context;
  if (item.children.length === 0) return <InProgressSummary context={context} item={item} />;
  const { number } = item.issue;
  return (
    <ShellCollapsibleRoot open={isExpanded} onOpenChange={onToggle}>
      <div className="flex items-center rounded-lg transition-colors hover:bg-bg-hover">
        <InProgressSummary context={context} item={item} />
        <ShellCollapsibleTrigger
          ariaLabel={isExpanded ? t(locale, "work_overview.collapse_children", { number }) : t(locale, "work_overview.expand_children", { number })}
          className="grid size-11 shrink-0 cursor-pointer place-items-center rounded-lg text-text-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
        >
          <span aria-hidden="true" className={mergeClassNames("disclosure-chevron", isExpanded && "disclosure-chevron--open")} />
        </ShellCollapsibleTrigger>
      </div>
      <ShellCollapsiblePanel>
        <ul className="m-0 mb-1.5 ml-2 list-none border-l border-border-strong p-0 pl-1.5">
          {item.children.map((child) => <li key={issueKey(child.issue)}><ChildRow context={context} child={child} /></li>)}
        </ul>
      </ShellCollapsiblePanel>
    </ShellCollapsibleRoot>
  );
}

export function QueuedRow(props: { readonly context: RowContext; readonly item: OverviewItem<"queued"> }): ReactElement {
  const { context, item: { issue, waitingFor } } = props;
  return (
    <Row onOpen={openIssue(context, issue)}>
      <RowMain>
        <IssueTitle locale={context.locale} issue={issue} />
        <span className="block w-full min-w-0 wrap-anywhere">{formatWaitingFor(context.locale, waitingFor)}</span>
      </RowMain>
    </Row>
  );
}

export function JustMergedRow(props: { readonly context: RowContext; readonly item: OverviewItem<"justMerged"> }): ReactElement {
  const { context, item: { issue, mergedAt } } = props;
  const { locale, nowMs } = context;
  return (
    <Row onOpen={openIssue(context, issue)}>
      <IssueTitle locale={locale} issue={issue} />
      <span className="tabular-nums md:shrink-0 md:whitespace-nowrap">
        {mergedAt === null ? t(locale, "work_overview.merged_time_unknown") : formatRelativeActivity(locale, mergedAt, nowMs)}
      </span>
    </Row>
  );
}
