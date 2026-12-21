import type {
  AgentId,
  AgentSummary,
  AlertSeverity,
  AlertTriggeredItem,
  ProjectGroup,
  ProjectSummary,
} from "@orca-board/contract";
import {
  SEVERITY_RANK,
  createAlertMergeBuffer,
  toAlertSeverity,
  type MergeBuffer,
} from "./alert-merge-buffer.ts";
import type { AlertTriggeredDraft } from "./alert-payload-builder.ts";
import type { AlertSuppressionState } from "./alert-presence-tracker.ts";

export const DEFAULT_ALERT_HOLD_MS: Readonly<Record<AlertSeverity, number>> = {
  waiting: 3_000,
  error: 1_500,
  new_reply: 1_500,
};

export const DEFAULT_ALERT_MERGE_WINDOW_MS = 3_000;
export const DEFAULT_ALERT_WORKING_RESET_MS = 5_000;

export interface AlertPresenceReader {
  getSuppressionState(nowMs: number): AlertSuppressionState;
}

export interface AlertRuleEngineOptions {
  readonly presenceTracker: AlertPresenceReader;
  readonly emitSseAlert: (event: AlertTriggeredDraft) => void;
  readonly sendWebPush: (event: AlertTriggeredDraft) => void;
  readonly holdMs?: Partial<Readonly<Record<AlertSeverity, number>>>;
  readonly mergeWindowMs?: number;
  readonly workingResetMs?: number;
}

export interface AlertRuleEngine {
  onSnapshot(projects: readonly ProjectGroup[]): void;
  onAgentUpserted(input: {
    readonly project: ProjectSummary;
    readonly agent: AgentSummary;
  }): void;
  onAgentRemoved(agentId: AgentId): void;
  onAgentMarkedRead(agentId: AgentId): void;
  close(): void;
}

interface TrackedAgent {
  agent: AgentSummary;
  project: ProjectSummary;
  holdTimer: ReturnType<typeof setTimeout> | null;
  pushedSeverity: AlertSeverity | null;
  workingResetTimer: ReturnType<typeof setTimeout> | null;
}

function clearTimer(timer: ReturnType<typeof setTimeout> | null): null {
  if (timer !== null) clearTimeout(timer);
  return null;
}

function clearTrackedTimers(entry: TrackedAgent): void {
  entry.holdTimer = clearTimer(entry.holdTimer);
  entry.workingResetTimer = clearTimer(entry.workingResetTimer);
}

function isSuppressedByLock(
  pushed: AlertSeverity | null,
  next: AlertSeverity,
): boolean {
  return pushed !== null && SEVERITY_RANK[next] <= SEVERITY_RANK[pushed];
}

function isNewAlertEntry(
  prev: AgentSummary | undefined,
  next: AgentSummary,
  severity: AlertSeverity,
): boolean {
  if (prev === undefined || prev.machineReachable === false) return true;
  if (prev.status !== next.status) return true;
  return severity === "new_reply" && next.turnSeq > prev.turnSeq;
}

function toProjectSummary(group: ProjectGroup): ProjectSummary {
  if (group.kind === "remote_repo") {
    return { kind: "remote_repo", id: group.id, machineCode: null, name: group.name };
  }
  if (group.kind === "local") {
    return {
      kind: "local",
      id: group.id,
      machineCode: group.machineCode,
      name: group.name,
    };
  }
  return { kind: "other", id: group.id, machineCode: null, name: group.name };
}

function buildTriggeredItem(entry: TrackedAgent): AlertTriggeredItem {
  return {
    agentId: entry.agent.id,
    agentName: entry.agent.name,
    provider: entry.agent.provider,
    projectId: entry.project.id,
    projectName: entry.project.name,
    status: entry.agent.status,
    waitingKind: entry.agent.waitingKind,
    questionId: null,
  };
}

function markItemsPushed(
  tracked: ReadonlyMap<AgentId, TrackedAgent>,
  items: readonly AlertTriggeredItem[],
): void {
  for (const item of items) {
    const entry = tracked.get(item.agentId);
    const sev = toAlertSeverity(item.status);
    if (entry === undefined || sev === null) continue;
    if (
      entry.pushedSeverity === null ||
      SEVERITY_RANK[sev] > SEVERITY_RANK[entry.pushedSeverity]
    ) {
      entry.pushedSeverity = sev;
    }
  }
}

function upsertTracked(
  tracked: Map<AgentId, TrackedAgent>,
  project: ProjectSummary,
  agent: AgentSummary,
): { readonly entry: TrackedAgent; readonly prevAgent: AgentSummary | undefined } {
  const existing = tracked.get(agent.id);
  const prevAgent = existing?.agent;
  const entry: TrackedAgent = existing ?? {
    agent,
    project,
    holdTimer: null,
    pushedSeverity: null,
    workingResetTimer: null,
  };
  entry.agent = agent;
  entry.project = project;
  tracked.set(agent.id, entry);
  return { entry, prevAgent };
}

function resetSnapshot(
  tracked: Map<AgentId, TrackedAgent>,
  mergeBuffer: MergeBuffer,
  projects: readonly ProjectGroup[],
): void {
  for (const entry of tracked.values()) clearTrackedTimers(entry);
  mergeBuffer.clear();
  tracked.clear();
  for (const group of projects) {
    const project = toProjectSummary(group);
    for (const agent of group.agents) {
      tracked.set(agent.id, {
        agent,
        project,
        holdTimer: null,
        pushedSeverity: null,
        workingResetTimer: null,
      });
    }
  }
}

