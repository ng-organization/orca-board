import type { AgentId, AgentSummary, ProjectGroup, ProjectId, TerminalId } from "@orca-board/contract";
import { attentionSinceOfAgent, compareAgentsByAttention } from "../state/activity-waiting.ts";
import {
  agentUnhandledTier,
  buildTreeEntriesAndRawParents,
  collectNonBaseTerminals,
  compareOptionalPinOrder,
  compareTerminalEntries,
  minPinOrderKey,
  pinOrderKeyOfEntry,
  type AgentAttentionComparator,
  type GroupEntry,
  type PinOrderKey,
  type TerminalEntry,
  type TreeEntry,
  type UnhandledPriorityTier,
} from "../../terminals/tree/team-tree-roles.ts";

interface BaseTreeNode<TItem> {
  readonly item: TItem;
  readonly depth: number;
  readonly containsAgent: boolean;
  readonly containsPinned: boolean;
  readonly earliestPin: PinOrderKey | null;
  readonly visibleChildren: readonly AnyTreeNode[];
  readonly collapsedPlainChildren: readonly AnyTreeNode[];
  readonly collapsedPlainCount: number;
  readonly subtreeTerminalCount: number;
  readonly subtreeAgentCount: number;
  readonly subtreeWorkingCount: number;
  readonly subtreeWaitingCount: number;
  readonly earliestWaitingSince: string | null;
  readonly unhandledTier: UnhandledPriorityTier;
  readonly subtreePlainCount: number;
}

export type TerminalTreeNode = BaseTreeNode<TerminalEntry>;

type TeamGroupTreeNode = BaseTreeNode<GroupEntry>;

export type AnyTreeNode = TerminalTreeNode | TeamGroupTreeNode;

export interface ProjectTreeSection {
  readonly project: ProjectGroup;
  readonly visibleRoots: readonly AnyTreeNode[];
  readonly collapsedPlainRoots: readonly AnyTreeNode[];
  readonly collapsedPlainCount: number;
  readonly hasPinned: boolean;
  readonly earliestPin: PinOrderKey | null;
  readonly waitingCount: number;
  readonly earliestWaitingSince: string | null;
  readonly unhandledTier: UnhandledPriorityTier;
  readonly agentCount: number;
  readonly workingCount: number;
  readonly plainCount: number;
}

