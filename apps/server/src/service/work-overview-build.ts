import { layOutWork } from "./work-overview-in-progress.ts";
import { IssueLookup, compareLatest, compareSince, issueKey, valueOr } from "./work-overview-issues.ts";
import type {
  JustMergedItem, OverviewGap, OverviewIssueRef, OverviewSource, ProjectId, WaitingItem, WorkOverview, WorkOverviewInput,
} from "./work-overview-types.ts";

const gapsOf = (...sources: readonly OverviewSource<unknown>[]): OverviewGap[] =>
  sources.flatMap((source) => source.ok ? [] : source.gaps);

const okBlock = <Item>(items: Item[], gaps: OverviewGap[] = [], unrecordedCount = 0) =>
  ({ status: "ok" as const, items, gaps, unrecordedCount });
const unavailable = (gaps: OverviewGap[]) => ({ status: "unavailable" as const, gaps });

function refOrNull(lookup: IssueLookup, projectId: ProjectId | null, number: number | null): OverviewIssueRef | null {
  return projectId === null || number === null ? null : lookup.ref(projectId, number);
}

function listWaitingAgents({ waitingAgents }: WorkOverviewInput, lookup: IssueLookup): WaitingItem[] {
  return valueOr(waitingAgents, []).map(({ agentId, agentName, waitingKind, question, since, projectId, issueNumber }) => {
    const issue = refOrNull(lookup, projectId, issueNumber);
    return {
      id: `agent/${agentId}`, kind: waitingKind, question: question ?? issue?.title ?? null, issue, agentName, since,
      target: { type: "agent", agentId },
    };
  });
}

function listOpenReports({ openReports, projects }: WorkOverviewInput, lookup: IssueLookup): WaitingItem[] {
  const liaisons = new Map(valueOr(projects, []).map((project) => [project.projectId, project.liaisonAgentId]));
  return valueOr(openReports, []).map(({ id, agentId, agentName, question, reportedAt, projectId, issueNumber }) => {
    const issue = refOrNull(lookup, projectId, issueNumber);
    const answerer = (projectId === null ? null : liaisons.get(projectId)) ?? agentId;
    const issueTarget = issue === null ? null : { type: "issue" as const, projectId: issue.projectId, number: issue.number };
    return {
      id: `report/${id}`, kind: "answer", question, issue, agentName, since: reportedAt,
      target: answerer === null ? issueTarget : { type: "agent", agentId: answerer },
    };
  });
}

function listReviewIssues({ reviewIssues }: WorkOverviewInput, lookup: IssueLookup): WaitingItem[] {
  return valueOr(reviewIssues, []).map(({ projectId, number, labeledAt }) => {
    const issue = lookup.ref(projectId, number);
    return {
      id: `review/${issueKey(projectId, number)}`, kind: "review", question: issue.title, issue, agentName: null, since: labeledAt,
      target: { type: "issue", projectId, number },
    };
  });
}

/** Whatever keeps an agent from working comes first, then what only needs checking. */
function buildWaiting(input: WorkOverviewInput, lookup: IssueLookup): WorkOverview["waiting"] {
  const { waitingAgents, openReports, reviewIssues } = input;
  const gaps = [...gapsOf(waitingAgents, openReports), ...reviewIssues.gaps];
  if (!waitingAgents.ok && !openReports.ok && !reviewIssues.ok) return unavailable(gaps);
  const bySince = (left: WaitingItem, right: WaitingItem): number => compareSince(left.since, right.since);
  const blocking = [...listWaitingAgents(input, lookup), ...listOpenReports(input, lookup)].toSorted(bySince);
  return okBlock([...blocking, ...listReviewIssues(input, lookup).toSorted(bySince)], gaps);
}

function buildJustMerged({ mergedEntries }: WorkOverviewInput, lookup: IssueLookup): WorkOverview["justMerged"] {
  if (!mergedEntries.ok) return unavailable(gapsOf(mergedEntries));
  const latest = new Map<string, JustMergedItem>();
  const newestFirst = mergedEntries.value.entries.toSorted((left, right) => compareLatest(left.occurredAt, right.occurredAt));
  for (const { projectId, issue, prNumber, occurredAt } of newestFirst) {
    if (issue === null) continue;
    const key = issueKey(projectId, issue);
    if (!latest.has(key)) latest.set(key, { issue: lookup.ref(projectId, issue), prNumber, mergedAt: occurredAt });
  }
  return okBlock([...latest.values()], [], mergedEntries.value.unrecordedCount);
}

/**
 * Sorts what the sources returned into the four blocks of the overview. A source that could not be
 * read only affects the blocks that use it. Missing titles are not a gap: the issue is listed by number.
 */
export function buildWorkOverview(input: WorkOverviewInput): WorkOverview {
  const { now, openIssues, groupQueues } = input;
  const lookup = new IssueLookup(input);
  const { inProgress, queued } = layOutWork(input, lookup);
  return {
    generatedAt: now,
    waiting: buildWaiting(input, lookup),
    inProgress: openIssues.ok ? okBlock(inProgress, gapsOf(groupQueues), openIssues.value.unrecordedCount) : unavailable(gapsOf(openIssues)),
    queued: groupQueues.ok ? okBlock(queued, gapsOf(openIssues)) : unavailable(gapsOf(groupQueues)),
    justMerged: buildJustMerged(input, lookup),
  };
}
