import {
  compareIssues, compareSince, compareValues, compareWaitingFor, issueKey,
  type IssueBook, type IssueNode, type IssueState, type QueueLine,
} from "./work-overview-issues.ts";
import type { InProgressChild, InProgressItem, QueuedItem } from "./work-overview-types.ts";

const isSplit = (node: IssueNode): boolean => node.children.length > 0;

function descendantsOf(node: IssueNode): readonly IssueNode[] {
  return node.children.flatMap((child) => [child, ...descendantsOf(child)]);
}

function rootOf(node: IssueNode): IssueNode {
  return node.parent === null ? node : rootOf(node.parent);
}

/** Once every sub-issue is done, a parent only counts for work of its own, such as the final judging. */
function hasOwnWork(state: IssueState): boolean {
  return state.kind === "lined" || (state.kind === "open" && state.progress.stage !== "breakdown");
}

/** An issue and all its sub-issues, however deep, which share one row. */
class Family {
  private readonly root: IssueNode;
  private readonly book: IssueBook;
  private readonly below: readonly IssueNode[];
  private readonly lowest: readonly IssueNode[];

  constructor(root: IssueNode, book: IssueBook) {
    this.root = root;
    this.book = book;
    this.below = descendantsOf(root);
    this.lowest = this.below.filter((node) => !isSplit(node));
  }

  /** `null` when nothing in the family is in progress or lined up below its root. */
  toRow(): InProgressItem | null {
    const issue = this.book.ref(this.root);
    if ([this.root, ...this.below].some((node) => this.needsRow(node))) {
      const children = this.below.toSorted(compareIssues).flatMap((node) => this.toChild(node));
      return { issue, progress: null, children, childrenTotal: this.lowest.length };
    }
    const state = this.book.stateOf(this.root);
    const standsAlone = !isSplit(this.root) || (!this.isUnfinished(this.root) && hasOwnWork(state));
    return state.kind === "open" && standsAlone ? { issue, progress: state.progress, children: [], childrenTotal: 0 } : null;
  }

  /** A sub-issue nothing is known about may still be unfinished. */
  private isUnfinished(parent: IssueNode): boolean {
    return descendantsOf(parent).some((node) => !isSplit(node) && this.book.stateOf(node).kind !== "done");
  }

  /** Whether this issue is a reason to show the row of the whole family. */
  private needsRow(node: IssueNode): boolean {
    const state = this.book.stateOf(node);
    if (isSplit(node) && this.isUnfinished(node)) {
      return state.kind === "open" || (state.kind === "lined" && state.current && node !== this.root);
    }
    if (node === this.root) return false;
    return isSplit(node) ? hasOwnWork(state) : state.kind === "open" || state.kind === "lined";
  }

  /** Layers in between are left out, unless all their sub-issues are done and they have work of their own. */
  private toChild(node: IssueNode): readonly InProgressChild[] {
    const state = this.book.stateOf(node);
    if (isSplit(node) && (this.isUnfinished(node) || !hasOwnWork(state))) return [];
    const issue = this.book.ref(node);
    switch (state.kind) {
      case "open": return [{ issue, progress: state.progress, waitingFor: null }];
      case "lined": return [{ issue, progress: null, waitingFor: state.waitingFor }];
      case "idle": return [{ issue, progress: null, waitingFor: { type: "unknown" } }];
      case "done":
      case "unknown":
        return [];
    }
  }
}

/** The longest-standing step of a row, which decides where the row goes. */
function rowSince({ progress, children }: InProgressItem): string | null {
  if (progress !== null) return progress.since;
  const [earliest = null] = children.map((child) => child.progress?.since ?? null).toSorted(compareSince);
  return earliest;
}

function compareRows(left: InProgressItem, right: InProgressItem): number {
  const bySince = compareSince(rowSince(left), rowSince(right));
  return bySince === 0 ? compareIssues(left.issue, right.issue) : bySince;
}

/** By first issue, then by the next ones; a group that ends sooner goes last. */
function compareGroups(left: readonly QueueLine[], right: readonly QueueLine[]): number {
  const byProject = compareValues(left[0]?.projectId ?? "", right[0]?.projectId ?? "");
  if (byProject !== 0) return byProject;
  const longer = left.length < right.length ? right : left;
  const differences = [...longer.keys()].map((index) =>
    compareValues(left[index]?.number ?? Infinity, right[index]?.number ?? Infinity));
  return differences.find((difference) => difference !== 0) ?? 0;
}

/** Keeps the order within each group. An issue in several groups stays where its `waitingFor` comes from. */
function layOutQueue(book: IssueBook, isListed: (line: QueueLine) => boolean): readonly QueueLine[] {
  const isDeciding = (line: QueueLine): boolean => {
    const state = book.stateOf(line);
    return state.kind === "lined" && compareWaitingFor(state.waitingFor, line.waitingFor) === 0;
  };
  const taken = new Set<string>();
  const groups = book.queues
    .map((lines) => lines.filter((line) => isListed(line) && isDeciding(line)))
    .toSorted(compareGroups)
    .map((lines) => lines.filter((line) => {
      const isFirst = !taken.has(issueKey(line));
      taken.add(issueKey(line));
      return isFirst;
    }));
  return groups.toSorted(compareGroups).flat();
}

/**
 * Lays out the issues in progress and the queued ones together, because each issue is listed once:
 * whatever belongs to a family with a row is not listed in the queue again.
 */
export function layOutWork(book: IssueBook, journalRead: boolean): { readonly inProgress: InProgressItem[]; readonly queued: QueuedItem[] } {
  const rows = new Map<IssueNode, InProgressItem>();
  // Without the journal it is unknown what has started, so everything lined up stays in the queue.
  const roots = journalRead ? [...book.nodes.values()].filter((node) => node.parent === null) : [];
  for (const root of roots) {
    const row = new Family(root, book).toRow();
    if (row !== null) rows.set(root, row);
  }
  const isListed = (line: QueueLine): boolean => {
    const node = book.nodes.get(issueKey(line));
    return node === undefined || !rows.has(rootOf(node));
  };
  return {
    inProgress: [...rows.values()].toSorted(compareRows),
    queued: layOutQueue(book, isListed).map((line) => ({ issue: book.ref(line), waitingFor: line.waitingFor })),
  };
}