function scheduleHoldTimer(
  tracked: ReadonlyMap<AgentId, TrackedAgent>,
  mergeBuffer: MergeBuffer,
  entry: TrackedAgent,
  severity: AlertSeverity,
  delayMs: number,
): void {
  entry.holdTimer = clearTimer(entry.holdTimer);
  const agentId = entry.agent.id;
  entry.holdTimer = setTimeout(() => {
    entry.holdTimer = null;
    const current = tracked.get(agentId);
    if (current === undefined || current.agent.machineReachable === false) return;
    if (current.agent.status !== severity) return;
    if (isSuppressedByLock(current.pushedSeverity, severity)) return;
    mergeBuffer.enqueue(buildTriggeredItem(current), severity);
  }, delayMs);
}

function scheduleWorkingResetTimer(
  tracked: ReadonlyMap<AgentId, TrackedAgent>,
  entry: TrackedAgent,
  delayMs: number,
): void {
  if (entry.workingResetTimer !== null || entry.pushedSeverity === null) return;
  const agentId = entry.agent.id;
  entry.workingResetTimer = setTimeout(() => {
    const current = tracked.get(agentId);
    if (current === undefined) return;
    current.workingResetTimer = null;
    current.pushedSeverity = null;
  }, delayMs);
}

interface UpsertContext {
  readonly tracked: Map<AgentId, TrackedAgent>;
  readonly mergeBuffer: MergeBuffer;
  readonly holdMs: Readonly<Record<AlertSeverity, number>>;
  readonly workingResetMs: number;
}

function handleAgentUpserted(
  ctx: UpsertContext,
  input: { readonly project: ProjectSummary; readonly agent: AgentSummary },
): void {
  const { entry, prevAgent } = upsertTracked(ctx.tracked, input.project, input.agent);
  if (input.agent.machineReachable === false) {
    clearTrackedTimers(entry);
    return;
  }
  if (input.agent.status === "working") {
    entry.holdTimer = clearTimer(entry.holdTimer);
    scheduleWorkingResetTimer(ctx.tracked, entry, ctx.workingResetMs);
    return;
  }
  entry.workingResetTimer = clearTimer(entry.workingResetTimer);
  const severity = toAlertSeverity(input.agent.status);
  if (severity === null) {
    entry.holdTimer = clearTimer(entry.holdTimer);
    return;
  }
  if (!isNewAlertEntry(prevAgent, input.agent, severity)) return;
  entry.holdTimer = clearTimer(entry.holdTimer);
  if (!isSuppressedByLock(entry.pushedSeverity, severity)) {
    scheduleHoldTimer(ctx.tracked, ctx.mergeBuffer, entry, severity, ctx.holdMs[severity]);
  }
}

/**
 * Pure alert rule state machine implementing hold windows (#83), deduplication
 * locks with 5s continuous working / mark-read reset, priority escalation,
 * 3s cross-AI merging, and board-presence Web Push suppression (ADR 0016).
 */
export function createAlertRuleEngine(
  options: AlertRuleEngineOptions,
): AlertRuleEngine {
  const holdMs: Readonly<Record<AlertSeverity, number>> = {
    waiting: options.holdMs?.waiting ?? DEFAULT_ALERT_HOLD_MS.waiting,
    error: options.holdMs?.error ?? DEFAULT_ALERT_HOLD_MS.error,
    new_reply: options.holdMs?.new_reply ?? DEFAULT_ALERT_HOLD_MS.new_reply,
  };
  const workingResetMs = options.workingResetMs ?? DEFAULT_ALERT_WORKING_RESET_MS;
  const tracked = new Map<AgentId, TrackedAgent>();
  const mergeBuffer = createAlertMergeBuffer(
    options.mergeWindowMs ?? DEFAULT_ALERT_MERGE_WINDOW_MS,
    {
      listAgents: () => [...tracked.values()].map((entry) => entry.agent),
      onItemsFlushed: (items) => {
        markItemsPushed(tracked, items);
      },
      isPushSuppressed: (nowMs) =>
        options.presenceTracker.getSuppressionState(nowMs).pushSuppressed,
      emitSseAlert: options.emitSseAlert,
      sendWebPush: options.sendWebPush,
    },
  );
  const upsertCtx: UpsertContext = { tracked, mergeBuffer, holdMs, workingResetMs };

  function resetAgent(agentId: AgentId, remove: boolean): void {
    const entry = tracked.get(agentId);
    if (entry !== undefined) {
      clearTrackedTimers(entry);
      if (remove) tracked.delete(agentId);
      else entry.pushedSeverity = null;
    }
    mergeBuffer.remove(agentId);
  }

  return {
    onSnapshot(projects): void {
      resetSnapshot(tracked, mergeBuffer, projects);
    },
    onAgentUpserted(input): void {
      handleAgentUpserted(upsertCtx, input);
    },
    onAgentRemoved(agentId): void {
      resetAgent(agentId, true);
    },
    onAgentMarkedRead(agentId): void {
      resetAgent(agentId, false);
    },
    close(): void {
      for (const entry of tracked.values()) clearTrackedTimers(entry);
      mergeBuffer.clear();
    },
  };
}
