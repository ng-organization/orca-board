import type { AgentId, AgentSummary, OutboundMessageId, SendAgentMessageOutput } from "@orca-board/contract";
import type { BoardApiClientBundle, BoardApiErrorCode } from "../../shared/api/api-client.ts";
import type { RetryingFailureCode, RetryingOutboundMessage } from "../session/conversation-store-state.ts";
import type { ConversationStore } from "../session/conversation-store.ts";
import { toRecordOutboundInput } from "./conversation-store-outbound.ts";
import { OutboundSendRetryController, type PendingRetryMessageInput, type RetryMessageSink } from "./outbound-send-retry.ts";

export interface OutboundSendLink {
  readonly apiBundle: BoardApiClientBundle;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

/** One agent's messages that are not delivered yet, mirrored into whichever conversation view is open. */
class AgentOutbox implements RetryMessageSink {
  private readonly messages = new Map<OutboundMessageId, RetryingOutboundMessage>();
  private readonly onChange: () => void;
  private view: ConversationStore | null = null;

  constructor(onChange: () => void) {
    this.onChange = onChange;
  }

  get size(): number {
    return this.messages.size;
  }

  attachView(view: ConversationStore): () => void {
    this.view = view;
    for (const message of this.messages.values()) view.addRetryingOutboundMessage(message);
    return () => { if (this.view === view) this.view = null; };
  }

  addRetryingOutboundMessage(message: RetryingOutboundMessage): void {
    this.messages.set(message.messageId, message);
    this.view?.addRetryingOutboundMessage(message);
    this.onChange();
  }

  removeRetryingOutboundMessage(messageId: OutboundMessageId): void {
    const deleted = this.messages.delete(messageId);
    this.view?.removeRetryingOutboundMessage(messageId);
    if (deleted) this.onChange();
  }

  markRetryingOutboundMessageFailed(messageId: OutboundMessageId, failureCode: RetryingFailureCode): void {
    const updated = this.fail(messageId, failureCode);
    this.view?.markRetryingOutboundMessageFailed(messageId, failureCode);
    if (updated) this.onChange();
  }

  markAllRetryingOutboundMessagesFailed(failureCode: RetryingFailureCode): void {
    let changed = false;
    for (const message of this.messages.values()) {
      if (message.status !== "failed" && this.fail(message.messageId, failureCode)) {
        changed = true;
      }
    }
    this.view?.markAllRetryingOutboundMessagesFailed(failureCode);
    if (changed) this.onChange();
  }

  resolveRetryingOutboundMessage(messageId: OutboundMessageId, output: SendAgentMessageOutput, text: string): void {
    const deleted = this.messages.delete(messageId);
    this.view?.resolveRetryingOutboundMessage(messageId, output, text);
    if (deleted) this.onChange();
  }

  recordSent(output: SendAgentMessageOutput, text: string): void {
    this.view?.recordOutboundMessage(toRecordOutboundInput(output, text));
  }

  setError(code: BoardApiErrorCode | null): void {
    this.view?.setError(code);
  }

  clear(): void {
    for (const messageId of [...this.messages.keys()]) this.removeRetryingOutboundMessage(messageId);
  }

  private fail(messageId: OutboundMessageId, failureCode: RetryingFailureCode): boolean {
    const message = this.messages.get(messageId);
    if (message === undefined) return false;
    this.messages.set(messageId, { ...message, status: "failed", failureCode });
    return true;
  }
}

/**
 * Retries and failed sends keyed by agent. Lives above the conversation page: retries keep running
 * while another agent is open, and a failure nobody was watching is still there on return. Memory only.
 */
export class OutboundSendStore {
  private readonly readAgent: (agentId: AgentId) => AgentSummary | null;
  private readonly outboxes = new Map<AgentId, AgentOutbox>();
  private readonly controllers = new Map<AgentId, OutboundSendRetryController>();
  private readonly leftAgents = new Set<AgentId>();
  private readonly listeners = new Set<() => void>();
  private openAgentId: AgentId | null = null;

  constructor(readAgent: (agentId: AgentId) => AgentSummary | null) {
    this.readAgent = readAgent;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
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
      if (this.leftAgents.has(agentId)) this.outboxOf(agentId).clear();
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

  /** An agent showed up under this id: whatever is still listed was meant for the previous one. */
  agentAppeared(agentId: AgentId): void {
    if (this.leftAgents.delete(agentId)) this.outboxOf(agentId).clear();
  }

  enqueue(input: PendingRetryMessageInput, link: OutboundSendLink): void {
    const { agentId } = input;
    let controller = this.controllers.get(agentId);
    if (controller === undefined) {
      controller = new OutboundSendRetryController({
        ...link, agentId, store: this.outboxOf(agentId), getAgent: () => this.readAgent(agentId),
      });
      this.controllers.set(agentId, controller);
    }
    controller.enqueue(input);
  }

  cancel(agentId: AgentId, messageId: OutboundMessageId): void {
    this.controllers.get(agentId)?.cancel(messageId);
  }

  recordSent(agentId: AgentId, output: SendAgentMessageOutput, text: string): void {
    this.outboxOf(agentId).recordSent(output, text);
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
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  private outboxOf(agentId: AgentId): AgentOutbox {
    const existing = this.outboxes.get(agentId);
    if (existing !== undefined) return existing;
    const created = new AgentOutbox(() => { this.notify(); });
    this.outboxes.set(agentId, created);
    return created;
  }
}
