import type {
  AgentId,
  GetConversationOutput,
} from "@orca-board/contract";
import {
  classifyApiError,
  type BoardApiClientBundle,
} from "../../shared/api/api-client.ts";
import { createConversationStore, type ConversationStore } from "./conversation-store.ts";
import type { ConversationStoreSnapshot } from "./conversation-store-state.ts";
import type { ConversationSyncReason } from "./conversation-stream.ts";

const DEFAULT_CONVERSATION_CACHE_MAX_ENTRIES = 32;

export interface ConversationPageCache {
  getGeneration(): number;
  get(agentId: AgentId): GetConversationOutput | undefined;
  set(
    agentId: AgentId,
    page: GetConversationOutput,
    expectedGeneration?: number,
  ): void;
  updateFromSnapshot(
    agentId: AgentId,
    snapshot: ConversationStoreSnapshot,
    maxBlocks: number,
    expectedGeneration?: number,
  ): void;
  delete(agentId: AgentId): void;
  clear(): void;
  size(): number;
}

function projectSnapshotToCachedPage(
  existing: GetConversationOutput,
  snapshot: ConversationStoreSnapshot,
  maxBlocks: number,
): GetConversationOutput | null {
  if (
    !snapshot.isCurrentSession ||
    snapshot.refreshingCached ||
    snapshot.mode !== "conversation" ||
    snapshot.sessionId === null ||
    snapshot.conversationSeq === null
  ) {
    return null;
  }
  if (snapshot.conversationSeq <= existing.conversationSeq) {
    return null;
  }
  const sameSessionBlocks = snapshot.blocks.filter(
    (block) => block.sessionId === snapshot.sessionId,
  );
  const truncated = sameSessionBlocks.length > maxBlocks;
  const blocks = truncated
    ? sameSessionBlocks.slice(sameSessionBlocks.length - maxBlocks)
    : sameSessionBlocks;
  const sameSessionAsCached =
    existing.mode === "conversation" && existing.sessionId === snapshot.sessionId;
  const preserveCursor = !truncated && sameSessionAsCached;
  const hasMoreOlder = preserveCursor && snapshot.hasMoreOlder && snapshot.olderCursor !== null;
  return {
    agentId: existing.agentId,
    serverTime: existing.serverTime,
    conversationSeq: snapshot.conversationSeq,
    hasPreviousSessions: snapshot.hasPreviousSessions,
    ...(snapshot.telemetry !== null ? { telemetry: snapshot.telemetry } : {}),
    mode: "conversation",
    sessionId: snapshot.sessionId,
    isCurrentSession: true,
    blocks,
    ...(snapshot.queuedMessages.length > 0 ? { queuedMessages: [...snapshot.queuedMessages] } : {}),
    ...(snapshot.possiblyOutdated !== null ? { possiblyOutdated: snapshot.possiblyOutdated } : {}),
    olderCursor: hasMoreOlder ? snapshot.olderCursor : null,
    hasMoreOlder,
  };
}

class ConversationPageCacheImpl implements ConversationPageCache {
  private readonly entries = new Map<AgentId, GetConversationOutput>();
  private readonly maxEntries: number;
  private generation = 0;

  constructor(maxEntries: number) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  getGeneration(): number {
    return this.generation;
  }

  get(agentId: AgentId): GetConversationOutput | undefined {
    const existing = this.entries.get(agentId);
    if (existing === undefined) return undefined;
    this.entries.delete(agentId);
    this.entries.set(agentId, existing);
    return existing;
  }

  set(
    agentId: AgentId,
    page: GetConversationOutput,
    expectedGeneration?: number,
  ): void {
    if (expectedGeneration !== undefined && expectedGeneration !== this.generation) {
      return;
    }
    if (!page.isCurrentSession) return;
    this.writeLru(agentId, page);
  }

  updateFromSnapshot(
    agentId: AgentId,
    snapshot: ConversationStoreSnapshot,
    maxBlocks: number,
    expectedGeneration?: number,
  ): void {
    if (expectedGeneration !== undefined && expectedGeneration !== this.generation) {
      return;
    }
    const existing = this.entries.get(agentId);
    if (existing === undefined) return;
    const updated = projectSnapshotToCachedPage(existing, snapshot, maxBlocks);
    if (updated === null) return;
    this.writeLru(agentId, updated);
  }

  delete(agentId: AgentId): void {
    this.entries.delete(agentId);
  }

  clear(): void {
    this.entries.clear();
    this.generation += 1;
  }

  size(): number {
    return this.entries.size;
  }

  private writeLru(agentId: AgentId, page: GetConversationOutput): void {
    this.entries.delete(agentId);
    this.entries.set(agentId, page);
    if (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
  }
}

export function createConversationPageCache(
  maxEntries: number = DEFAULT_CONVERSATION_CACHE_MAX_ENTRIES,
): ConversationPageCache {
  return new ConversationPageCacheImpl(maxEntries);
}

export function createHydratedConversationStore(
  agentId: AgentId,
  conversationCache: ConversationPageCache | undefined,
): ConversationStore {
  const store = createConversationStore();
  const cached = conversationCache?.get(agentId);
  if (cached !== undefined) store.applyCachedPage(cached);
  return store;
}

export function hydrateOrResetCurrentConversation(
  agentId: AgentId,
  store: ConversationStore,
  conversationCache: ConversationPageCache | undefined,
): void {
  const cached = conversationCache?.get(agentId);
  if (cached === undefined) {
    store.reset();
    return;
  }
  const snap = store.getSnapshot();
  if (!snap.refreshingCached || !snap.isCurrentSession || snap.sessionId !== cached.sessionId) {
    store.applyCachedPage(cached);
  }
}

export async function reloadCurrentConversationPage(params: {
  readonly agentId: AgentId;
  readonly limit: number;
  readonly reason: ConversationSyncReason;
  readonly apiBundle: BoardApiClientBundle;
  readonly store: ConversationStore;
  readonly conversationCache: ConversationPageCache | undefined;
  readonly cacheGeneration: number | undefined;
  readonly outerSignal: AbortSignal;
  readonly reqSignal: AbortSignal;
}): Promise<void> {
  try {
    const page = await params.apiBundle.client.conversations.get(
      { agentId: params.agentId, limit: params.limit },
      { signal: params.reqSignal },
    );
    if (params.outerSignal.aborted || params.reqSignal.aborted) return;
    params.conversationCache?.set(params.agentId, page, params.cacheGeneration);
    if (params.reason === "reconnect" || params.reason === "resync") {
      params.store.applyResyncedPage(page);
    } else {
      params.store.applyInitialPage(page);
    }
  } catch (err: unknown) {
    const code = classifyApiError(err);
    if (!params.outerSignal.aborted && !params.reqSignal.aborted && code === "AGENT_NOT_FOUND") {
      params.conversationCache?.delete(params.agentId);
    }
    throw err;
  }
}