export function isAgentWorkingRingSpinning(agent: AgentSummary): boolean {
  return agent.status === "working" && (agent.anomaly ?? null) === null;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const minTimestamp = (a: string | null, b: string | null): string | null =>
  a === null ? b : b === null ? a : a <= b ? a : b;
const minUnhandledTier = (a: UnhandledPriorityTier, b: UnhandledPriorityTier): UnhandledPriorityTier =>
  a <= b ? a : b;

function compareWaitingOrder(a: string | null, b: string | null): number {
  if ((a !== null) !== (b !== null)) return a !== null ? -1 : 1;
  return a !== null && b !== null && a !== b ? compareText(a, b) : 0;
}

function compareGroupNodes(a: TeamGroupTreeNode, b: TeamGroupTreeNode): number {
  const waitDiff = compareWaitingOrder(a.earliestWaitingSince, b.earliestWaitingSince);
  if (waitDiff !== 0) return waitDiff;
  const tierDiff = a.unhandledTier - b.unhandledTier;
  return tierDiff !== 0 ? tierDiff : compareText(a.item.groupName, b.item.groupName);
}

function compareTreeNodes(a: AnyTreeNode, b: AnyTreeNode, compareAgents: AgentAttentionComparator): number {
  const pinDiff = compareOptionalPinOrder(a.earliestPin, b.earliestPin);
  if (pinDiff !== 0) return pinDiff;
  if (a.item.kind === "group" && b.item.kind === "group") {
    return compareGroupNodes({ ...a, item: a.item }, { ...b, item: b.item });
  }
  if (a.item.kind === "group") return b.item.kind === "agent" ? 1 : -1;
  if (b.item.kind === "group") return a.item.kind === "agent" ? -1 : 1;
  return compareTerminalEntries(a.item, b.item, compareAgents);
}

const compareByTier = (a: AgentSummary, b: AgentSummary): number =>
  agentUnhandledTier(a.status) - agentUnhandledTier(b.status);

const compareAgentsInTree: AgentAttentionComparator = (a, b) => compareAgentsByAttention(a, b, compareByTier);

function compareProjectTreeSections(a: ProjectTreeSection, b: ProjectTreeSection): number {
  const pinDiff = compareOptionalPinOrder(a.earliestPin, b.earliestPin);
  if (pinDiff !== 0) return pinDiff;
  const waitDiff = compareWaitingOrder(a.earliestWaitingSince, b.earliestWaitingSince);
  if (waitDiff !== 0) return waitDiff;
  const tierDiff = a.unhandledTier - b.unhandledTier;
  if (tierDiff !== 0) return tierDiff;
  const nameDiff = compareText(a.project.name, b.project.name);
  return nameDiff !== 0 ? nameDiff : compareText(a.project.id, b.project.id);
}

function pickCycleRoot(
  cycleKeys: readonly string[],
  entriesByKey: ReadonlyMap<string, TreeEntry>,
): string | null {
  let bestKey: string | null = null;
  let bestEntry: TerminalEntry | null = null;
  for (const key of cycleKeys) {
    const entry = entriesByKey.get(key);
    if (entry === undefined || entry.kind === "group") continue;
    if (bestEntry === null || compareTerminalEntries(entry, bestEntry) < 0) {
      bestKey = key;
      bestEntry = entry;
    }
  }
  return bestKey;
}

function breakCycleFrom(
  startKey: string,
  parents: Map<string, string | null>,
  state: Map<string, 0 | 1 | 2>,
  entriesByKey: ReadonlyMap<string, TreeEntry>,
): void {
  const path: string[] = [];
  const pathIndex = new Map<string, number>();
  let current: string | null = startKey;
  while (current !== null && (state.get(current) ?? 0) === 0) {
    pathIndex.set(current, path.length);
    path.push(current);
    state.set(current, 1);
    current = parents.get(current) ?? null;
  }
  if (current !== null && state.get(current) === 1) {
    const rootKey = pickCycleRoot(path.slice(pathIndex.get(current) ?? 0), entriesByKey);
    if (rootKey !== null) parents.set(rootKey, null);
  }
  for (const key of path) state.set(key, 2);
}

function partitionNodes(nodes: readonly AnyTreeNode[]) {
  const visible: AnyTreeNode[] = [];
  const collapsedPlain: AnyTreeNode[] = [];
  let collapsedPlainCount = 0;
  let terminalCount = 0;
  let agentCount = 0;
  let workingCount = 0;
  let waitingCount = 0;
  let earliestWaitingSince: string | null = null;
  let unhandledTier: UnhandledPriorityTier = 3;
  let earliestPin: PinOrderKey | null = null;
  let plainCount = 0;
  for (const node of nodes) {
    terminalCount += node.subtreeTerminalCount;
    agentCount += node.subtreeAgentCount;
    workingCount += node.subtreeWorkingCount;
    waitingCount += node.subtreeWaitingCount;
    earliestWaitingSince = minTimestamp(earliestWaitingSince, node.earliestWaitingSince);
    unhandledTier = minUnhandledTier(unhandledTier, node.unhandledTier);
    earliestPin = minPinOrderKey(earliestPin, node.earliestPin);
    plainCount += node.subtreePlainCount;
    if (node.containsAgent || node.containsPinned) visible.push(node);
    else {
      collapsedPlain.push(node);
      collapsedPlainCount += node.subtreeTerminalCount;
    }
  }
  return {
    visible, collapsedPlain, collapsedPlainCount,
    terminalCount, agentCount, workingCount, waitingCount, earliestWaitingSince, unhandledTier, earliestPin, plainCount,
  };
}

function buildNode(
  key: string,
  depth: number,
  entriesByKey: ReadonlyMap<string, TreeEntry>,
  childrenByParent: ReadonlyMap<string, readonly string[]>,
  compareAgents: AgentAttentionComparator,
): AnyTreeNode {
  const item = entriesByKey.get(key);
  if (item === undefined) throw new Error(`Missing terminal tree item: ${key}`);
  const children = (childrenByParent.get(key) ?? [])
    .map((childKey) => buildNode(childKey, depth + 1, entriesByKey, childrenByParent, compareAgents))
    .sort((a, b) => compareTreeNodes(a, b, compareAgents));
  const s = partitionNodes(children);
  if (item.kind === "group") {
    return {
      item, depth, containsAgent: s.agentCount > 0,
      containsPinned: s.earliestPin !== null, earliestPin: s.earliestPin,
      visibleChildren: s.visible, collapsedPlainChildren: s.collapsedPlain,
      collapsedPlainCount: s.collapsedPlainCount, subtreeTerminalCount: s.terminalCount,
      subtreeAgentCount: s.agentCount, subtreeWorkingCount: s.workingCount,
      subtreeWaitingCount: s.waitingCount,
      earliestWaitingSince: s.earliestWaitingSince, unhandledTier: s.unhandledTier, subtreePlainCount: s.plainCount,
    };
  }
  const subtreeAgentCount = s.agentCount + (item.kind === "agent" ? 1 : 0);
  const isWorking = item.kind === "agent" && isAgentWorkingRingSpinning(item.agent);
  const isWaiting = item.kind === "agent" && item.agent.status === "waiting";
  const selfAttentionSince =
    item.kind === "agent" ? attentionSinceOfAgent(item.agent) : null;
  const selfUnhandledTier: UnhandledPriorityTier =
    item.kind === "agent" ? agentUnhandledTier(item.agent.status) : 3;
  const earliestPin = minPinOrderKey(s.earliestPin, pinOrderKeyOfEntry(item));
  return {
    item, depth, containsAgent: subtreeAgentCount > 0,
    containsPinned: earliestPin !== null, earliestPin,
    visibleChildren: s.visible, collapsedPlainChildren: s.collapsedPlain,
    collapsedPlainCount: s.collapsedPlainCount, subtreeTerminalCount: s.terminalCount + 1,
    subtreeAgentCount, subtreeWorkingCount: s.workingCount + (isWorking ? 1 : 0),
    subtreeWaitingCount: s.waitingCount + (isWaiting ? 1 : 0),
    earliestWaitingSince: minTimestamp(s.earliestWaitingSince, selfAttentionSince),
    unhandledTier: minUnhandledTier(s.unhandledTier, selfUnhandledTier),
    subtreePlainCount: s.plainCount + (item.kind === "plain" ? 1 : 0),
  };
}

function indexTreeEdges(projects: readonly ProjectGroup[]): {
  readonly entriesByKey: ReadonlyMap<string, TreeEntry>;
  readonly childrenByParent: ReadonlyMap<string, readonly string[]>;
  readonly rootsByProject: ReadonlyMap<ProjectId, readonly string[]>;
} {
  const itemsById = collectNonBaseTerminals(projects);
  const { entriesByKey, parents } = buildTreeEntriesAndRawParents(itemsById);
  const state = new Map<string, 0 | 1 | 2>();
  for (const key of entriesByKey.keys()) {
    if ((state.get(key) ?? 0) === 0) breakCycleFrom(key, parents, state, entriesByKey);
  }

  const childrenByParent = new Map<string, string[]>();
  const rootsByProject = new Map<ProjectId, string[]>();
  for (const [key, entry] of entriesByKey) {
    const parentKey = parents.get(key) ?? null;
    const map = parentKey === null ? rootsByProject : childrenByParent;
    const bucketKey = parentKey === null ? entry.projectId : parentKey;
    const list = map.get(bucketKey);
    if (list === undefined) map.set(bucketKey, [key]);
    else list.push(key);
  }
  return { entriesByKey, childrenByParent, rootsByProject };
}

/**
 * Builds the board-wide project card forest: projects containing pinned items
 * sort first by earliest `pinnedAt`, pinned conversations/terminals bubble to
 * the top while keeping team-role hierarchy intact, `base` terminals are hidden
 * and unwrapped, and unpinned plain terminals collapse into a trailing group.
 */
export function buildTerminalTree(
  projects: readonly ProjectGroup[],
): readonly ProjectTreeSection[] {
  const { entriesByKey, childrenByParent, rootsByProject } = indexTreeEdges(projects);
  const sections: ProjectTreeSection[] = [];
  for (const project of projects) {
    const rootKeys = rootsByProject.get(project.id);
    if (rootKeys === undefined || rootKeys.length === 0) continue;
    const roots = rootKeys
      .map((key) => buildNode(key, 0, entriesByKey, childrenByParent, compareAgentsInTree))
      .sort((a, b) => compareTreeNodes(a, b, compareAgentsInTree));
    const s = partitionNodes(roots);
    sections.push({
      project, visibleRoots: s.visible, collapsedPlainRoots: s.collapsedPlain,
      collapsedPlainCount: s.collapsedPlainCount,
      hasPinned: s.earliestPin !== null, earliestPin: s.earliestPin,
      waitingCount: s.waitingCount,
      earliestWaitingSince: s.earliestWaitingSince,
      unhandledTier: s.unhandledTier,
      agentCount: s.agentCount,
      workingCount: s.workingCount,
      plainCount: s.plainCount,
    });
  }
  sections.sort(compareProjectTreeSections);
  return sections;
}

export type TreeSelectionTarget =
  | { readonly kind: "agent"; readonly agentId: AgentId }
  | { readonly kind: "terminal"; readonly terminalId: TerminalId };

function nodeContainsSelection(node: AnyTreeNode, target: TreeSelectionTarget): boolean {
  const { item } = node;
  if (target.kind === "agent" && item.kind === "agent") {
    if (item.agent.id === target.agentId) return true;
  } else if (target.kind === "terminal" && item.kind === "plain") {
    if (item.terminal.id === target.terminalId) return true;
  }
  return (
    node.visibleChildren.some((child) => nodeContainsSelection(child, target)) ||
    node.collapsedPlainChildren.some((child) => nodeContainsSelection(child, target))
  );
}

export function findProjectIdForSelection(
  sections: readonly ProjectTreeSection[],
  target: TreeSelectionTarget,
): ProjectId | null {
  for (const section of sections) {
    if (
      section.visibleRoots.some((node) => nodeContainsSelection(node, target)) ||
      section.collapsedPlainRoots.some((node) => nodeContainsSelection(node, target))
    ) {
      return section.project.id;
    }
  }
  return null;
}
