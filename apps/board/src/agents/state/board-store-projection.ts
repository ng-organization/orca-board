import {
  groupAndSortProjectItems,
  type AgentId,
  type AgentSummary,
  type PlainTerminalSummary,
  type ProjectGroup,
  type ProjectId,
  type ProjectSummary,
  type Segment5BoardEvent,
} from "@orca-board/contract";

export function extractProjectSummary(group: ProjectGroup): ProjectSummary {
  if (group.kind === "remote_repo") {
    return {
      kind: "remote_repo",
      id: group.id,
      machineCode: null,
      name: group.name,
    };
  }
  if (group.kind === "other") {
    return {
      kind: "other",
      id: group.id,
      machineCode: null,
      name: group.name,
    };
  }
  if (group.kind === "resolving") {
    return {
      kind: "resolving",
      id: group.id,
      machineCode: null,
      name: group.name,
    };
  }
  return {
    kind: "local",
    id: group.id,
    machineCode: group.machineCode,
    name: group.name,
  };
}

export function summarizeProjectGroups(
  projectsById: ReadonlyMap<ProjectId, ProjectSummary>,
  agentsById: ReadonlyMap<AgentId, AgentSummary>,
  terminalsById: ReadonlyMap<string, PlainTerminalSummary>,
): {
  readonly projects: readonly ProjectGroup[];
  readonly totalAgentCount: number;
  readonly waitingAgentCount: number;
  readonly totalTerminalCount: number;
} {
  let waitingAgentCount = 0;
  for (const agent of agentsById.values()) {
    if (agent.status === "waiting") {
      waitingAgentCount += 1;
    }
  }
  return {
    projects: groupAndSortProjectItems(
      projectsById,
      agentsById.values(),
      terminalsById.values(),
    ),
    totalAgentCount: agentsById.size,
    waitingAgentCount,
    totalTerminalCount: terminalsById.size,
  };
}

export function patchGroupAgent(
  groups: readonly ProjectGroup[],
  projectId: ProjectId,
  agentId: AgentId,
  updater: (agent: AgentSummary) => AgentSummary,
): readonly ProjectGroup[] {
  const groupIdx = groups.findIndex((g) => g.id === projectId);
  if (groupIdx === -1) return groups;
  const targetGroup = groups[groupIdx];
  if (targetGroup === undefined) return groups;
  const agentIdx = targetGroup.agents.findIndex((a) => a.id === agentId);
  if (agentIdx === -1) return groups;
  const targetAgent = targetGroup.agents[agentIdx];
  if (targetAgent === undefined) return groups;
  const nextAgent = updater(targetAgent);
  if (nextAgent === targetAgent) return groups;
  const nextAgents = [...targetGroup.agents];
  nextAgents[agentIdx] = nextAgent;
  const nextGroups = [...groups];
  nextGroups[groupIdx] = { ...targetGroup, agents: nextAgents };
  return nextGroups;
}

export function computeServerOffset(
  serverTimeIso: string,
  localNowMs: number,
  fallbackOffsetMs: number,
): number {
  const serverMs = Date.parse(serverTimeIso);
  return Number.isFinite(serverMs) ? serverMs - localNowMs : fallbackOffsetMs;
}

type EphemeralBoardEventKind =
  | "agent_activity"
  | "conversation_updated"
  | "questions_changed"
  | "alert_triggered"
  | "vapid_rotated"
  | "push_delivery_alert";

export type DurableBoardEvent = Exclude<
  Segment5BoardEvent,
  { readonly kind: EphemeralBoardEventKind }
>;

export function isAlertEphemeralEvent(
  event: Segment5BoardEvent,
): event is Extract<
  Segment5BoardEvent,
  { readonly kind: "alert_triggered" | "vapid_rotated" | "push_delivery_alert" }
> {
  return (
    event.kind === "alert_triggered" ||
    event.kind === "vapid_rotated" ||
    event.kind === "push_delivery_alert"
  );
}

export function durableEventAffectsQuestions(
  event: DurableBoardEvent,
  previousAgent: AgentSummary | undefined,
): boolean {
  if (event.kind === "snapshot") return true;
  if (event.kind === "agent_upserted") {
    return (
      event.agent.status === "waiting" ||
      previousAgent?.status === "waiting" ||
      event.agent.machineReachable !== previousAgent?.machineReachable
    );
  }
  if (event.kind === "agent_removed") {
    return previousAgent?.status === "waiting";
  }
  return false;
}
