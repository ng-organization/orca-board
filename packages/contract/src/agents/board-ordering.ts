import type { AgentSummary, ProjectGroup, ProjectSummary } from "./schemas.ts";
import {
  comparePlainTerminalSummaries,
  type PlainTerminalSummary,
} from "../terminals/terminals.ts";

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareAgentSummaries(
  a: AgentSummary,
  b: AgentSummary,
): number {
  const aWaiting = a.status === "waiting";
  const bWaiting = b.status === "waiting";
  if (aWaiting !== bWaiting) {
    return aWaiting ? -1 : 1;
  }
  if (aWaiting && bWaiting && a.statusSince !== b.statusSince) {
    return compareText(a.statusSince, b.statusSince);
  }
  const nameDiff = compareText(a.name, b.name);
  if (nameDiff !== 0) {
    return nameDiff;
  }
  return compareText(a.id, b.id);
}

export function compareProjectGroups(a: ProjectGroup, b: ProjectGroup): number {
  const topA = a.agents[0];
  const topB = b.agents[0];
  const aWaiting = topA?.status === "waiting";
  const bWaiting = topB?.status === "waiting";
  if (aWaiting !== bWaiting) {
    return aWaiting ? -1 : 1;
  }
  if (
    topA?.status === "waiting" &&
    topB?.status === "waiting" &&
    topA.statusSince !== topB.statusSince
  ) {
    return compareText(topA.statusSince, topB.statusSince);
  }
  const nameDiff = compareText(a.name, b.name);
  if (nameDiff !== 0) {
    return nameDiff;
  }
  return compareText(a.id, b.id);
}

function buildProjectGroup(
  project: ProjectSummary,
  sortedAgents: AgentSummary[],
  sortedTerminals?: PlainTerminalSummary[],
): ProjectGroup {
  const terminalsField =
    sortedTerminals !== undefined && sortedTerminals.length > 0
      ? { terminals: sortedTerminals }
      : {};
  if (project.kind === "remote_repo") {
    return {
      kind: "remote_repo",
      id: project.id,
      machineCode: null,
      name: project.name,
      agents: sortedAgents,
      ...terminalsField,
    };
  }
  if (project.kind === "other") {
    return {
      kind: "other",
      id: project.id,
      machineCode: null,
      name: project.name,
      agents: sortedAgents,
      ...terminalsField,
    };
  }
  if (project.kind === "resolving") {
    return {
      kind: "resolving",
      id: project.id,
      machineCode: null,
      name: project.name,
      agents: sortedAgents,
      ...terminalsField,
    };
  }
  return {
    kind: "local",
    id: project.id,
    machineCode: project.machineCode,
    name: project.name,
    agents: sortedAgents,
    ...terminalsField,
  };
}

/**
 * Shared display ordering for backend snapshots and board realtime updates:
 * waiting agents come first (oldest waiting first) and projects with waiting
 * agents sort ahead of others; non-waiting projects and rows keep stable
 * name/id order so frequent working/new_reply/idle transitions never cause
 * cards or rows to jump around.
 */
export function groupAndSortProjectAgents(
  projectsById: ReadonlyMap<string, ProjectSummary>,
  agents: Iterable<AgentSummary>,
): ProjectGroup[] {
  const buckets = new Map<string, AgentSummary[]>();
  for (const agent of agents) {
    const list = buckets.get(agent.projectId);
    if (list === undefined) {
      buckets.set(agent.projectId, [agent]);
    } else {
      list.push(agent);
    }
  }

  const groups: ProjectGroup[] = [];
  for (const [projectId, projectAgents] of buckets.entries()) {
    const project = projectsById.get(projectId);
    if (project === undefined || projectAgents.length === 0) {
      continue;
    }
    groups.push(
      buildProjectGroup(project, [...projectAgents].sort(compareAgentSummaries)),
    );
  }
  groups.sort(compareProjectGroups);
  return groups;
}

/**
 * Segment 3 display ordering supporting projects with agents, plain terminals,
 * or both (ADR 0015). Projects with waiting agents sort first; non-waiting
 * projects and plain terminals keep stable name/id order.
 */
export function groupAndSortProjectItems(
  projectsById: ReadonlyMap<string, ProjectSummary>,
  agents: Iterable<AgentSummary>,
  terminals: Iterable<PlainTerminalSummary>,
): ProjectGroup[] {
  const agentBuckets = new Map<string, AgentSummary[]>();
  const terminalBuckets = new Map<string, PlainTerminalSummary[]>();
  const projectIds = new Set<string>();
  for (const agent of agents) {
    projectIds.add(agent.projectId);
    const list = agentBuckets.get(agent.projectId);
    if (list === undefined) agentBuckets.set(agent.projectId, [agent]);
    else list.push(agent);
  }
  for (const terminal of terminals) {
    projectIds.add(terminal.projectId);
    const list = terminalBuckets.get(terminal.projectId);
    if (list === undefined) terminalBuckets.set(terminal.projectId, [terminal]);
    else list.push(terminal);
  }

  const groups: ProjectGroup[] = [];
  for (const projectId of projectIds) {
    const project = projectsById.get(projectId);
    if (project === undefined) continue;
    const sortedAgents = [...(agentBuckets.get(projectId) ?? [])].sort(
      compareAgentSummaries,
    );
    const sortedTerminals = [...(terminalBuckets.get(projectId) ?? [])].sort(
      comparePlainTerminalSummaries,
    );
    if (sortedAgents.length === 0 && sortedTerminals.length === 0) continue;
    groups.push(buildProjectGroup(project, sortedAgents, sortedTerminals));
  }
  groups.sort(compareProjectGroups);
  return groups;
}
