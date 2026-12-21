import {
  compareAgentSummaries,
  comparePlainTerminalSummaries,
  type AgentSummary,
  type PlainTerminalSummary,
  type ProjectGroup,
  type ProjectId,
  type TerminalId,
} from "@orca-board/contract";
import { isSideRole, parseKnownTeamRole } from "./role-labels.ts";

export interface PinOrderKey {
  readonly pinnedAt: string;
  readonly pinnedAtMs: number;
  readonly terminalId: TerminalId;
}

export type TerminalEntry =
  | {
      readonly kind: "agent";
      readonly terminalId: TerminalId;
      readonly projectId: ProjectId;
      readonly parentTerminalId: TerminalId | null;
      readonly roleLabel: string | null;
      readonly groupLabel: string | null;
      readonly agent: AgentSummary;
    }
  | {
      readonly kind: "plain";
      readonly terminalId: TerminalId;
      readonly projectId: ProjectId;
      readonly parentTerminalId: TerminalId | null;
      readonly roleLabel: string | null;
      readonly groupLabel: string | null;
      readonly terminal: PlainTerminalSummary;
    };

export interface GroupEntry {
  readonly kind: "group";
  readonly groupKey: string;
  readonly projectId: ProjectId;
  readonly groupName: string;
}

type TeamRole =
  | { readonly kind: "liaison" }
  | { readonly kind: "dispatcher" }
  | { readonly kind: "side" }
  | { readonly kind: "lead"; readonly group: string }
  | { readonly kind: "member"; readonly group: string };

export type TreeEntry = TerminalEntry | GroupEntry;

function toPinOrderKey(
  pinnedAt: string | undefined,
  terminalId: TerminalId,
): PinOrderKey | null {
  if (pinnedAt === undefined) return null;
  const parsed = Date.parse(pinnedAt);
  return {
    pinnedAt,
    pinnedAtMs: Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed,
    terminalId,
  };
}

export function pinOrderKeyOfEntry(entry: TerminalEntry): PinOrderKey | null {
  return entry.kind === "agent"
    ? toPinOrderKey(entry.agent.pinnedAt, entry.terminalId)
    : toPinOrderKey(entry.terminal.pinnedAt, entry.terminalId);
}

function comparePinOrderKeys(a: PinOrderKey, b: PinOrderKey): number {
  if (a.pinnedAtMs !== b.pinnedAtMs) return a.pinnedAtMs < b.pinnedAtMs ? -1 : 1;
  if (a.pinnedAt !== b.pinnedAt) return a.pinnedAt < b.pinnedAt ? -1 : 1;
  return a.terminalId < b.terminalId ? -1 : a.terminalId > b.terminalId ? 1 : 0;
}

export function compareOptionalPinOrder(
  a: PinOrderKey | null,
  b: PinOrderKey | null,
): number {
  const aPinned = a !== null;
  const bPinned = b !== null;
  if (aPinned !== bPinned) return aPinned ? -1 : 1;
  if (a !== null && b !== null) return comparePinOrderKeys(a, b);
  return 0;
}

export function minPinOrderKey(
  a: PinOrderKey | null,
  b: PinOrderKey | null,
): PinOrderKey | null {
  if (a === null) return b;
  if (b === null) return a;
  return comparePinOrderKeys(a, b) <= 0 ? a : b;
}

export type UnhandledPriorityTier = 0 | 1 | 2 | 3;

export function agentUnhandledTier(status: AgentSummary["status"]): UnhandledPriorityTier {
  if (status === "waiting") return 0;
  if (status === "error") return 1;
  if (status === "new_reply") return 2;
  return 3;
}

export type AgentAttentionComparator = (a: AgentSummary, b: AgentSummary) => number;

