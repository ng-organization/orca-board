import {
  decideSseResumeAction,
  type AgentActivityEvent, type AgentAnomaly, type AgentId, type AgentSummary, type AgentWaitingOn, type AlertTriggeredEvent,
  type ConversationUpdatedEvent, type DeviceId, type InboxChangedEvent, type JournalChangedEvent, type ProjectGroup,
  type PushDeliveryAlertEvent, type QuestionId, type QuestionsChangedEvent,
  type Segment5BoardEvent, type SnapshotEvent, type VapidRotatedEvent,
} from "@orca-board/contract";
import type { DurableBoardEvent, DurableBoardEventDraft, StoragePort } from "../adapters/sqlite-store.ts";

type AlertEphemeralEvent =
  | AlertTriggeredEvent
  | VapidRotatedEvent
  | PushDeliveryAlertEvent;

type AlertEphemeralEventDraft =
  | Omit<AlertTriggeredEvent, "seq" | "serverTime">
  | Omit<VapidRotatedEvent, "seq" | "serverTime">
  | Omit<PushDeliveryAlertEvent, "seq" | "serverTime">;

export interface EventBusOptions {
  readonly store: StoragePort;
  readonly retentionMaxEvents: number;
  readonly retentionMaxHours: number;
  readonly now?: () => Date;
}

/** What the page shows about an agent that never enters the store. */
type LiveAgentFields = Pick<AgentSummary, "id" | "activity" | "lastActivityAt" | "waitingOn" | "anomaly">;

interface SnapshotSource {
  readonly getSnapshotProjects: () => readonly ProjectGroup[];
  /** Must come from the same list as the snapshot, so a resumed page ends up like a fresh one. */
  readonly getLiveAgents: () => readonly LiveAgentFields[];
  readonly getStallMinutes?: () => number;
}

interface SubscriberQueue {
  readonly buffer: Segment5BoardEvent[];
  notify: (() => void) | null;
  closed: boolean;
  revoked: boolean;
}

interface AgentActivityExtras {
  readonly lastActivityAt?: string | undefined;
  readonly waitingOn?: AgentWaitingOn | null | undefined;
  readonly anomaly?: AgentAnomaly | null | undefined;
}

export interface BoardEventBus {
  publishDurable(draft: DurableBoardEventDraft, liveActivity?: string | null): DurableBoardEvent;
  publishActivity(agentId: AgentId, activity: string | null, extras?: AgentActivityExtras): AgentActivityEvent;
  publishConversationUpdated(agentId: AgentId, conversationSeq: number): ConversationUpdatedEvent;
  publishQuestionsChanged(changeKind: QuestionsChangedEvent["changeKind"], questionId: QuestionId | null, pendingCount: number): QuestionsChangedEvent;
  publishInboxChanged(projectId: InboxChangedEvent["projectId"], groupId: string): InboxChangedEvent;
  publishJournalChanged(projectId: JournalChangedEvent["projectId"], issue: number | null): JournalChangedEvent;
  publishAlertEvent(draft: AlertEphemeralEventDraft): AlertEphemeralEvent;
  getLatestSeq(): number;
  subscribe(afterSeq: number | undefined, source: SnapshotSource, signal?: AbortSignal, deviceId?: DeviceId | null): AsyncGenerator<Segment5BoardEvent, void, void>;
  closeSubscribersForDevice(deviceId: DeviceId): number;
  closeAllSubscribers(): void;
}

function buildActivityEvent(
  base: Pick<AgentActivityEvent, "seq" | "serverTime" | "agentId" | "activity">, extras: AgentActivityExtras | undefined,
): AgentActivityEvent {
  return {
    kind: "agent_activity", ...base,
    ...(extras?.lastActivityAt !== undefined ? { lastActivityAt: extras.lastActivityAt } : {}),
    ...(extras?.waitingOn !== undefined ? { waitingOn: extras.waitingOn } : {}),
    ...(extras?.anomaly !== undefined ? { anomaly: extras.anomaly } : {}),
  };
}

function hydrateLiveActivity(persisted: DurableBoardEvent, liveActivity: string | null | undefined): Segment5BoardEvent {
  if (persisted.kind === "agent_upserted" && liveActivity !== undefined) {
    return { ...persisted, agent: { ...persisted.agent, activity: liveActivity } };
  }
  return persisted;
}

function shouldEmitQueuedEvent(event: Segment5BoardEvent, watermarkSeq: number): boolean {
  if (event.kind === "snapshot") return true;
  if (
    event.kind === "agent_activity" ||
    event.kind === "conversation_updated" ||
    event.kind === "questions_changed" ||
    event.kind === "inbox_changed" ||
    event.kind === "journal_changed" ||
    event.kind === "alert_triggered" ||
    event.kind === "vapid_rotated" ||
    event.kind === "push_delivery_alert"
  ) {
    return event.seq >= watermarkSeq;
  }
  return event.seq > watermarkSeq;
}

