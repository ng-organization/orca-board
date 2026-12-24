import {
  isProjectCompatibleWithMachine,
  type AgentAnomaly,
  type AgentId,
  type AgentSummary,
  type AgentWaitingOn,
  type ProjectGroup,
  type ProjectSummary,
  type RemoteProjectAliasTarget,
  type RemoteRepoProjectId,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { rememberTitleRound } from "./agent-activity-text.ts";
import {
  decorateAgentsWithActivityAndAnomaly,
  type ActiveMergeTaskSummary,
  type BoardActivityTracker,
  type WorkGroupBoardContext,
} from "./board-activity-state.ts";
import type { BoardStallJudgements, StallRound } from "./board-stall-judgement.ts";
import {
  loadActiveCrashEntries,
  type PublishedEntry,
} from "./board-machine-registry.ts";
import { ProjectLineageTracker } from "./board-project-grouping.ts";
import { buildRestoredProject } from "./board-reconciler.ts";
import type { BoardEventBus } from "./event-bus.ts";
import {
  buildDecoratedOwnerProjects,
  type PlainTerminalRegistry,
} from "./plain-terminal-registry.ts";
import { extractAgentActivity } from "./status-calculator.ts";

export function restoreBoardLineageAndCrashes(
  store: StoragePort,
  nowIso: string,
  remoteProjectAliases: ReadonlyMap<RemoteRepoProjectId, RemoteProjectAliasTarget>,
  localMachineLabel: string,
): {
  readonly projectsById: Map<string, ProjectSummary>;
  readonly publishedByAgentId: Map<AgentId, PublishedEntry>;
  readonly lineage: ProjectLineageTracker;
  readonly preRestartAgentIds: Set<AgentId>;
} {
  const projectsById = new Map<string, ProjectSummary>();
  const publishedByAgentId = new Map<AgentId, PublishedEntry>();
  const lineage = new ProjectLineageTracker(remoteProjectAliases);
  const preRestartAgentIds = new Set<AgentId>();
  for (const rec of store.listAgentRecords()) {
    preRestartAgentIds.add(rec.agentId);
    const project = buildRestoredProject(rec, remoteProjectAliases);
    if (project !== null && isProjectCompatibleWithMachine(project.id, rec.machineCode)) {
      lineage.rememberProject(project);
    }
  }
  for (const restored of loadActiveCrashEntries(store, nowIso, remoteProjectAliases, localMachineLabel)) {
    projectsById.set(restored.entry.project.id, restored.entry.project);
    publishedByAgentId.set(restored.agentId, restored.entry);
    lineage.set(
      restored.entry.summary.terminalId,
      restored.entry.project,
      restored.entry.summary.parentTerminalId,
      null,
      null,
      false,
    );
  }
  return { projectsById, publishedByAgentId, lineage, preRestartAgentIds };
}

export interface BoardActivityEventState {
  readonly now: () => Date;
  readonly eventBus: BoardEventBus;
  readonly publishedByAgentId: ReadonlyMap<AgentId, PublishedEntry>;
  readonly activitiesByAgentId: ReadonlyMap<AgentId, string | null>;
  readonly conversationSeqByAgentId: ReadonlyMap<AgentId, number>;
  readonly addressByAgentId: ReadonlyMap<AgentId, string>;
  readonly terminalsByAddress: ReadonlyMap<string, HerdrTerminal>;
  readonly activityTracker: BoardActivityTracker;
  readonly stallJudgements: BoardStallJudgements;
  activeMergeTasks: readonly ActiveMergeTaskSummary[];
  workGroupContext: WorkGroupBoardContext;
}

interface AgentLiveSnapshotEntry {
  readonly activity: string | null;
  readonly lastActivityAt: string | undefined;
  readonly waitingOn: AgentWaitingOn | null;
  readonly anomaly: AgentAnomaly | null;
}

function buildBaseSummaries(
  state: BoardActivityEventState,
  override?: { readonly summary: AgentSummary; readonly activity: string | null },
): AgentSummary[] {
  const out: AgentSummary[] = [];
  let replaced = false;
  for (const entry of state.publishedByAgentId.values()) {
    const convSeq = state.conversationSeqByAgentId.get(entry.summary.id);
    if (override !== undefined && entry.summary.id === override.summary.id) {
      replaced = true;
      out.push({
        ...override.summary,
        activity: override.activity,
        ...(convSeq !== undefined ? { conversationSeq: convSeq } : {}),
      });
    } else {
      out.push({
        ...entry.summary,
        activity: state.activitiesByAgentId.get(entry.summary.id) ?? null,
        ...(convSeq !== undefined ? { conversationSeq: convSeq } : {}),
      });
    }
  }
  if (override !== undefined && !replaced) {
    const convSeq = state.conversationSeqByAgentId.get(override.summary.id);
    out.push({
      ...override.summary,
      activity: override.activity,
      ...(convSeq !== undefined ? { conversationSeq: convSeq } : {}),
    });
  }
  return out;
}

function buildActivityDecorateOptions(state: BoardActivityEventState) {
  return {
    activityTracker: state.activityTracker,
    addressByAgentId: state.addressByAgentId,
    terminalsByAddress: state.terminalsByAddress,
    activeMergeTasks: state.activeMergeTasks,
    workGroupContext: state.workGroupContext,
    stallJudgements: state.stallJudgements,
    nowMs: state.now().getTime(),
  };
}

function decorateBoardAgents(
  state: BoardActivityEventState,
  override?: { readonly summary: AgentSummary; readonly activity: string | null },
): AgentSummary[] {
  return decorateAgentsWithActivityAndAnomaly({
    agents: buildBaseSummaries(state, override),
    ...buildActivityDecorateOptions(state),
  });
}

export function decorateAgentForPublish(
  state: BoardActivityEventState,
  summary: AgentSummary,
  activity: string | null,
  convSeq: number | undefined,
  conversationActivityAt?: string | null,
): AgentSummary {
  const addr = state.addressByAgentId.get(summary.id);
  const terminal = addr !== undefined ? state.terminalsByAddress.get(addr) : undefined;
  state.activityTracker.recordSummary(
    summary,
    // The program's own words, not the line shown: a hidden "1 shell" turning into "2 shells" is activity.
    terminal !== undefined ? extractAgentActivity(terminal) : activity,
    convSeq,
    terminal,
    state.now().toISOString(),
    conversationActivityAt,
  );
  const matched = decorateBoardAgents(state, { summary, activity }).find(
    (item) => item.id === summary.id,
  );
  if (matched === undefined) return summary;
  const decorated: AgentSummary = {
    ...summary,
    ...(matched.lastActivityAt !== undefined
      ? { lastActivityAt: matched.lastActivityAt }
      : {}),
    waitingOn: matched.waitingOn ?? null,
    anomaly: matched.anomaly ?? null,
  };
  if (terminal !== undefined) {
    rememberTitleRound(state.publishedByAgentId.get(summary.id)?.summary, decorated, terminal);
  }
  return decorated;
}

function snapshotBoardLiveFields(
  state: BoardActivityEventState,
): Map<AgentId, AgentLiveSnapshotEntry> {
  const out = new Map<AgentId, AgentLiveSnapshotEntry>();
  for (const agent of decorateBoardAgents(state)) {
    out.set(agent.id, {
      activity: agent.activity,
      lastActivityAt: agent.lastActivityAt,
      waitingOn: agent.waitingOn ?? null,
      anomaly: agent.anomaly ?? null,
    });
  }
  return out;
}

function waitingOrAnomalyChanged(
  prev: AgentLiveSnapshotEntry | undefined,
  next: AgentLiveSnapshotEntry,
  includeLastActivity = false,
): boolean {
  if (prev === undefined) {
    return next.waitingOn !== null || next.anomaly !== null;
  }
  return (
    (includeLastActivity && prev.lastActivityAt !== next.lastActivityAt) ||
    JSON.stringify(prev.waitingOn) !== JSON.stringify(next.waitingOn) ||
    JSON.stringify(prev.anomaly) !== JSON.stringify(next.anomaly)
  );
}

export function emitLiveDiff(
  state: BoardActivityEventState,
  prev: ReadonlyMap<AgentId, AgentLiveSnapshotEntry>,
  includeLastActivity = false,
): void {
  const next = snapshotBoardLiveFields(state);
  for (const [agentId, entry] of next.entries()) {
    if (!waitingOrAnomalyChanged(prev.get(agentId), entry, includeLastActivity)) continue;
    state.eventBus.publishActivity(agentId, entry.activity, {
      lastActivityAt: entry.lastActivityAt,
      waitingOn: entry.waitingOn,
      anomaly: entry.anomaly,
    });
  }
}

export { snapshotBoardLiveFields };

export function applyActiveMergeTasksOnBoard(
  state: BoardActivityEventState,
  tasks: readonly ActiveMergeTaskSummary[],
): void {
  const prev = snapshotBoardLiveFields(state);
  state.activeMergeTasks = [...tasks];
  emitLiveDiff(state, prev);
}

export function applyWorkGroupContextOnBoard(
  state: BoardActivityEventState,
  context: WorkGroupBoardContext,
): void {
  const prev = snapshotBoardLiveFields(state);
  state.workGroupContext = context;
  emitLiveDiff(state, prev);
}

export function applyStallRoundOnBoard(state: BoardActivityEventState, round: StallRound): void {
  const prev = snapshotBoardLiveFields(state);
  state.stallJudgements.apply(round);
  emitLiveDiff(state, prev);
}

export function buildOwnerProjectGroupsOnBoard(
  state: BoardActivityEventState & {
    readonly projectsById: ReadonlyMap<string, ProjectSummary>;
    readonly plainTerminals: PlainTerminalRegistry;
  },
): ProjectGroup[] {
  return buildDecoratedOwnerProjects({
    projectsById: state.projectsById,
    publishedByAgentId: state.publishedByAgentId,
    activitiesByAgentId: state.activitiesByAgentId,
    conversationSeqByAgentId: state.conversationSeqByAgentId,
    plainTerminals: state.plainTerminals,
    ...buildActivityDecorateOptions(state),
  });
}

export function applyConversationUpdatedOnBoard(
  state: BoardActivityEventState & {
    readonly conversationSeqByAgentId: Map<AgentId, number>;
  },
  agentId: AgentId,
  conversationSeq: number,
): void {
  const existingSeq = state.conversationSeqByAgentId.get(agentId) ?? 0;
  if (!state.publishedByAgentId.has(agentId) || conversationSeq <= existingSeq) return;
  state.conversationSeqByAgentId.set(agentId, conversationSeq);
  state.activityTracker.advanceConversation(agentId, conversationSeq, state.now().toISOString());
  state.eventBus.publishConversationUpdated(agentId, conversationSeq);
}

export function publishLiveActivityOnBoard(
  state: BoardActivityEventState,
  agentId: AgentId,
  activity: string | null,
): void {
  const matched = decorateBoardAgents(state).find((item) => item.id === agentId);
  state.eventBus.publishActivity(
    agentId,
    activity,
    matched === undefined
      ? undefined
      : {
          ...(matched.lastActivityAt !== undefined
            ? { lastActivityAt: matched.lastActivityAt }
            : {}),
          waitingOn: matched.waitingOn ?? null,
          anomaly: matched.anomaly ?? null,
        },
  );
}
