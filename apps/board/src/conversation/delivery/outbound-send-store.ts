import type {
  AgentId,
  AgentSummary,
  ConversationBlock,
  ImageAttachmentId,
  OutboundMessageId,
  QueuedConversationMessage,
  SendAgentMessageOutput,
  SendableAgentStatus,
} from "@orca-board/contract";
import type { BoardApiClientBundle, BoardApiErrorCode } from "../../shared/api/api-client.ts";
import {
  countSameContentAhead,
  isMessageInConversation,
  readsTheSame,
  type MessageContent,
  type RetryingFailureCode,
  type RetryingOutboundMessage,
  type UnlandedMessage,
} from "../session/conversation-store-state.ts";
import type { ConversationStore } from "../session/conversation-store.ts";
import { toRecordOutboundInput } from "./conversation-store-outbound.ts";
import { OutboundSendRetryController, type PendingRetryMessageInput, type RetryMessageSink } from "./outbound-send-retry.ts";
import type { HandoffOutboundEntry } from "./sw-draft-handoff.ts";

export interface OutboundSendLink {
  readonly apiBundle: BoardApiClientBundle;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

interface OutboxRecord {
  readonly message: RetryingOutboundMessage;
  readonly expectedStatus: SendableAgentStatus;
  readonly imageIds: readonly ImageAttachmentId[];
  readonly startedAtMs: number;
  readonly sentAtMs: number;
  readonly baselineOwnerBlockIds: readonly string[];
  readonly sameContentAhead: number;
  readonly restoredFromHandoff: boolean;
  readonly instanceKey: string | undefined;
}

function toPendingRetryInput(agentId: AgentId, record: OutboxRecord): PendingRetryMessageInput {
  return {
    agentId,
    messageId: record.message.messageId,
    expectedStatus: record.expectedStatus,
    text: record.message.text,
    imageIds: record.imageIds,
    startedAtMs: record.startedAtMs,
    sentAtMs: record.sentAtMs,
    ...(record.baselineOwnerBlockIds.length > 0
      ? { baselineOwnerBlockIds: record.baselineOwnerBlockIds }
      : {}),
    sameContentAhead: record.sameContentAhead,
    ...(record.instanceKey !== undefined ? { instanceKey: record.instanceKey } : {}),
  };
}

function toHandoffOutboundEntry(
  record: OutboxRecord,
  controller: OutboundSendRetryController | undefined,
): HandoffOutboundEntry {
  const status = record.message.status === "failed" ? "failed" : "retrying";
  const startedAtMs = controller?.getStartedAtMs(record.message.messageId) ?? record.startedAtMs;
  return {
    messageId: record.message.messageId,
    expectedStatus: record.expectedStatus,
    text: record.message.text,
    imageIds: [...record.imageIds],
    status,
    ...(status === "failed" && record.message.failureCode !== undefined
      ? { failureCode: record.message.failureCode }
      : {}),
    startedAtMs,
    sentAtMs: record.sentAtMs,
    ...(record.baselineOwnerBlockIds.length > 0
      ? { baselineOwnerBlockIds: [...record.baselineOwnerBlockIds] }
      : {}),
    ...(record.sameContentAhead > 0 ? { sameContentAhead: record.sameContentAhead } : {}),
    ...(record.instanceKey !== undefined ? { instanceKey: record.instanceKey } : {}),
  };
}

/** One agent's messages that are not delivered yet, mirrored into whichever conversation view is open. */
class AgentOutbox implements RetryMessageSink {
  private readonly records = new Map<OutboundMessageId, OutboxRecord>();
  private readonly onChange: (mutatedByOwner: boolean) => void;
  private view: ConversationStore | null = null;
  private pendingMeta: Omit<OutboxRecord, "message"> | null = null;

  constructor(onChange: (mutatedByOwner: boolean) => void) {
    this.onChange = onChange;
  }

  get size(): number {
    return this.records.size;
  }

  prepareEnqueue(input: PendingRetryMessageInput): void {
    const nowMs = Date.now();
    const startedAtMs = input.startedAtMs ?? nowMs;
    this.pendingMeta = {
      expectedStatus: input.expectedStatus,
      imageIds: [...input.imageIds],
      startedAtMs,
      sentAtMs: input.sentAtMs ?? startedAtMs,
      baselineOwnerBlockIds: input.baselineOwnerBlockIds !== undefined ? [...input.baselineOwnerBlockIds] : [],
      sameContentAhead: input.sameContentAhead ?? 0,
      restoredFromHandoff: false,
      instanceKey: input.instanceKey,
    };
  }

