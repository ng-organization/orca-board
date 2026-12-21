import {
  shouldApplySegment5BoardEvent,
  type AgentId,
  type AgentSummary,
  type DeviceId,
  type PlainTerminalSummary,
  type ProjectGroup,
  type ProjectId,
  type ProjectSummary,
  type PushDeliveryAlertEvent,
  type Segment5BoardEvent,
  type SnapshotEvent,
  type TerminalId,
} from "@orca-board/contract";
import type { BoardApiErrorCode, InternalErrorDetail } from "../../shared/api/api-client.ts";
import { MS_PER_MINUTE } from "../../shared/store/duration.ts";
import {
  EMPTY_BOARD_STORE_SNAPSHOT,
  applyAlertEphemeralEvent,
  computeServerOffset,
  durableEventAffectsQuestions,
  extractProjectSummary,
  isAlertEphemeralEvent,
  patchGroupAgent,
  summarizeProjectGroups,
  type DurableBoardEvent,
  type PageAlertEntry,
  type VapidRotationNotice,
} from "./board-store-projection.ts";
import { ObservableState } from "../../shared/store/observable-store.ts";

export type BoardConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "offline";

export const OFFLINE_STATE_THRESHOLD_MS = MS_PER_MINUTE;

export function resolveDisconnectedState(
  disconnectedSinceMs: number | null,
  localNowMs: number,
  browserOnline: boolean = typeof navigator === "undefined" || navigator.onLine,
): "reconnecting" | "offline" {
  if (!browserOnline) return "offline";
  if (
    disconnectedSinceMs !== null &&
    localNowMs - disconnectedSinceMs >= OFFLINE_STATE_THRESHOLD_MS
  ) {
    return "offline";
  }
  return "reconnecting";
}

export type BoardEventApplyStatus = "applied" | "ignored" | "resync_required";

export interface BoardStoreSnapshot {
  readonly projects: readonly ProjectGroup[];
  readonly hasSnapshot: boolean;
  readonly lastAppliedDurableSeq: number | null;
  readonly serverTimeOffsetMs: number;
  readonly connectionState: BoardConnectionState;
  readonly disconnectedSinceMs: number | null;
  readonly hostUnreachable: boolean;
  readonly errorCode: BoardApiErrorCode | null;
  readonly errorDetail: InternalErrorDetail | null;
  readonly totalAgentCount: number;
  readonly waitingAgentCount: number;
  readonly unhandledAgentCount: number;
  readonly totalTerminalCount: number;
  readonly questionsSyncTrigger: number;
  readonly pageAlerts: readonly PageAlertEntry[];
  readonly latestVapidRotation: VapidRotationNotice | null;
  readonly pushDeliveryAlerts: readonly PushDeliveryAlertEvent[];
}

export interface BoardStore {
  getSnapshot(): BoardStoreSnapshot;
  subscribe(listener: () => void): () => void;
  applyEvent(event: Segment5BoardEvent, localNowMs?: number): BoardEventApplyStatus;
  resetCursorForResync(): void;
  setConnectionState(state: BoardConnectionState, localNowMs?: number): void;
  setHostUnreachable(unreachable: boolean): void;
  syncVisibility(isHidden: boolean, localNowMs?: number): void;
  setError(code: BoardApiErrorCode | null, detail?: InternalErrorDetail | null): void;
  dismissPageAlert(alertId: string): void;
  dismissPushDeliveryAlert(deviceId: DeviceId): void;
  clearAll(): void;
}

const EMPTY_SNAPSHOT: BoardStoreSnapshot = EMPTY_BOARD_STORE_SNAPSHOT;

class BoardStoreImpl extends ObservableState<BoardStoreSnapshot> implements BoardStore {
  private readonly projectsById = new Map<ProjectId, ProjectSummary>();
  private readonly agentsById = new Map<AgentId, AgentSummary>();
  private readonly terminalsById = new Map<TerminalId, PlainTerminalSummary>();
  private hiddenAtMs: number | null = null;
  private alertSerial = 0;

  constructor() {
    super(EMPTY_SNAPSHOT);
  }

  private replaceFromSnapshot(event: SnapshotEvent): void {
    this.projectsById.clear();
    this.agentsById.clear();
    this.terminalsById.clear();
    for (const group of event.projects) {
      this.projectsById.set(group.id, extractProjectSummary(group));
      for (const agent of group.agents) this.agentsById.set(agent.id, agent);
      for (const term of group.terminals ?? []) this.terminalsById.set(term.id, term);
    }
  }

