import { gapsOf } from "./work-overview-gaps.ts";
import { layOutWork } from "./work-overview-in-progress.ts";
import { IssueBook, compareIssues, compareSince, compareValues, issueKey, valueOr } from "./work-overview-issues.ts";
import type {
  BeforeUpdateItem, JustMergedItem, OverviewGap, OverviewIssueRef, ProjectId, WaitingItem, WorkOverview, WorkOverviewInput,
} from "./work-overview-types.ts";

const okBlock = <Item>(items: Item[], gaps: OverviewGap[], unrecordedCount = 0) =>
  ({ status: "ok" as const, items, gaps, unrecordedCount });
const unavailable = (gaps: OverviewGap[]) => ({ status: "unavailable" as const, gaps });

function refOrNull(book: IssueBook, projectId: ProjectId | null, number: number | null): OverviewIssueRef | null {
  return projectId === null || number === null ? null : book.ref({ projectId, number });
}

function listWaitingAgents({ waitingAgents }: WorkOverviewInput, book: IssueBook): WaitingItem[] {
  return valueOr(waitingAgents, []).map(({ agentId, agentName, waitingKind, question, since, projectId, issueNumber }) => {
    const issue = refOrNull(book, projectId, issueNumber);
    return {
      id: `agent/${agentId}`, kind: waitingKind, unrecorded: false, question: question ?? issue?.title ?? null, issue, agentName, since,
      target: { type: "agent", agentId },
    };
  });
}

function listOpenReports({ openReports, projects }: WorkOverviewInput, book: IssueBook): { items: WaitingItem[]; beforeUpdate: BeforeUpdateItem[] } {
  const liaisons = new Map(valueOr(projects, []).map((project) => [project.projectId, project.liaisonAgentId]));
  const items: WaitingItem[] = [];
  const beforeUpdate: BeforeUpdateItem[] = [];
  for (const { id, agentId, agentName, question, reportedAt, projectId, issueNumber, kind, unrecorded, legacy } of valueOr(openReports, [])) {
    if (legacy === true) {
      beforeUpdate.push({ id: `report/${id}`, question, since: reportedAt });
      continue;
    }
    const issue = refOrNull(book, projectId, issueNumber);
    const answerer = (projectId === null ? null : liaisons.get(projectId)) ?? agentId;
    const issueTarget = issue === null ? null : { type: "issue" as const, projectId: issue.projectId, number: issue.number };
    items.push({
      id: `report/${id}`, kind: kind ?? "answer", unrecorded: unrecorded ?? false, question, issue, agentName, since: reportedAt,
      target: answerer === null ? issueTarget : { type: "agent", agentId: answerer },
    });
  }
  return { items, beforeUpdate };
}

function listReviewIssues({ reviewIssues }: WorkOverviewInput, book: IssueBook): WaitingItem[] {
  return valueOr(reviewIssues, []).map(({ projectId, number, labeledAt }) => {
    const issue = book.ref({ projectId, number });
    return {
      id: `review/${issueKey({ projectId, number })}`, kind: "review", unrecorded: false, question: issue.title, issue, agentName: null, since: labeledAt,
      target: { type: "issue", projectId, number },
    };
  });
}

/** Whatever keeps an agent from working comes first, then unrecorded asks, then what only needs checking. */
function buildWaiting(input: WorkOverviewInput, book: IssueBook): WorkOverview["waiting"] {
  const { waitingAgents, openReports, reviewIssues, projects } = input;
  const gaps = gapsOf(waitingAgents, openReports, reviewIssues, projects);
  if (!waitingAgents.ok && !openReports.ok && !reviewIssues.ok) return unavailable(gaps);
  const longestFirst = (left: { readonly id: string; readonly since: string | null }, right: { readonly id: string; readonly since: string | null }): number => {
    const bySince = compareSince(left.since, right.since);
    return bySince === 0 ? compareValues(left.id, right.id) : bySince;
  };
  const reports = listOpenReports(input, book);
  const blocking = [...listWaitingAgents(input, book), ...reports.items.filter((item) => !item.unrecorded)].toSorted(longestFirst);
  const unrecorded = reports.items.filter((item) => item.unrecorded).toSorted(longestFirst);
  return {
    status: "ok",
    items: [...blocking, ...unrecorded, ...listReviewIssues(input, book).toSorted(longestFirst)],
    beforeUpdate: reports.beforeUpdate.toSorted(longestFirst),
    gaps,
    unrecordedCount: 0,
  };
}

/** Latest first, unknown times last. */
function compareMerged(left: JustMergedItem, right: JustMergedItem): number {
  const isKnown = left.mergedAt !== null && right.mergedAt !== null;
  const byTime = isKnown ? compareSince(right.mergedAt, left.mergedAt) : compareSince(left.mergedAt, right.mergedAt);
  if (byTime !== 0) return byTime;
  const byIssue = compareIssues(left.issue, right.issue);
  return byIssue === 0 ? compareValues(right.prNumber ?? 0, left.prNumber ?? 0) : byIssue;
}

function buildJustMerged({ mergedEntries }: WorkOverviewInput, book: IssueBook): WorkOverview["justMerged"] {
  const gaps = gapsOf(mergedEntries);
  if (!mergedEntries.ok) return unavailable(gaps);
  const { entries, unrecordedCount } = mergedEntries.value;
  const merges = entries.flatMap(({ projectId, issue, prNumber, occurredAt }): JustMergedItem[] =>
    issue === null ? [] : [{ issue: book.ref({ projectId, number: issue }), prNumber, mergedAt: occurredAt }]).toSorted(compareMerged);
  const latest = [...Map.groupBy(merges, ({ issue }) => issueKey(issue)).values()].flatMap((ofIssue) => ofIssue.slice(0, 1));
  return okBlock(latest, gaps, unrecordedCount);
}

/**
 * Sorts what the sources returned into the four blocks of the overview. Whatever is missing from a
 * source is named in every block that depends on it. Only titles may be missing without a gap: the
 * issue is then listed by number.
 */
export function buildWorkOverview(input: WorkOverviewInput): WorkOverview {
  const { now, openIssues, groupQueues, issueInfo, mergedEntries } = input;
  const book = new IssueBook(input);
  const { inProgress, queued } = layOutWork(book, openIssues.ok);
  const workGaps = gapsOf(openIssues, groupQueues, issueInfo, mergedEntries);
  return {
    generatedAt: now,
    ...(input.githubRefreshSeconds !== undefined ? { githubRefreshSeconds: input.githubRefreshSeconds } : {}),
    waiting: buildWaiting(input, book),
    inProgress: openIssues.ok ? okBlock(inProgress, workGaps, openIssues.value.unrecordedCount) : unavailable(workGaps),
    queued: groupQueues.ok ? okBlock(queued, workGaps) : unavailable(workGaps),
    justMerged: buildJustMerged(input, book),
  };
}