  clearPreparedEnqueue(): void {
    this.pendingMeta = null;
  }

  attachView(view: ConversationStore): () => void {
    this.view = view;
    for (const record of this.records.values()) view.addRetryingOutboundMessage(record.message);
    return () => { if (this.view === view) this.view = null; };
  }

  addRetryingOutboundMessage(message: RetryingOutboundMessage): void {
    const existing = this.records.get(message.messageId);
    const meta = this.pendingMeta;
    this.pendingMeta = null;
    if (existing !== undefined) {
      this.records.set(message.messageId, { ...existing, message });
      this.view?.addRetryingOutboundMessage(message);
      this.onChange(false);
      return;
    }
    const nowMs = Date.now();
    const startedAtMs = meta?.startedAtMs ?? nowMs;
    this.records.set(message.messageId, {
      message,
      expectedStatus: meta?.expectedStatus ?? "idle",
      imageIds: meta?.imageIds ?? [],
      startedAtMs,
      sentAtMs: meta?.sentAtMs ?? startedAtMs,
      baselineOwnerBlockIds: meta?.baselineOwnerBlockIds ?? [],
      sameContentAhead: meta?.sameContentAhead ?? 0,
      restoredFromHandoff: meta?.restoredFromHandoff ?? false,
      instanceKey: meta?.instanceKey,
    });
    this.view?.addRetryingOutboundMessage(message);
    this.onChange(true);
  }

  addRestored(entry: HandoffOutboundEntry, replaced = false): boolean {
    if (this.records.has(entry.messageId)) return false;
    const message: RetryingOutboundMessage = replaced
      ? { messageId: entry.messageId, text: entry.text, imageCount: entry.imageIds.length, status: "failed", failureCode: "AGENT_NOT_FOUND" }
      : {
          messageId: entry.messageId,
          text: entry.text,
          imageCount: entry.imageIds.length,
          status: entry.status,
          ...(entry.status === "failed" && entry.failureCode !== undefined
            ? { failureCode: entry.failureCode }
            : {}),
        };
    this.records.set(entry.messageId, {
      message,
      expectedStatus: entry.expectedStatus,
      imageIds: [...entry.imageIds],
      startedAtMs: entry.startedAtMs,
      sentAtMs: entry.sentAtMs ?? entry.startedAtMs,
      baselineOwnerBlockIds: entry.baselineOwnerBlockIds !== undefined ? [...entry.baselineOwnerBlockIds] : [],
      sameContentAhead: entry.sameContentAhead ?? 0,
      restoredFromHandoff: true,
      instanceKey: entry.instanceKey,
    });
    this.view?.addRetryingOutboundMessage(message);
    return true;
  }

  hasInstanceMismatch(currentInstanceKey: string | undefined): boolean {
    if (currentInstanceKey === undefined) return false;
    for (const record of this.records.values()) {
      if (record.message.status !== "failed" && record.instanceKey !== undefined && record.instanceKey !== currentInstanceKey) {
        return true;
      }
    }
    return false;
  }

  clearReplacedFailed(currentInstanceKey: string | undefined): void {
    for (const [messageId, record] of [...this.records.entries()]) {
      if (record.message.status !== "failed") continue;
      const keyMismatch =
        currentInstanceKey !== undefined &&
        record.instanceKey !== undefined &&
        record.instanceKey !== currentInstanceKey;
      if (keyMismatch || record.message.failureCode === "AGENT_NOT_FOUND") {
        this.removeRetryingOutboundMessage(messageId);
      }
    }
  }

  removeRetryingOutboundMessage(messageId: OutboundMessageId): void {
    const deleted = this.records.delete(messageId);
    this.view?.removeRetryingOutboundMessage(messageId);
    if (deleted) this.onChange(true);
  }

  markRetryingOutboundMessageFailed(messageId: OutboundMessageId, failureCode: RetryingFailureCode): void {
    const updated = this.fail(messageId, failureCode);
    this.view?.markRetryingOutboundMessageFailed(messageId, failureCode);
    if (updated) this.onChange(true);
  }

