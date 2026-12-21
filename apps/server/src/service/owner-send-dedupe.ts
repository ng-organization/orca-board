import type { AgentId, OutboundMessageId, SendAgentMessageOutput } from "@orca-board/contract";
import type { AgentActionError } from "./agent-action-guards.ts";

export type OwnerSendResult =
  | { readonly ok: true; readonly output: SendAgentMessageOutput }
  | AgentActionError;

const DEFAULT_DEDUPE_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_ENTRIES = 1_000;

interface CompletedSendEntry {
  readonly agentId: AgentId;
  readonly output: SendAgentMessageOutput;
  readonly expiresAtMs: number;
}

export interface OwnerSendDedupeStoreOptions {
  readonly now?: () => Date;
  readonly ttlMs?: number;
  readonly maxEntries?: number;
}

function makeDedupeKey(agentId: AgentId, messageId: OutboundMessageId): string {
  return `${agentId}\0${messageId}`;
}

export class OwnerSendDedupeStore {
  private readonly now: () => Date;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly completed = new Map<string, CompletedSendEntry>();
  private readonly inFlight = new Map<string, Promise<OwnerSendResult>>();

  constructor(options: OwnerSendDedupeStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.ttlMs = options.ttlMs ?? DEFAULT_DEDUPE_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, entry] of this.completed) {
      if (entry.expiresAtMs <= nowMs) {
        this.completed.delete(key);
      }
    }
  }

  private storeCompleted(key: string, agentId: AgentId, output: SendAgentMessageOutput, nowMs: number): void {
    this.pruneExpired(nowMs);
    this.completed.delete(key);
    while (this.completed.size >= this.maxEntries) {
      const oldestKey = this.completed.keys().next().value;
      if (oldestKey === undefined) break;
      this.completed.delete(oldestKey);
    }
    this.completed.set(key, { agentId, output, expiresAtMs: nowMs + this.ttlMs });
  }

  run(
    agentId: AgentId,
    messageId: OutboundMessageId,
    execute: () => Promise<OwnerSendResult>,
  ): Promise<OwnerSendResult> {
    const nowMs = this.now().getTime();
    this.pruneExpired(nowMs);
    const key = makeDedupeKey(agentId, messageId);
    const cached = this.completed.get(key);
    if (cached !== undefined && cached.expiresAtMs > nowMs) {
      return Promise.resolve({ ok: true, output: cached.output });
    }
    const pending = this.inFlight.get(key);
    if (pending !== undefined) {
      return pending;
    }
    const promise = execute()
      .then((result) => {
        if (result.ok) {
          this.storeCompleted(key, agentId, result.output, this.now().getTime());
        }
        return result;
      })
      .finally(() => {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key);
        }
      });
    this.inFlight.set(key, promise);
    return promise;
  }

  deleteForAgent(agentId: AgentId): void {
    for (const [key, entry] of this.completed) {
      if (entry.agentId === agentId) {
        this.completed.delete(key);
      }
    }
  }
}