export function compareTerminalEntries(
  a: TerminalEntry,
  b: TerminalEntry,
  compareAgents: AgentAttentionComparator = compareAgentSummaries,
): number {
  const pinDiff = compareOptionalPinOrder(pinOrderKeyOfEntry(a), pinOrderKeyOfEntry(b));
  if (pinDiff !== 0) return pinDiff;
  if (a.kind !== b.kind) return a.kind === "agent" ? -1 : 1;
  if (a.kind === "agent" && b.kind === "agent") return compareAgents(a.agent, b.agent);
  if (a.kind === "plain" && b.kind === "plain") {
    return comparePlainTerminalSummaries(a.terminal, b.terminal);
  }
  return 0;
}

function classifyTeamRole(
  roleLabel: string | null,
  groupLabel: string | null,
): TeamRole | null {
  const known = parseKnownTeamRole(roleLabel);
  if (known !== null) {
    if (known === "liaison" || known === "dispatcher") return { kind: known };
    const group = groupLabel !== null && groupLabel.trim().length > 0 ? groupLabel : null;
    if (group === null) return null;
    return known === "lead" ? { kind: "lead", group } : { kind: "member", group };
  }
  return isSideRole(roleLabel, groupLabel) ? { kind: "side" } : null;
}

function termNodeKey(terminalId: TerminalId): string {
  return `term:${terminalId}`;
}

function groupNodeKey(projectId: ProjectId, groupName: string): string {
  return `group:${projectId}\0${groupName}`;
}

function unwrapBaseParent(
  startParentId: TerminalId | null,
  rawParents: ReadonlyMap<TerminalId, TerminalId | null>,
  baseIds: ReadonlySet<TerminalId>,
): TerminalId | null {
  let current = startParentId;
  const visited = new Set<TerminalId>();
  while (current !== null && baseIds.has(current)) {
    if (visited.has(current)) return null;
    visited.add(current);
    current = rawParents.get(current) ?? null;
  }
  return current;
}

function collectTerminalEntry(
  entry: TerminalEntry,
  rawParents: Map<TerminalId, TerminalId | null>,
  baseIds: Set<TerminalId>,
  rawEntries: TerminalEntry[],
): void {
  if (rawParents.has(entry.terminalId)) return;
  rawParents.set(entry.terminalId, entry.parentTerminalId);
  if (entry.roleLabel === "base") baseIds.add(entry.terminalId);
  else rawEntries.push(entry);
}

export function collectNonBaseTerminals(
  projects: readonly ProjectGroup[],
): Map<TerminalId, TerminalEntry> {
  const rawParents = new Map<TerminalId, TerminalId | null>();
  const baseIds = new Set<TerminalId>();
  const rawEntries: TerminalEntry[] = [];

  for (const project of projects) {
    for (const agent of project.agents) {
      collectTerminalEntry(
        {
          kind: "agent", terminalId: agent.terminalId, projectId: agent.projectId,
          parentTerminalId: agent.parentTerminalId, roleLabel: agent.roleLabel,
          groupLabel: agent.groupLabel, agent,
        },
        rawParents, baseIds, rawEntries,
      );
    }
    for (const terminal of project.terminals ?? []) {
      collectTerminalEntry(
        {
          kind: "plain", terminalId: terminal.id, projectId: terminal.projectId,
          parentTerminalId: terminal.parentTerminalId, roleLabel: terminal.roleLabel,
          groupLabel: terminal.groupLabel, terminal,
        },
        rawParents, baseIds, rawEntries,
      );
    }
  }

  const itemsById = new Map<TerminalId, TerminalEntry>();
  for (const entry of rawEntries) {
    itemsById.set(entry.terminalId, {
      ...entry,
      parentTerminalId: unwrapBaseParent(entry.parentTerminalId, rawParents, baseIds),
    });
  }
  return itemsById;
}

interface ProjectAnchors {
  readonly primaryLiaisonKey: string | null;
  readonly primaryDispatcherKey: string | null;
  readonly primaryLeadByGroup: ReadonlyMap<string, string>;
  readonly groupNames: ReadonlySet<string>;
}

