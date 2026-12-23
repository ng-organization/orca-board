import type { AgentId, AgentSummary, ProjectId, TerminalId } from "@orca-board/contract";
import { parseKnownTeamRole } from "../../terminals/tree/role-labels.ts";
import type { TreeGuide } from "../../terminals/tree/TerminalTreeParts.tsx";
import type {
  AnyTreeNode,
  ProjectTreeSection,
  TerminalTreeNode,
} from "./terminal-tree.ts";

export type FlatTreeRow =
  | {
      readonly kind: "terminal";
      readonly key: string;
      readonly node: TerminalTreeNode;
      readonly depth: number;
      readonly guides: readonly TreeGuide[];
      readonly parentRowKey: string | null;
      readonly inCollapsedRootGroup: boolean;
      readonly suppressGroupLabel: boolean;
    }
  | {
      readonly kind: "team_group";
      readonly key: string;
      readonly groupName: string;
      readonly projectId: ProjectId;
      readonly depth: number;
      readonly guides: readonly TreeGuide[];
      readonly parentRowKey: string | null;
      readonly inCollapsedRootGroup: boolean;
    }
  | {
      readonly kind: "plain_toggle";
      readonly key: string;
      readonly toggleId: string;
      readonly isProjectRoot: boolean;
      readonly count: number;
      readonly expanded: boolean;
      readonly depth: number;
      readonly guides: readonly TreeGuide[];
      readonly parentRowKey: string | null;
    };

export type TreeKeyAction =
  | { readonly type: "focus"; readonly rowKey: string; readonly index: number }
  | { readonly type: "toggle"; readonly toggleId: string }
  | { readonly type: "activate"; readonly row: FlatTreeRow }
  | { readonly type: "mark_read"; readonly agent: AgentSummary };

const childGuide = (ancestors: readonly TreeGuide[], isLast: boolean): readonly TreeGuide[] => [
  ...ancestors, isLast ? "elbow" : "tee",
];

const nextAncestors = (ancestors: readonly TreeGuide[], isLast: boolean): readonly TreeGuide[] => [
  ...ancestors, isLast ? "blank" : "pipe",
];

function shouldSuppressGroup(node: TerminalTreeNode, enclosingGroup: string | null): boolean {
  return enclosingGroup !== null && node.item.groupLabel === enclosingGroup;
}

function rowKeyForNode(node: AnyTreeNode): string {
  return node.item.kind === "group"
    ? `team-group-${node.item.groupName}`
    : `terminal-${node.item.terminalId}`;
}

interface FlattenContext {
  readonly expandedToggleIds: ReadonlySet<string>;
  /** Phones leave out a work group's own row when its one lead can stand for it. */
  readonly foldSingleLeadGroups: boolean;
  readonly out: FlatTreeRow[];
}

interface DrawnNode {
  readonly node: AnyTreeNode;
  /** The group whose row was left out in favour of `node`. */
  readonly foldedGroup: string | null;
}

/** The node that gets the row: the group itself, or its lead when that lead is all the group row holds. */
function resolveDrawnNode(node: AnyTreeNode, context: FlattenContext): DrawnNode {
  if (!context.foldSingleLeadGroups || node.item.kind !== "group") return { node, foldedGroup: null };
  const [lead, ...others] = [...node.visibleChildren, ...node.collapsedPlainChildren];
  if (lead === undefined || others.length > 0 || lead.item.kind === "group") return { node, foldedGroup: null };
  return parseKnownTeamRole(lead.item.roleLabel) === "lead"
    ? { node: lead, foldedGroup: node.item.groupName }
    : { node, foldedGroup: null };
}

function groupForChildren(drawn: DrawnNode, enclosingGroup: string | null): string | null {
  return drawn.node.item.kind === "group" ? drawn.node.item.groupName : (drawn.foldedGroup ?? enclosingGroup);
}