  markAllRetryingOutboundMessagesFailed(failureCode: RetryingFailureCode): void {
    let changed = false;
    for (const record of this.records.values()) {
      if (record.message.status !== "failed" && this.fail(record.message.messageId, failureCode)) {
        changed = true;
      }
    }
    this.view?.markAllRetryingOutboundMessagesFailed(failureCode);
    if (changed) this.onChange(true);
  }

  resolveRetryingOutboundMessage(messageId: OutboundMessageId, output: SendAgentMessageOutput, text: string): void {
    const deleted = this.records.delete(messageId);
    this.view?.resolveRetryingOutboundMessage(messageId, output, text);
    if (deleted) this.onChange(true);
  }

  recordSent(output: SendAgentMessageOutput, text: string): void {
    this.view?.recordOutboundMessage(toRecordOutboundInput(output, text));
  }

  setError(code: BoardApiErrorCode | null): void {
    this.view?.setError(code);
  }

  clear(): void {
    for (const messageId of [...this.records.keys()]) this.removeRetryingOutboundMessage(messageId);
  }

  exportEntries(controller: OutboundSendRetryController | undefined): HandoffOutboundEntry[] {
    return [...this.records.values()].map((record) => toHandoffOutboundEntry(record, controller));
  }

  queuedContents(): readonly UnlandedMessage[] {
    return [...this.records.values()].map((record) => record.message);
  }

  /** Moves the number of every queued message that reads like `content`; returns the ones moved. */
  shiftSameContentAhead(content: MessageContent, step: 1 | -1, only?: ReadonlySet<OutboundMessageId>): ReadonlySet<OutboundMessageId> {
    const moved = new Set<OutboundMessageId>();
    for (const [messageId, record] of this.records) {
      if (only !== undefined ? !only.has(messageId) : !readsTheSame(record.message, content)) continue;
      this.records.set(messageId, { ...record, sameContentAhead: record.sameContentAhead + step });
      moved.add(messageId);
    }
    if (moved.size > 0) this.onChange(true);
    return moved;
  }

  retryingRecords(): readonly OutboxRecord[] {
    return [...this.records.values()].filter((record) => record.message.status !== "failed");
  }

  reconcileMatchedIds(
    blocks: readonly ConversationBlock[],
    queuedMessages: readonly QueuedConversationMessage[],
  ): readonly OutboundMessageId[] {
    const matched: OutboundMessageId[] = [];
    for (const [messageId, record] of this.records) {
      const found = isMessageInConversation({
        messageId,
        text: record.message.text,
        imageCount: record.message.imageCount,
        sentAtMs: record.sentAtMs,
        allowContentFallback: record.restoredFromHandoff,
        baselineOwnerBlockIds: record.baselineOwnerBlockIds,
        sameContentAhead: record.sameContentAhead,
        blocks,
        queuedMessages,
      });
      if (found) matched.push(messageId);
      else if (record.restoredFromHandoff) {
        this.records.set(messageId, { ...record, restoredFromHandoff: false });
      }
    }
    return matched;
  }

  private fail(messageId: OutboundMessageId, failureCode: RetryingFailureCode): boolean {
    const record = this.records.get(messageId);
    if (record === undefined) return false;
    this.records.set(messageId, {
      ...record,
      message: { ...record.message, status: "failed", failureCode },
    });
    return true;
  }
}

/**
 * Retries and failed sends keyed by agent. Lives above the conversation page: retries keep running
 * while another agent is open, and a failure nobody was watching is still there on return. Memory only.
 */
export class OutboundSendStore {
  private readonly readAgent: (agentId: AgentId) => AgentSummary | null;
  private readonly isAgentMissing: (agentId: AgentId) => boolean;
  private readonly isRosterLoaded: () => boolean;
  private readonly outboxes = new Map<AgentId, AgentOutbox>();
  private readonly controllers = new Map<AgentId, OutboundSendRetryController>();
  private readonly leftAgents = new Set<AgentId>();
  private readonly listeners = new Set<() => void>();
  private openAgentId: AgentId | null = null;
  private defaultLink: OutboundSendLink | null = null;
  private mutationSeq = 0;