function isDurableSequenceEvent(event: Segment5BoardEvent): boolean {
  return (
    event.kind === "agent_upserted" ||
    event.kind === "agent_removed" ||
    event.kind === "terminal_upserted" ||
    event.kind === "terminal_removed" ||
    event.kind === "snapshot"
  );
}

function waitForQueueWake(queue: SubscriberQueue, signal: AbortSignal | undefined): Promise<void> {
  if (queue.buffer.length > 0 || queue.closed || signal?.aborted === true) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => { queue.notify = null; resolve(); };
    queue.notify = (): void => { signal?.removeEventListener("abort", onAbort); queue.notify = null; resolve(); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

class BoardEventBusImpl implements BoardEventBus {
  private readonly options: EventBusOptions;
  private readonly now: () => Date;
  private readonly subscribers = new Set<SubscriberQueue>();
  private readonly subscribersByDevice = new Map<DeviceId, Set<SubscriberQueue>>();

  constructor(options: EventBusOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
  }

  private pushToAll(event: Segment5BoardEvent): void {
    for (const sub of this.subscribers) {
      if (sub.closed) continue;
      sub.buffer.push(event);
      if (sub.notify !== null) sub.notify();
    }
  }

  private pruneRetentionWindow(): void {
    const cutoffMs = this.now().getTime() - this.options.retentionMaxHours * 3600 * 1000;
    this.options.store.pruneBoardEvents({
      maxEvents: this.options.retentionMaxEvents,
      minServerTimeIso: new Date(cutoffMs).toISOString(),
    });
  }

  publishDurable(draft: DurableBoardEventDraft, liveActivity?: string | null): DurableBoardEvent {
    const persisted = this.options.store.appendBoardEvent(draft);
    this.pruneRetentionWindow();
    this.pushToAll(hydrateLiveActivity(persisted, liveActivity));
    return persisted;
  }

  publishActivity(agentId: AgentId, activity: string | null, extras?: AgentActivityExtras): AgentActivityEvent {
    const event = buildActivityEvent({
      seq: this.options.store.getEventRetentionBounds().latestSeq, serverTime: this.now().toISOString(), agentId, activity,
    }, extras);
    this.pushToAll(event);
    return event;
  }

  publishConversationUpdated(agentId: AgentId, conversationSeq: number): ConversationUpdatedEvent {
    const event: ConversationUpdatedEvent = {
      kind: "conversation_updated",
      seq: this.options.store.getEventRetentionBounds().latestSeq,
      serverTime: this.now().toISOString(),
      agentId,
      conversationSeq,
    };
    this.pushToAll(event);
    return event;
  }

  publishQuestionsChanged(changeKind: QuestionsChangedEvent["changeKind"], questionId: QuestionId | null, pendingCount: number): QuestionsChangedEvent {
    const event: QuestionsChangedEvent = {
      kind: "questions_changed",
      seq: this.options.store.getEventRetentionBounds().latestSeq,
      serverTime: this.now().toISOString(),
      pendingCount,
      changeKind,
      questionId,
    };
    this.pushToAll(event);
    return event;
  }

  publishInboxChanged(projectId: InboxChangedEvent["projectId"], groupId: string): InboxChangedEvent {
    const event: InboxChangedEvent = {
      kind: "inbox_changed",
      seq: this.options.store.getEventRetentionBounds().latestSeq,
      serverTime: this.now().toISOString(),
      projectId,
      groupId,
    };
    this.pushToAll(event);
    return event;
  }

  publishJournalChanged(projectId: JournalChangedEvent["projectId"], issue: number | null): JournalChangedEvent {
    const event: JournalChangedEvent = {
      kind: "journal_changed",
      seq: this.options.store.getEventRetentionBounds().latestSeq,
      serverTime: this.now().toISOString(),
      projectId,
      issue,
    };
    this.pushToAll(event);
    return event;
  }

  publishAlertEvent(draft: AlertEphemeralEventDraft): AlertEphemeralEvent {
    const event: AlertEphemeralEvent = {
      ...draft,
      seq: this.options.store.getEventRetentionBounds().latestSeq,
      serverTime: this.now().toISOString(),
    };
    this.pushToAll(event);
    return event;
  }

  getLatestSeq(): number {
    return this.options.store.getEventRetentionBounds().latestSeq;
  }

  private buildSnapshotFrames(
    reason: SnapshotEvent["reason"], latestSeq: number, serverTime: string, source: SnapshotSource,
  ): { readonly frames: readonly Segment5BoardEvent[]; readonly watermarkSeq: number } {
    const stallMinutes = source.getStallMinutes?.();
    const snapshot: SnapshotEvent = {
      kind: "snapshot", seq: latestSeq, serverTime, reason, projects: [...source.getSnapshotProjects()],
      ...(stallMinutes !== undefined ? { stallMinutes } : {}),
    };
    return { frames: [snapshot], watermarkSeq: latestSeq };
  }

  private buildInitialFrames(
    afterSeq: number | undefined, source: SnapshotSource,
  ): { readonly frames: readonly Segment5BoardEvent[]; readonly watermarkSeq: number } {
    const bounds = this.options.store.getEventRetentionBounds();
    const action = decideSseResumeAction({ afterSeq, oldestRetainedSeq: bounds.oldestRetainedSeq, latestSeq: bounds.latestSeq });
    const serverTime = this.now().toISOString();
    if (action === "initial_snapshot" || action === "resync_snapshot") {
      return this.buildSnapshotFrames(action === "initial_snapshot" ? "initial" : "resync", bounds.latestSeq, serverTime, source);
    }
    const replay = this.options.store.replayBoardEventsAfter(afterSeq ?? 0, bounds.latestSeq);
    if (!replay.ok) return this.buildSnapshotFrames("resync", bounds.latestSeq, serverTime, source);
    const frames: Segment5BoardEvent[] = [...replay.events];
    // Activity times, waits and anomalies are never stored: replayed events may lack them.
    for (const agent of source.getLiveAgents()) {
      frames.push(buildActivityEvent({ seq: bounds.latestSeq, serverTime, agentId: agent.id, activity: agent.activity }, agent));
    }
    return { frames, watermarkSeq: bounds.latestSeq };
  }

  private registerDeviceSubscriber(deviceId: DeviceId | null | undefined, queue: SubscriberQueue): void {
    if (deviceId === undefined || deviceId === null) return;
    let set = this.subscribersByDevice.get(deviceId);
    if (set === undefined) { set = new Set<SubscriberQueue>(); this.subscribersByDevice.set(deviceId, set); }
    set.add(queue);
  }

  private unregisterDeviceSubscriber(deviceId: DeviceId | null | undefined, queue: SubscriberQueue): void {
    if (deviceId === undefined || deviceId === null) return;
    const set = this.subscribersByDevice.get(deviceId);
    if (set === undefined) return;
    set.delete(queue);
    if (set.size === 0) this.subscribersByDevice.delete(deviceId);
  }

  async *subscribe(
    afterSeq: number | undefined, source: SnapshotSource, signal?: AbortSignal, deviceId?: DeviceId | null,
  ): AsyncGenerator<Segment5BoardEvent, void, void> {
    const queue: SubscriberQueue = { buffer: [], notify: null, closed: false, revoked: false };
    this.subscribers.add(queue);
    this.registerDeviceSubscriber(deviceId, queue);
    try {
      const initial = this.buildInitialFrames(afterSeq, source);
      let watermarkSeq = initial.watermarkSeq;
      for (const frame of initial.frames) {
        if (signal?.aborted === true || queue.revoked) return;
        yield frame;
      }
      while (signal?.aborted !== true && !queue.revoked && (!queue.closed || queue.buffer.length > 0)) {
        if (queue.buffer.length === 0) { await waitForQueueWake(queue, signal); continue; }
        const next = queue.buffer.shift();
        if (next === undefined || !shouldEmitQueuedEvent(next, watermarkSeq)) continue;
        if (isDurableSequenceEvent(next)) watermarkSeq = next.seq;
        yield next;
      }
    } finally {
      queue.closed = true;
      this.subscribers.delete(queue);
      this.unregisterDeviceSubscriber(deviceId, queue);
    }
  }

  closeSubscribersForDevice(deviceId: DeviceId): number {
    const set = this.subscribersByDevice.get(deviceId);
    if (set === undefined) return 0;
    this.subscribersByDevice.delete(deviceId);
    let closedCount = 0;
    for (const sub of set) {
      sub.revoked = true;
      sub.closed = true;
      sub.buffer.length = 0;
      this.subscribers.delete(sub);
      if (sub.notify !== null) sub.notify();
      closedCount += 1;
    }
    return closedCount;
  }

  closeAllSubscribers(): void {
    this.subscribersByDevice.clear();
    for (const sub of this.subscribers) {
      sub.closed = true;
      if (sub.notify !== null) sub.notify();
    }
    this.subscribers.clear();
  }
}

export function createBoardEventBus(options: EventBusOptions): BoardEventBus {
  return new BoardEventBusImpl(options);
}