function pushNodeRow(
  node: AnyTreeNode,
  guides: readonly TreeGuide[],
  parentRowKey: string | null,
  inCollapsedRootGroup: boolean,
  enclosingGroup: string | null,
  out: FlatTreeRow[],
): string {
  const key = rowKeyForNode(node);
  if (node.item.kind === "group") {
    out.push({
      kind: "team_group",
      key,
      groupName: node.item.groupName,
      projectId: node.item.projectId,
      depth: guides.length,
      guides,
      parentRowKey,
      inCollapsedRootGroup,
    });
  } else {
    const termNode: TerminalTreeNode = { ...node, item: node.item };
    out.push({
      kind: "terminal",
      key,
      node: termNode,
      depth: guides.length,
      guides,
      parentRowKey,
      inCollapsedRootGroup,
      suppressGroupLabel: shouldSuppressGroup(termNode, enclosingGroup),
    });
  }
  return key;
}

function appendPlainSubtree(
  treeNode: AnyTreeNode,
  guides: readonly TreeGuide[],
  ancestors: readonly TreeGuide[],
  parentRowKey: string | null,
  inCollapsedRootGroup: boolean,
  enclosingGroup: string | null,
  context: FlattenContext,
): void {
  const drawn = resolveDrawnNode(treeNode, context);
  const { node } = drawn;
  const key = pushNodeRow(
    node, guides, parentRowKey, inCollapsedRootGroup, enclosingGroup, context.out,
  );
  const nextGroup = groupForChildren(drawn, enclosingGroup);
  const kids = node.collapsedPlainChildren;
  for (let i = 0; i < kids.length; i += 1) {
    const child = kids[i];
    if (child === undefined) continue;
    const isLast = i === kids.length - 1;
    appendPlainSubtree(
      child, childGuide(ancestors, isLast), nextAncestors(ancestors, isLast),
      key, inCollapsedRootGroup, nextGroup, context,
    );
  }
}

function appendVisibleNode(
  treeNode: AnyTreeNode,
  guides: readonly TreeGuide[],
  ancestors: readonly TreeGuide[],
  parentRowKey: string | null,
  enclosingGroup: string | null,
  context: FlattenContext,
): void {
  const drawn = resolveDrawnNode(treeNode, context);
  const { node } = drawn;
  const key = pushNodeRow(node, guides, parentRowKey, false, enclosingGroup, context.out);
  const nextGroup = groupForChildren(drawn, enclosingGroup);
  const toggleId = node.item.kind === "group" ? node.item.groupKey : node.item.terminalId;
  const hasToggle = node.collapsedPlainChildren.length > 0;
  const expanded = hasToggle && context.expandedToggleIds.has(toggleId);
  const expandedPlains = expanded ? node.collapsedPlainChildren : [];
  const totalSlots = node.visibleChildren.length + (hasToggle ? 1 : 0) + expandedPlains.length;
  let slot = 0;

  for (const child of node.visibleChildren) {
    const isLast = slot === totalSlots - 1;
    slot += 1;
    appendVisibleNode(
      child, childGuide(ancestors, isLast), nextAncestors(ancestors, isLast),
      key, nextGroup, context,
    );
  }
  if (hasToggle) {
    const isLast = slot === totalSlots - 1;
    slot += 1;
    context.out.push({
      kind: "plain_toggle", key: `plain-toggle-${toggleId}`, toggleId,
      isProjectRoot: false, count: node.collapsedPlainCount, expanded,
      depth: ancestors.length + 1, guides: childGuide(ancestors, isLast), parentRowKey: key,
    });
  }
  for (const child of expandedPlains) {
    const isLast = slot === totalSlots - 1;
    slot += 1;
    appendPlainSubtree(
      child, childGuide(ancestors, isLast), nextAncestors(ancestors, isLast),
      key, false, nextGroup, context,
    );
  }
}

/**
 * Flattens an entire project tree (visible roots, team group rows, per-parent
 * plain toggles, and the project-level collapsed plain roots toggle) into a
 * single ordered list of WAI-ARIA `treeitem` rows. Levels and parent rows follow
 * what is drawn, so keyboard and screen readers agree with the screen.
 */
