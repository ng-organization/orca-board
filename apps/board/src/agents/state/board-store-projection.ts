import {
  groupAndSortProjectItems,
  type AgentId,
  type AgentSummary,
  type AlertTriggeredEvent,
  type PlainTerminalSummary,
  type ProjectGroup,
  type ProjectId,
  type ProjectSummary,
  type PushDeliveryAlertEvent,
  type Segment5BoardEvent,
} from "@orca-board/contract";

import { DEFAULT_STALL_MINUTES } from "./activity-waiting.ts";

export interface PageAlertEntry {
  readonly id: string;
  readonly event: AlertTriggeredEvent;
}

export interface VapidRotationNotice {
  readonly rotationId: number;
  readonly vapidPublicKey: string;
}

export interface AlertEphemeralState {
  readonly pageAlerts: readonly PageAlertEntry[];
  readonly latestVapidRotation: VapidRotationNotice | null;
  readonly pushDeliveryAlerts: readonly PushDeliveryAlertEvent[];
}

export const EMPTY_BOARD_STORE_SNAPSHOT = {
  projects: [],
  hasSnapshot: false,
  lastAppliedDurableSeq: null,
  serverTimeOffsetMs: 0,
  connectionState: "idle" as const,
  disconnectedSinceMs: null,
  hostUnreachable: false,
  errorCode: null,
  errorDetail: null,
  totalAgentCount: 0,
  waitingAgentCount: 0,
  unhandledAgentCount: 0,
  totalTerminalCount: 0,
  questionsSyncTrigger: 0,
  pageAlerts: [],
  latestVapidRotation: null,
  pushDeliveryAlerts: [],
  stallMinutes: DEFAULT_STALL_MINUTES,
};

function extractProjectSummary(group: ProjectGroup): ProjectSummary {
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
  readonly unhandledAgentCount: number;
  readonly totalTerminalCount: number;
} {
  let waitingAgentCount = 0;
  let unhandledAgentCount = 0;
  for (const agent of agentsById.values()) {
    if (agent.status === "waiting") {
      waitingAgentCount += 1;
      unhandledAgentCount += 1;
    } else if (agent.status === "new_reply" || agent.status === "error") {
      unhandledAgentCount += 1;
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
    unhandledAgentCount,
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

const MAX_PAGE_ALERTS = 5;

export function applyAlertEphemeralEvent(
  state: AlertEphemeralState,
  event: Extract<
    Segment5BoardEvent,
    { readonly kind: "alert_triggered" | "vapid_rotated" | "push_delivery_alert" }
  >,
  serial: number,
): AlertEphemeralState {
  if (event.kind === "alert_triggered") {
    const nextEntry: PageAlertEntry = { id: `alert:${String(serial)}:${event.tag}`, event };
    const rest = state.pageAlerts.filter((entry) => entry.event.tag !== event.tag);
    return {
      ...state,
      pageAlerts: [nextEntry, ...rest].slice(0, MAX_PAGE_ALERTS),
    };
  }
  if (event.kind === "vapid_rotated") {
    return {
      ...state,
      latestVapidRotation: {
        rotationId: serial,
        vapidPublicKey: event.vapidPublicKey,
      },
    };
  }
  const otherDevices = state.pushDeliveryAlerts.filter(
    (entry) => entry.deviceId !== event.deviceId,
  );
  return {
    ...state,
    pushDeliveryAlerts: [...otherDevices, event],
  };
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

function pruneEmptyProjectFromMaps(
  projectsById: Map<ProjectId, ProjectSummary>,
  agentsById: ReadonlyMap<AgentId, AgentSummary>,
  terminalsById: ReadonlyMap<string, PlainTerminalSummary>,
  projectId: ProjectId,
): void {
  for (const agent of agentsById.values()) if (agent.projectId === projectId) return;
  for (const terminal of terminalsById.values()) if (terminal.projectId === projectId) return;
  projectsById.delete(projectId);
}

export function applyDurableBoardPayload(
  event: DurableBoardEvent,
  projectsById: Map<ProjectId, ProjectSummary>,
  agentsById: Map<AgentId, AgentSummary>,
  terminalsById: Map<string, PlainTerminalSummary>,
): void {
  switch (event.kind) {
    case "snapshot":
      projectsById.clear();
      agentsById.clear();
      terminalsById.clear();
      for (const group of event.projects) {
        projectsById.set(group.id, extractProjectSummary(group));
        for (const agent of group.agents) agentsById.set(agent.id, agent);
        for (const term of group.terminals ?? []) terminalsById.set(term.id, term);
      }
      return;
    case "agent_upserted": {
      const previous = agentsById.get(event.agent.id);
      projectsById.set(event.project.id, event.project);
      agentsById.set(event.agent.id, event.agent);
      if (previous !== undefined && previous.projectId !== event.project.id) {
        pruneEmptyProjectFromMaps(projectsById, agentsById, terminalsById, previous.projectId);
      }
      return;
    }
    case "agent_removed":
      agentsById.delete(event.agentId);
      pruneEmptyProjectFromMaps(projectsById, agentsById, terminalsById, event.projectId);
      return;
    case "terminal_upserted": {
      const previous = terminalsById.get(event.terminal.id);
      projectsById.set(event.project.id, event.project);
      terminalsById.set(event.terminal.id, event.terminal);
      if (previous !== undefined && previous.projectId !== event.project.id) {
        pruneEmptyProjectFromMaps(projectsById, agentsById, terminalsById, previous.projectId);
      }
      return;
    }
    case "terminal_removed":
      terminalsById.delete(event.terminalId);
      pruneEmptyProjectFromMaps(projectsById, agentsById, terminalsById, event.projectId);
      return;
  }
}