  private pruneEmptyProject(projectId: ProjectId): void {
    for (const agent of this.agentsById.values()) if (agent.projectId === projectId) return;
    for (const terminal of this.terminalsById.values()) if (terminal.projectId === projectId) return;
    this.projectsById.delete(projectId);
  }
  private applyEphemeralAgentPatch(
    agentId: AgentId, serverTime: string, localNowMs: number,
    bumpQuestionsOnWaiting: boolean, updater: (agent: AgentSummary) => AgentSummary,
  ): BoardEventApplyStatus {
    const existing = this.agentsById.get(agentId);
    if (existing === undefined) return "ignored";
    const nextOffset = computeServerOffset(serverTime, localNowMs, this.snapshot.serverTimeOffsetMs);
    const shouldBump = bumpQuestionsOnWaiting && existing.status === "waiting";
    const nextTrigger = shouldBump ? this.snapshot.questionsSyncTrigger + 1 : this.snapshot.questionsSyncTrigger;
    const updated = updater(existing);
    if (updated === existing) {
      if (nextOffset !== this.snapshot.serverTimeOffsetMs || shouldBump) {
        this.setSnapshot({ ...this.snapshot, serverTimeOffsetMs: nextOffset, questionsSyncTrigger: nextTrigger });
      }
      return "applied";
    }
    this.agentsById.set(agentId, updated);
    this.setSnapshot({
      ...this.snapshot,
      projects: patchGroupAgent(this.snapshot.projects, existing.projectId, agentId, () => updated),
      serverTimeOffsetMs: nextOffset, questionsSyncTrigger: nextTrigger, errorCode: null, errorDetail: null,
    });
    return "applied";
  }

  private applyDurablePayload(event: DurableBoardEvent): void {
    switch (event.kind) {
      case "snapshot":
        this.replaceFromSnapshot(event);
        return;
      case "agent_upserted": {
        const previous = this.agentsById.get(event.agent.id);
        this.projectsById.set(event.project.id, event.project);
        this.agentsById.set(event.agent.id, event.agent);
        if (previous !== undefined && previous.projectId !== event.project.id) {
          this.pruneEmptyProject(previous.projectId);
        }
        return;
      }
      case "agent_removed":
        this.agentsById.delete(event.agentId);
        this.pruneEmptyProject(event.projectId);
        return;
      case "terminal_upserted": {
        const previous = this.terminalsById.get(event.terminal.id);
        this.projectsById.set(event.project.id, event.project);
        this.terminalsById.set(event.terminal.id, event.terminal);
        if (previous !== undefined && previous.projectId !== event.project.id) {
          this.pruneEmptyProject(previous.projectId);
        }
        return;
      }
      case "terminal_removed":
        this.terminalsById.delete(event.terminalId);
        this.pruneEmptyProject(event.projectId);
        return;
    }
  }

  private applyQuestionsChanged(serverTime: string, localNowMs: number): BoardEventApplyStatus {
    this.setSnapshot({
      ...this.snapshot,
      serverTimeOffsetMs: computeServerOffset(serverTime, localNowMs, this.snapshot.serverTimeOffsetMs),
      questionsSyncTrigger: this.snapshot.questionsSyncTrigger + 1, errorCode: null, errorDetail: null,
    });
    return "applied";
  }

  private applyDurableEvent(event: DurableBoardEvent, nextDurableSeq: number | null, localNowMs: number): BoardEventApplyStatus {
    const previousAgent = event.kind === "agent_upserted" ? this.agentsById.get(event.agent.id) : event.kind === "agent_removed" ? this.agentsById.get(event.agentId) : undefined;
    const affectsQuestions = durableEventAffectsQuestions(event, previousAgent);
    this.applyDurablePayload(event);
    const grouped = summarizeProjectGroups(this.projectsById, this.agentsById, this.terminalsById);
    this.setSnapshot({
      ...this.snapshot, ...grouped,
      hasSnapshot: this.snapshot.hasSnapshot || event.kind === "snapshot",
      lastAppliedDurableSeq: nextDurableSeq,
      serverTimeOffsetMs: computeServerOffset(event.serverTime, localNowMs, this.snapshot.serverTimeOffsetMs),
      questionsSyncTrigger: affectsQuestions ? this.snapshot.questionsSyncTrigger + 1 : this.snapshot.questionsSyncTrigger,
      errorCode: null,
      errorDetail: null,
    });
    return "applied";
  }

  applyEvent(event: Segment5BoardEvent, localNowMs: number = Date.now()): BoardEventApplyStatus {
    const decision = shouldApplySegment5BoardEvent(event, this.snapshot.lastAppliedDurableSeq);
    if (decision.resync) return "resync_required";
    if (!decision.apply) return "ignored";
    if (event.kind === "questions_changed") {
      return this.applyQuestionsChanged(event.serverTime, localNowMs);
    }
    if (isAlertEphemeralEvent(event)) {
      this.alertSerial += 1;
      const nextAlerts = applyAlertEphemeralEvent(this.snapshot, event, this.alertSerial);
      this.setSnapshot({
        ...this.snapshot,
        ...nextAlerts,
        serverTimeOffsetMs: computeServerOffset(event.serverTime, localNowMs, this.snapshot.serverTimeOffsetMs),
        errorCode: null,
        errorDetail: null,
      });
      return "applied";
    }
    if (event.kind === "agent_activity") {
      return this.applyEphemeralAgentPatch(event.agentId, event.serverTime, localNowMs, false, (a) =>
        a.activity === event.activity ? a : { ...a, activity: event.activity },
      );
    }
    if (event.kind === "conversation_updated") {
      return this.applyEphemeralAgentPatch(event.agentId, event.serverTime, localNowMs, true, (a) =>
        a.conversationSeq === event.conversationSeq ? a : { ...a, conversationSeq: event.conversationSeq },
      );
    }
    return this.applyDurableEvent(event, decision.nextDurableSeq, localNowMs);
  }