export function flattenProjectTreeRows(
  section: ProjectTreeSection,
  expandedToggleIds: ReadonlySet<string>,
  options?: { readonly foldSingleLeadGroups?: boolean },
): readonly FlatTreeRow[] {
  const rows: FlatTreeRow[] = [];
  const context: FlattenContext = { expandedToggleIds, foldSingleLeadGroups: options?.foldSingleLeadGroups === true, out: rows };
  for (const root of section.visibleRoots) {
    appendVisibleNode(root, [], [], null, null, context);
  }
  if (section.collapsedPlainRoots.length > 0) {
    const toggleId = section.project.id;
    const toggleKey = `plain-toggle-${toggleId}`;
    const expanded = expandedToggleIds.has(toggleId);
    rows.push({
      kind: "plain_toggle", key: toggleKey, toggleId, isProjectRoot: true,
      count: section.collapsedPlainCount, expanded, depth: 0, guides: [],
      parentRowKey: null,
    });
    if (expanded) {
      for (const root of section.collapsedPlainRoots) {
        appendPlainSubtree(root, [], [], toggleKey, true, null, context);
      }
    }
  }
  return rows;
}

function focusAt(rows: readonly FlatTreeRow[], targetIndex: number): TreeKeyAction | null {
  const target = rows[targetIndex];
  return target !== undefined ? { type: "focus", rowKey: target.key, index: targetIndex } : null;
}

function resolveArrowRight(
  rows: readonly FlatTreeRow[],
  index: number,
  row: FlatTreeRow,
): TreeKeyAction | null {
  const next = rows[index + 1];
  if (row.kind === "plain_toggle") {
    return row.expanded ? focusAt(rows, index + 1) : { type: "toggle", toggleId: row.toggleId };
  }
  return next !== undefined && next.depth > row.depth ? focusAt(rows, index + 1) : null;
}

function resolveArrowLeft(rows: readonly FlatTreeRow[], row: FlatTreeRow): TreeKeyAction | null {
  if (row.kind === "plain_toggle" && row.expanded) {
    return { type: "toggle", toggleId: row.toggleId };
  }
  if (row.parentRowKey === null) return null;
  const parentIndex = rows.findIndex((candidate) => candidate.key === row.parentRowKey);
  return parentIndex >= 0 ? focusAt(rows, parentIndex) : null;
}

export function resolveTreeKeyAction(
  rows: readonly FlatTreeRow[],
  index: number,
  key: string,
  options?: { readonly allowMarkRead?: boolean },
): TreeKeyAction | null {
  const row = rows[index];
  if (row === undefined) return null;
  switch (key) {
    case "ArrowDown":
      return focusAt(rows, index + 1);
    case "ArrowUp":
      return focusAt(rows, index - 1);
    case "Home":
      return focusAt(rows, 0);
    case "End":
      return focusAt(rows, rows.length - 1);
    case "ArrowRight":
      return resolveArrowRight(rows, index, row);
    case "ArrowLeft":
      return resolveArrowLeft(rows, row);
    case "Enter":
      return row.kind === "team_group" ? null : { type: "activate", row };
    case " ":
      if (row.kind === "plain_toggle") return { type: "activate", row };
      if (
        row.kind === "terminal" &&
        options?.allowMarkRead === true &&
        row.node.item.kind === "agent" &&
        row.node.item.agent.status === "new_reply"
      ) {
        return { type: "mark_read", agent: row.node.item.agent };
      }
      return null;
    default:
      return null;
  }
}

export function findSelectedRowIndex(
  rows: readonly FlatTreeRow[],
  selectedAgentId: AgentId | null,
  selectedTerminalId: TerminalId | null,
): number {
  return rows.findIndex(
    (r) =>
      r.kind === "terminal" &&
      ((r.node.item.kind === "agent" && r.node.item.agent.id === selectedAgentId) ||
        (r.node.item.kind === "plain" && r.node.item.terminal.id === selectedTerminalId)),
  );
}

export function resolveActiveRowKey(
  rows: readonly FlatTreeRow[],
  focusedRowKey: string | null,
  selectedIndex: number,
): string | null {
  if (focusedRowKey !== null && rows.some((r) => r.key === focusedRowKey)) return focusedRowKey;
  return rows[selectedIndex]?.key ?? rows[0]?.key ?? null;
}
