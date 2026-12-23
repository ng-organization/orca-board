import { contractParts } from "@orca-board/contract";
import { compareSince, issueKey, valueOr, type IssueLookup } from "./work-overview-issues.ts";
import type {
  GroupQueue, InProgressChild, InProgressItem, IssueInfo, ProjectId, QueuedItem, WaitingFor, WorkOverviewInput,
} from "./work-overview-types.ts";

const { JOURNAL_STAGES } = contractParts["work-groups/journal"].values;

type Progress = NonNullable<InProgressItem["progress"]>;

interface OpenIssue {
  readonly projectId: ProjectId;
  readonly number: number;
  readonly progress: Progress;
}

interface QueuedIssue {
  readonly projectId: ProjectId;
  readonly number: number;
  readonly waitingFor: WaitingFor;
}

/** Several steps mean several checks at once: the later stage counts, and of equal ones the earlier start. */
function currentStep(steps: readonly Progress[]): Progress | null {
  const [step] = steps.toSorted((left, right) => {
    const byStage = JOURNAL_STAGES.indexOf(right.stage) - JOURNAL_STAGES.indexOf(left.stage);
    return byStage === 0 ? compareSince(left.since, right.since) : byStage;
  });
  return step === undefined ? null : { stage: step.stage, since: step.since, precision: step.precision };
}

function collectOpen({ openIssues }: WorkOverviewInput): ReadonlyMap<string, OpenIssue> {
  const issues = openIssues.ok ? openIssues.value.issues : [];
  return new Map(issues.flatMap(({ projectId, issue, progress: { done, steps } }) => {
    const progress = done ? null : currentStep(steps);
    return progress === null ? [] : [[issueKey(projectId, issue), { projectId, number: issue, progress }] as const];
  }));
}

/** Each queued issue waits for the one right before it, even when that one has started already. */
function collectQueued(queues: readonly GroupQueue[]): ReadonlyMap<string, QueuedIssue> {
  return new Map(queues.flatMap(({ projectId, currentIssue, queuedIssues }) => queuedIssues.map((number, index) => {
    const predecessor = index === 0 ? currentIssue : queuedIssues[index - 1] ?? null;
    const waitingFor: WaitingFor = predecessor === null ? { type: "unknown" } : { type: "group_predecessor", number: predecessor };
    return [issueKey(projectId, number), { projectId, number, waitingFor }] as const;
  })));
}

function collectMerged({ mergedEntries }: WorkOverviewInput): ReadonlySet<string> {
  const entries = mergedEntries.ok ? mergedEntries.value.entries : [];
  return new Set(entries.flatMap(({ projectId, issue }) => issue === null ? [] : [issueKey(projectId, issue)]));
}

/** The longest-standing step of a row, which decides where the row goes. */
function rowSince({ progress, children }: InProgressItem): string | null {
  if (progress !== null) return progress.since;
  const [earliest = null] = children.map((child) => child.progress?.since ?? null).toSorted(compareSince);
  return earliest;
}

/**
 * Lays out the issues in progress and the queued ones together, because each issue is listed once:
 * a queued sub-issue goes under its parent, everything else that is queued goes to the queue.
 */
export function layOutWork(
  input: WorkOverviewInput,
  lookup: IssueLookup,
): { readonly inProgress: InProgressItem[]; readonly queued: QueuedItem[] } {
  const open = collectOpen(input);
  const queued = collectQueued(valueOr(input.groupQueues, []));
  const merged = collectMerged(input);
  /** Issues that belong to a parent, or are one: they get no row of their own. */
  const inFamily = new Set<string>();
  const listed = new Set<string>(open.keys());

  const toChild = (projectId: ProjectId, number: number): InProgressChild[] => {
    const key = issueKey(projectId, number);
    const progress = open.get(key)?.progress ?? null;
    if (progress === null && (lookup.isClosed(key) || merged.has(key))) return [];
    const waitingFor = progress === null ? queued.get(key)?.waitingFor ?? { type: "unknown" } : null;
    return [{ issue: lookup.ref(projectId, number), progress, waitingFor }];
  };
  const toParentRow = (parent: IssueInfo, numbers: readonly number[]): InProgressItem[] => {
    const children = numbers.flatMap((number) => toChild(parent.projectId, number));
    const keys = children.map(({ issue }) => issueKey(issue.projectId, issue.number));
    for (const key of [issueKey(parent.projectId, parent.number), ...keys]) inFamily.add(key);
    if (!keys.some((key) => open.has(key) || queued.has(key))) return [];
    for (const key of keys) listed.add(key);
    return [{ issue: lookup.ref(parent.projectId, parent.number), progress: null, children, childrenTotal: numbers.length }];
  };

  // Without the journal it is unknown what has started, so everything queued stays in the queue.
  const parentRows = input.openIssues.ok ? lookup.families().flatMap(({ parent, children }) => toParentRow(parent, children)) : [];
  const ownRows = [...open].filter(([key]) => !inFamily.has(key)).map(([, { projectId, number, progress }]) =>
    ({ issue: lookup.ref(projectId, number), progress, children: [], childrenTotal: 0 }));

  return {
    inProgress: [...parentRows, ...ownRows].toSorted((left, right) => compareSince(rowSince(left), rowSince(right))),
    queued: [...queued].filter(([key]) => !listed.has(key)).map(([, { projectId, number, waitingFor }]) =>
      ({ issue: lookup.ref(projectId, number), waitingFor })),
  };
}
