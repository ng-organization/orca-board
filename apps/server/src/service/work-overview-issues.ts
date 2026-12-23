import { contractParts } from "@orca-board/contract";
import type {
  GroupQueue, IssueInfo, OverviewIssueRef, OverviewProgress, OverviewSource, ProjectId, WaitingFor, WorkOverviewInput,
} from "./work-overview-types.ts";

// The one place that works out what an issue is: its name, where it belongs, and what state it is in.
// The blocks only decide where to show it.

const { JOURNAL_STAGES } = contractParts["work-groups/journal"].values;

export interface IssueId {
  readonly projectId: ProjectId;
  readonly number: number;
}

/** An issue among its parent and sub-issues. Following `parent` always ends: circular links are cut. */
export interface IssueNode extends IssueId {
  parent: IssueNode | null;
  children: readonly IssueNode[];
}

export type IssueState =
  | { readonly kind: "open"; readonly progress: OverviewProgress }
  /** In a work group but not started. `current`: the group is on it, although the journal does not know. */
  | { readonly kind: "lined"; readonly waitingFor: WaitingFor; readonly current: boolean }
  | { readonly kind: "done" }
  | { readonly kind: "idle" }
  /** Nothing was found out about it, so it must not be called "not started". */
  | { readonly kind: "unknown" };

/** One unfinished, not started issue of a work group. */
export interface QueueLine extends IssueId {
  readonly waitingFor: WaitingFor;
  readonly current: boolean;
}

/** Issue numbers repeat between projects, so nothing is ever looked up by number alone. */
export const issueKey = ({ projectId, number }: IssueId): `${ProjectId}#${string}` => `${projectId}#${String(number)}`;

export function valueOr<Value>(source: OverviewSource<Value>, fallback: Value): Value {
  return source.ok ? source.value : fallback;
}

export function compareValues<Value extends string | number>(left: Value, right: Value): number {
  return left === right ? 0 : left < right ? -1 : 1;
}

export function compareIssues(left: IssueId, right: IssueId): number {
  const byProject = compareValues(left.projectId, right.projectId);
  return byProject === 0 ? compareValues(left.number, right.number) : byProject;
}

/** Earliest first; unknown times last. */
export function compareSince(left: string | null, right: string | null): number {
  if (left === null || right === null) return Number(left === null) - Number(right === null);
  return Date.parse(left) - Date.parse(right);
}

/** Known before unknown, then the lower number. */
export function compareWaitingFor(left: WaitingFor, right: WaitingFor): number {
  const rank = (waitingFor: WaitingFor): number => waitingFor.type === "unknown" ? Infinity : waitingFor.number;
  return compareValues(rank(left), rank(right));
}

/** Several steps mean several checks at once: the later stage counts, and of equal ones the earlier start. */
function currentStep(steps: readonly OverviewProgress[]): OverviewProgress | null {
  const [step] = steps.toSorted((left, right) => {
    const byStage = JOURNAL_STAGES.indexOf(right.stage) - JOURNAL_STAGES.indexOf(left.stage);
    return byStage === 0 ? compareSince(left.since, right.since) : byStage;
  });
  return step === undefined ? null : { stage: step.stage, since: step.since, precision: step.precision };
}

function readOpen({ openIssues }: WorkOverviewInput): ReadonlyMap<string, OverviewProgress> {
  const issues = openIssues.ok ? openIssues.value.issues : [];
  return new Map(issues.flatMap(({ projectId, issue, progress: { done, steps } }) => {
    const progress = done ? null : currentStep(steps);
    return progress === null ? [] : [[issueKey({ projectId, number: issue }), progress] as const];
  }));
}

function readMerged({ mergedEntries }: WorkOverviewInput): ReadonlySet<string> {
  const entries = mergedEntries.ok ? mergedEntries.value.entries : [];
  return new Set(entries.flatMap(({ projectId, issue }) => issue === null ? [] : [issueKey({ projectId, number: issue })]));
}

function isInCycle(node: IssueNode): boolean {
  const seen = new Set<IssueNode>();
  let above = node.parent;
  while (above !== null && !seen.has(above)) {
    if (above === node) return true;
    seen.add(above);
    above = above.parent;
  }
  return false;
}