  resetCursorForResync(): void {
    if (this.snapshot.lastAppliedDurableSeq !== null) {
      this.setSnapshot({ ...this.snapshot, lastAppliedDurableSeq: null });
    }
  }

  setConnectionState(state: BoardConnectionState, localNowMs: number = Date.now()): void {
    const becameConnected = state === "connected" && this.snapshot.connectionState !== "connected";
    const isInitialConnecting = state === "connecting" && this.snapshot.disconnectedSinceMs === null;
    const clearsDisconnect = state === "connected" || state === "idle" || isInitialConnecting;
    const disconnectedSinceMs = clearsDisconnect ? null : (this.snapshot.disconnectedSinceMs ?? localNowMs);
    const hostUnreachable = clearsDisconnect ? false : this.snapshot.hostUnreachable;
    if (
      this.snapshot.connectionState === state &&
      this.snapshot.disconnectedSinceMs === disconnectedSinceMs &&
      this.snapshot.hostUnreachable === hostUnreachable &&
      !(state === "connected" && this.snapshot.errorCode !== null)
    ) {
      return;
    }
    this.setSnapshot({
      ...this.snapshot,
      connectionState: state,
      disconnectedSinceMs,
      hostUnreachable,
      questionsSyncTrigger: becameConnected ? this.snapshot.questionsSyncTrigger + 1 : this.snapshot.questionsSyncTrigger,
      ...(state === "connected" ? { errorCode: null, errorDetail: null } : {}),
    });
  }

  setHostUnreachable(unreachable: boolean): void {
    const isActiveDisconnect = this.snapshot.connectionState === "reconnecting" || this.snapshot.connectionState === "offline";
    const next = unreachable && isActiveDisconnect;
    if (this.snapshot.hostUnreachable === next) return;
    this.setSnapshot({ ...this.snapshot, hostUnreachable: next });
  }

  syncVisibility(isHidden: boolean, localNowMs: number = Date.now()): void {
    const prevHiddenAt = this.hiddenAtMs;
    if (isHidden) {
      if (prevHiddenAt === null) {
        this.hiddenAtMs = localNowMs;
      }
      return;
    }
    this.hiddenAtMs = null;
    const sinceMs = this.snapshot.disconnectedSinceMs;
    if (prevHiddenAt === null || sinceMs === null) {
      return;
    }
    const hiddenDelta = Math.max(0, localNowMs - Math.max(sinceMs, prevHiddenAt));
    const nextSinceMs = Math.min(localNowMs, sinceMs + hiddenDelta);
    const isDisc = this.snapshot.connectionState === "reconnecting" || this.snapshot.connectionState === "offline";
    const nextState = isDisc ? resolveDisconnectedState(nextSinceMs, localNowMs) : this.snapshot.connectionState;
    if (nextSinceMs === sinceMs && nextState === this.snapshot.connectionState) return;
    this.setSnapshot({ ...this.snapshot, connectionState: nextState, disconnectedSinceMs: nextSinceMs });
  }

  setError(code: BoardApiErrorCode | null, detail: InternalErrorDetail | null = null): void {
    const nextDetail = code === "INTERNAL_ERROR" ? detail : null;
    if (this.snapshot.errorCode === code && this.snapshot.errorDetail === nextDetail) return;
    this.setSnapshot({ ...this.snapshot, errorCode: code, errorDetail: nextDetail });
  }
  dismissPageAlert(alertId: string): void {
    const next = this.snapshot.pageAlerts.filter((entry) => entry.id !== alertId);
    if (next.length !== this.snapshot.pageAlerts.length) this.setSnapshot({ ...this.snapshot, pageAlerts: next });
  }
  dismissPushDeliveryAlert(deviceId: DeviceId): void {
    const next = this.snapshot.pushDeliveryAlerts.filter((entry) => entry.deviceId !== deviceId);
    if (next.length !== this.snapshot.pushDeliveryAlerts.length) this.setSnapshot({ ...this.snapshot, pushDeliveryAlerts: next });
  }

  clearAll(): void {
    this.projectsById.clear();
    this.agentsById.clear();
    this.terminalsById.clear();
    this.hiddenAtMs = null;
    this.setSnapshot(EMPTY_SNAPSHOT);
  }
}

export function createBoardStore(): BoardStore {
  return new BoardStoreImpl();
}