function addToBucket(
  buckets: Map<string, TerminalEntry[]>,
  key: string,
  entry: TerminalEntry,
): void {
  const list = buckets.get(key);
  if (list === undefined) buckets.set(key, [entry]);
  else list.push(entry);
}

function buildProjectAnchors(entries: readonly TerminalEntry[]): ProjectAnchors {
  const liaisons: TerminalEntry[] = [];
  const dispatchers: TerminalEntry[] = [];
  const leadsByGroup = new Map<string, TerminalEntry[]>();
  const groupNames = new Set<string>();

  for (const entry of entries) {
    const role = classifyTeamRole(entry.roleLabel, entry.groupLabel);
    if (role === null || role.kind === "side") continue;
    if (role.kind === "liaison") liaisons.push(entry);
    else if (role.kind === "dispatcher") dispatchers.push(entry);
    else {
      groupNames.add(role.group);
      if (role.kind === "lead") addToBucket(leadsByGroup, role.group, entry);
    }
  }

  liaisons.sort(compareTerminalEntries);
  dispatchers.sort(compareTerminalEntries);
  const primaryLeadByGroup = new Map<string, string>();
  for (const [groupName, leads] of leadsByGroup) {
    leads.sort(compareTerminalEntries);
    const first = leads[0];
    if (first !== undefined) primaryLeadByGroup.set(groupName, termNodeKey(first.terminalId));
  }

  return {
    primaryLiaisonKey: liaisons[0] !== undefined ? termNodeKey(liaisons[0].terminalId) : null,
    primaryDispatcherKey:
      dispatchers[0] !== undefined ? termNodeKey(dispatchers[0].terminalId) : null,
    primaryLeadByGroup,
    groupNames,
  };
}

function resolveTeamParentKey(
  entry: TerminalEntry,
  role: TeamRole,
  anchors: ProjectAnchors,
): string | null {
  switch (role.kind) {
    case "liaison":
      return null;
    case "dispatcher":
    case "side":
      return anchors.primaryLiaisonKey;
    case "lead":
      return groupNodeKey(entry.projectId, role.group);
    case "member":
      return (
        anchors.primaryLeadByGroup.get(role.group) ??
        groupNodeKey(entry.projectId, role.group)
      );
  }
}

function resolveNonTeamParentKey(
  entry: TerminalEntry,
  itemsById: ReadonlyMap<TerminalId, TerminalEntry>,
): string | null {
  const pid = entry.parentTerminalId;
  return pid !== null && pid !== entry.terminalId && itemsById.has(pid)
    ? termNodeKey(pid)
    : null;
}

export function buildTreeEntriesAndRawParents(
  itemsById: ReadonlyMap<TerminalId, TerminalEntry>,
): {
  readonly entriesByKey: ReadonlyMap<string, TreeEntry>;
  readonly parents: Map<string, string | null>;
} {
  const byProject = new Map<ProjectId, TerminalEntry[]>();
  for (const entry of itemsById.values()) addToBucket(byProject, entry.projectId, entry);

  const entriesByKey = new Map<string, TreeEntry>();
  const parents = new Map<string, string | null>();

  for (const [projectId, projectEntries] of byProject) {
    const anchors = buildProjectAnchors(projectEntries);
    const groupParent = anchors.primaryDispatcherKey ?? anchors.primaryLiaisonKey;

    for (const groupName of anchors.groupNames) {
      const key = groupNodeKey(projectId, groupName);
      entriesByKey.set(key, { kind: "group", groupKey: key, projectId, groupName });
      parents.set(key, groupParent);
    }
    for (const entry of projectEntries) {
      const key = termNodeKey(entry.terminalId);
      entriesByKey.set(key, entry);
      const role = classifyTeamRole(entry.roleLabel, entry.groupLabel);
      parents.set(
        key,
        role !== null
          ? resolveTeamParentKey(entry, role, anchors)
          : resolveNonTeamParentKey(entry, itemsById),
      );
    }
  }

  return { entriesByKey, parents };
}