/** Links every issue to its direct parent, as far as that parent could be read. */
function linkIssues(infos: ReadonlyMap<string, IssueInfo>, others: readonly IssueId[]): ReadonlyMap<string, IssueNode> {
  const nodes = new Map<string, IssueNode>();
  const nodeOf = ({ projectId, number }: IssueId): IssueNode => {
    const key = issueKey({ projectId, number });
    const node = nodes.get(key) ?? { projectId, number, parent: null, children: [] };
    nodes.set(key, node);
    return node;
  };
  const known = [...infos.values()].toSorted(compareIssues);
  for (const { projectId, number, childNumbers } of known) {
    for (const child of childNumbers) nodeOf({ projectId, number: child }).parent = nodeOf({ projectId, number });
  }
  // What the sub-issue itself says wins over what a parent lists.
  for (const { projectId, number, parentNumber } of known) {
    if (parentNumber === null || !infos.has(issueKey({ projectId, number: parentNumber }))) continue;
    nodeOf({ projectId, number }).parent = nodeOf({ projectId, number: parentNumber });
  }
  for (const other of others) nodeOf(other);
  for (const node of [...nodes.values()].filter(isInCycle)) node.parent = null;
  for (const [parent, children] of Map.groupBy(nodes.values(), (node) => node.parent)) {
    if (parent !== null) parent.children = children;
  }
  return nodes;
}

export class IssueBook {
  readonly nodes: ReadonlyMap<string, IssueNode>;
  /** What is lined up in each group, in the order of the group. */
  readonly queues: readonly (readonly QueueLine[])[];
  private readonly infos: ReadonlyMap<string, IssueInfo>;
  private readonly projectNames: ReadonlyMap<string, string>;
  private readonly open: ReadonlyMap<string, OverviewProgress>;
  private readonly merged: ReadonlySet<string>;
  /** Every issue a group is on or has lined up. */
  private readonly inGroups: ReadonlySet<string>;
  private readonly lined: ReadonlyMap<string, readonly QueueLine[]>;

  constructor(input: WorkOverviewInput) {
    this.infos = new Map(valueOr(input.issueInfo, []).map((info) => [issueKey(info), info]));
    this.projectNames = new Map(valueOr(input.projects, []).map((project) => [project.projectId, project.projectName]));
    this.open = readOpen(input);
    this.merged = readMerged(input);
    this.inGroups = new Set(valueOr(input.groupQueues, []).flatMap(({ projectId, currentIssue, queuedIssues }) =>
      [...(currentIssue === null ? [] : [currentIssue]), ...queuedIssues].map((number) => issueKey({ projectId, number }))));
    this.queues = valueOr(input.groupQueues, []).map((queue) => this.readQueue(queue, input.openIssues.ok));
    this.lined = Map.groupBy(this.queues.flat(), issueKey);
    const inJournal = input.openIssues.ok ? input.openIssues.value.issues : [];
    this.nodes = linkIssues(this.infos, [
      ...inJournal.map(({ projectId, issue }) => ({ projectId, number: issue })),
      ...this.queues.flat(),
    ]);
  }

  ref({ projectId, number }: IssueId): OverviewIssueRef {
    return {
      projectId,
      projectName: this.projectNames.get(projectId) ?? null,
      number,
      title: this.infos.get(issueKey({ projectId, number }))?.title ?? null,
    };
  }

  stateOf(issue: IssueId): IssueState {
    const key = issueKey(issue);
    const progress = this.open.get(key);
    if (progress !== undefined) return { kind: "open", progress };
    if (this.isDone(key)) return { kind: "done" };
    const lines = this.lined.get(key) ?? [];
    const [line] = lines.toSorted((left, right) => compareWaitingFor(left.waitingFor, right.waitingFor));
    if (line !== undefined) return { kind: "lined", waitingFor: line.waitingFor, current: lines.some(({ current }) => current) };
    return { kind: this.infos.has(key) ? "idle" : "unknown" };
  }

  /**
   * GitHub decides, with one exception: a merged issue that was never closed there is done as well,
   * unless a group has it lined up again. Without an answer from GitHub, merge records decide.
   */
  private isDone(key: string): boolean {
    if (this.open.has(key)) return false;
    const info = this.infos.get(key);
    if (info === undefined) return this.merged.has(key);
    return info.closed || (this.merged.has(key) && !this.inGroups.has(key));
  }

  /** Each issue waits for the nearest unfinished one before it, whether that one has started or not. */
  private readQueue({ projectId, currentIssue, queuedIssues }: GroupQueue, journalRead: boolean): readonly QueueLine[] {
    const numbers = new Set(currentIssue === null ? queuedIssues : [currentIssue, ...queuedIssues]);
    const unfinished = [...numbers].filter((number) => !this.isDone(issueKey({ projectId, number })));
    return unfinished.flatMap((number, index) => {
      const current = number === currentIssue;
      // Without the journal nobody knows whether the current issue is missing from it.
      if (this.open.has(issueKey({ projectId, number })) || (current && !journalRead)) return [];
      const predecessor = unfinished[index - 1];
      const waitingFor: WaitingFor = predecessor === undefined ? { type: "unknown" } : { type: "group_predecessor", number: predecessor };
      return [{ projectId, number, waitingFor, current }];
    });
  }
}