  constructor(
    readAgent: (agentId: AgentId) => AgentSummary | null,
    isAgentMissing: (agentId: AgentId) => boolean = () => false,
    isRosterLoaded: () => boolean = () => true,
  ) {
    this.readAgent = readAgent;
    this.isAgentMissing = isAgentMissing;
    this.isRosterLoaded = isRosterLoaded;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  bindLink(link: OutboundSendLink | null): void {
    this.defaultLink = link;
    if (link !== null) this.resumePendingRetries();
  }

  ownerMutationSeq(): number {
    return this.mutationSeq;
  }

  /** Shows this agent's undelivered messages in the open view; call after every reset of that view's store. */
  attachView(agentId: AgentId, view: ConversationStore): () => void {
    return this.outboxOf(agentId).attachView(view);
  }

  /** The conversation page of this agent is open, whichever session it shows. Returns how to close it. */
  openPage(agentId: AgentId): () => void {
    this.openAgentId = agentId;
    return () => {
      if (this.openAgentId === agentId) this.openAgentId = null;
      if (this.leftAgents.has(agentId)) {
        this.outboxOf(agentId).clear();
        return;
      }
      this.outboxes.get(agentId)?.clearReplacedFailed(this.readAgent(agentId)?.instanceKey);
    };
  }

  /**
   * Agent ids are terminal ids, so the next agent started in that terminal gets the same one.
   * Nothing addressed to the agent that left may reach it: stop for good, and keep the messages
   * only while the owner still has the page open to copy them from.
   */
  agentLeft(agentId: AgentId): void {
    this.leftAgents.add(agentId);
    this.controllers.get(agentId)?.dispose();
    this.controllers.delete(agentId);
    const outbox = this.outboxOf(agentId);
    if (this.openAgentId === agentId) outbox.markAllRetryingOutboundMessagesFailed("AGENT_NOT_FOUND");
    else outbox.clear();
  }

  /** Marks any queued agent absent from the loaded roster as having left. */
  keepOnlyAgents(listed: ReadonlySet<AgentId>): void {
    const known = new Set<AgentId>([...this.outboxes.keys(), ...this.controllers.keys()]);
    for (const agentId of known) {
      if (!listed.has(agentId)) this.agentLeft(agentId);
    }
  }

  /** An agent showed up under this id: whatever is still listed was meant for the previous one. */
  agentAppeared(agentId: AgentId): void {
    if (this.leftAgents.delete(agentId)) this.outboxOf(agentId).clear();
  }

  private markAgentReplaced(agentId: AgentId): void {
    const outbox = this.outboxes.get(agentId);
    if (outbox === undefined) return;
    this.controllers.get(agentId)?.dispose();
    this.controllers.delete(agentId);
    outbox.markAllRetryingOutboundMessagesFailed("AGENT_NOT_FOUND");
  }

  /** Stops retries for any agent whose `instanceKey` changed from the one recorded at send time. */
  checkAgentInstances(agents: readonly AgentSummary[]): void {
    for (const agent of agents) {
      const outbox = this.outboxes.get(agent.id);
      if (outbox === undefined || !outbox.hasInstanceMismatch(agent.instanceKey)) continue;
      this.markAgentReplaced(agent.id);
    }
  }

  enqueue(input: PendingRetryMessageInput, link: OutboundSendLink): void {
    const instanceKey = input.instanceKey ?? this.readAgent(input.agentId)?.instanceKey;
    const enriched = instanceKey !== undefined ? { ...input, instanceKey } : input;
    const outbox = this.outboxOf(enriched.agentId);
    outbox.prepareEnqueue(enriched);
    try {
      this.controllerOf(enriched.agentId, link).enqueue(enriched);
    } finally {
      outbox.clearPreparedEnqueue();
    }
  }

  /**
   * The composer is about to send a message itself, past whatever is queued. Counts what is ahead of
   * it, and counts it against the queued messages it may overtake until the server says it did not go.
   */
  beginSend(
    agentId: AgentId,
    content: MessageContent,
    unlandedInView: readonly UnlandedMessage[],
  ): { readonly sameContentAhead: number; readonly refused: () => void } {
    const outbox = this.outboxOf(agentId);
    const sameContentAhead = countSameContentAhead(content, [...unlandedInView, ...outbox.queuedContents()]);
    const overtaken = outbox.shiftSameContentAhead(content, 1);
    return { sameContentAhead, refused: () => { outbox.shiftSameContentAhead(content, -1, overtaken); } };
  }

  cancel(agentId: AgentId, messageId: OutboundMessageId): void {
    const controller = this.controllers.get(agentId);
    if (controller !== undefined) {
      controller.cancel(messageId);
      return;
    }
    this.outboxes.get(agentId)?.removeRetryingOutboundMessage(messageId);
  }

  recordSent(agentId: AgentId, output: SendAgentMessageOutput, text: string): void {
    this.outboxOf(agentId).recordSent(output, text);
  }

  exportForHandoff(): Readonly<Record<string, HandoffOutboundEntry[]>> {
    const out: Record<string, HandoffOutboundEntry[]> = {};
    for (const [agentId, outbox] of this.outboxes) {
      if (outbox.size === 0 || this.leftAgents.has(agentId)) continue;
      out[agentId] = outbox.exportEntries(this.controllers.get(agentId));
    }
    return out;
  }

  restoreFromHandoff(entries: Readonly<Record<string, readonly HandoffOutboundEntry[]>>): void {
    let changed = false;
    for (const [rawAgentId, items] of Object.entries(entries)) {
      if (this.restoreAgentEntries(rawAgentId, items)) changed = true;
    }
    if (changed) {
      this.notify();
      this.resumePendingRetries();
    }
  }

  private restoreAgentEntries(agentId: AgentId, items: readonly HandoffOutboundEntry[]): boolean {
    if (items.length === 0 || this.leftAgents.has(agentId) || this.isAgentMissing(agentId)) return false;
    const currentKey = this.readAgent(agentId)?.instanceKey;
    const outbox = this.outboxOf(agentId);
    let changed = false;
    for (const entry of items) {
      const replaced = currentKey !== undefined && entry.instanceKey !== undefined && entry.instanceKey !== currentKey;
      if (outbox.addRestored(entry, replaced)) changed = true;
    }
    return changed;
  }

  reconcileWithConversation(
    agentId: AgentId,
    blocks: readonly ConversationBlock[],
    queuedMessages: readonly QueuedConversationMessage[],
  ): void {
    const outbox = this.outboxes.get(agentId);
    if (outbox === undefined || outbox.size === 0) return;
    for (const messageId of outbox.reconcileMatchedIds(blocks, queuedMessages)) {
      this.cancel(agentId, messageId);
    }
  }

  hasUnsent(): boolean {
    return [...this.outboxes.values()].some((outbox) => outbox.size > 0);
  }

  /** Stops retry timers on component unmount without emitting empty-store notifications. */
  dispose(): void {
    for (const controller of this.controllers.values()) controller.dispose();
    this.controllers.clear();
  }

  clearAll(): void {
    this.dispose();
    this.leftAgents.clear();
    for (const outbox of this.outboxes.values()) outbox.clear();
    this.mutationSeq = 0;
  }

  /**
   * Nothing restored is sent before a roster has said who is still there; until then it stays listed
   * as waiting. Call again after every roster that has been checked for agents leaving.
   */
  resumePendingRetries(): void {
    const link = this.defaultLink;
    if (link === null || !this.isRosterLoaded()) return;
    for (const [agentId, outbox] of this.outboxes) {
      for (const record of outbox.retryingRecords()) {
        const controller = this.controllerOf(agentId, link);
        if (controller.getStartedAtMs(record.message.messageId) !== null) {
          continue;
        }
        controller.enqueue(toPendingRetryInput(agentId, record));
      }
    }
  }

  private controllerOf(agentId: AgentId, link: OutboundSendLink): OutboundSendRetryController {
    let controller = this.controllers.get(agentId);
    if (controller === undefined) {
      controller = new OutboundSendRetryController({
        ...link,
        agentId,
        store: this.outboxOf(agentId),
        getAgent: () => this.readAgent(agentId),
        onAgentReplaced: () => { this.markAgentReplaced(agentId); },
      });
      this.controllers.set(agentId, controller);
    }
    return controller;
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  private outboxOf(agentId: AgentId): AgentOutbox {
    const existing = this.outboxes.get(agentId);
    if (existing !== undefined) return existing;
    const created = new AgentOutbox((mutatedByOwner) => {
      if (mutatedByOwner) this.mutationSeq += 1;
      this.notify();
    });
    this.outboxes.set(agentId, created);
    return created;
  }
}
