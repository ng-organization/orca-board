import {
  ConversationEventSchema,
  type AgentId,
  type ConversationEvent,
  type ConversationResetReason,
  type SubscribeConversationInput,
} from "@orca-board/contract";
import {
  classifyApiError,
  extractInternalErrorDetail,
  type BoardApiErrorCode,
  type BoardContractClient,
} from "../../shared/api/api-client.ts";
import type { ConversationStore } from "./conversation-store.ts";
import {
  startAbortableReconnectLoop,
  type ReconnectLoopOutcome,
} from "../../shared/api/reconnect-stream.ts";

export type ConversationSyncReason =
  | "initial"
  | "reconnect"
  | ConversationResetReason;

export interface ConversationStreamAdapter {
  subscribeConversation(
    input: SubscribeConversationInput,
    options: { readonly signal: AbortSignal; readonly lastEventId?: string },
  ): Promise<AsyncIterable<ConversationEvent>>;
}

export interface ConversationEventStreamOptions {
  readonly agentId: AgentId;
  readonly adapter: ConversationStreamAdapter;
  readonly store: ConversationStore;
  readonly onReloadRequired: (
    reason: ConversationSyncReason,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly waitForReconnect?: (
    delayMs: number,
    signal: AbortSignal,
  ) => Promise<void>;
}

const DEFAULT_INITIAL_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 10_000;

type SyncAbortReason =
  | "unauthorized"
  | "version_mismatch"
  | "agent_not_found"
  | "error"
  | null;

type AttemptOutcome = ReconnectLoopOutcome;

interface StreamSyncCoordinator {
  readonly startSync: (reason: ConversationSyncReason) => void;
  readonly handleEvent: (event: ConversationEvent) => void;
  readonly waitSettled: () => Promise<SyncAbortReason>;
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

export function createOrpcConversationStreamAdapter(
  client: BoardContractClient,
): ConversationStreamAdapter {
  return {
    subscribeConversation(input, options) {
      return client.conversations.subscribe(input, {
        signal: options.signal,
        context:
          options.lastEventId !== undefined
            ? { lastEventId: options.lastEventId }
            : {},
      });
    },
  };
}

function mergeSyncReasons(
  current: ConversationSyncReason | null,
  incoming: ConversationSyncReason,
): ConversationSyncReason {
  if (incoming === "file_rotated" || incoming === "fallback_to_terminal") {
    return incoming;
  }
  return current ?? incoming;
}

interface DrainBufferResult {
  readonly followUp: ConversationSyncReason | null;
  readonly bridgedInitialSnapshot: boolean;
}

function resolveResetFollowUp(
  ev: Extract<ConversationEvent, { readonly kind: "conversation_reset" }>,
  store: ConversationStore,
): ConversationSyncReason | null {
  const curSeq = store.getSnapshot().conversationSeq;
  return ev.reason !== "resync" || curSeq === null || ev.seq > curSeq ? ev.reason : null;
}

function drainBufferedEvents(
  buffered: ConversationEvent[],
  store: ConversationStore,
): DrainBufferResult {
  const pageSeq = store.getSnapshot().conversationSeq;
  let followUp: ConversationSyncReason | null = null;
  let sawReset = false;
  let sawGap = false;
  let sawAtOrBeforePage = false;
  let appliedCount = 0;
  while (buffered.length > 0) {
    const ev = buffered.shift();
    if (ev === undefined) break;
    if (ev.kind === "conversation_reset") {
      sawReset = true;
      const reason = resolveResetFollowUp(ev, store);
      if (reason !== null) followUp = mergeSyncReasons(followUp, reason);
      continue;
    }
    if (pageSeq !== null && ev.seq <= pageSeq) sawAtOrBeforePage = true;
    const status = store.applyEvent(ev);
    if (status === "applied") appliedCount += 1;
    else if (status === "reload_required") {
      sawGap = true;
      followUp = mergeSyncReasons(followUp, "resync");
      break;
    }
  }
  const bridgedInitialSnapshot =
    pageSeq !== null && pageSeq > 0 && !sawReset && !sawGap && sawAtOrBeforePage && appliedCount > 0;
  return { followUp, bridgedInitialSnapshot };
}

function classifySyncFailure(
  err: unknown,
  outerSignal: AbortSignal,
  store: ConversationStore,
): SyncAbortReason {
  if (isAborted(outerSignal)) return null;
  const code = classifyApiError(err);
  if (code === "UNAUTHORIZED") return "unauthorized";
  if (code === "CONTRACT_VERSION_MISMATCH") return "version_mismatch";
  store.setError(code, extractInternalErrorDetail(err));
  return code === "AGENT_NOT_FOUND" ? "agent_not_found" : "error";
}

async function runOneReloadStep(
  options: ConversationEventStreamOptions,
  reason: ConversationSyncReason,
  outerSignal: AbortSignal,
  attemptSignal: AbortSignal,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly abortReason: SyncAbortReason }> {
  try {
    await options.onReloadRequired(reason, attemptSignal);
    return { ok: true };
  } catch (err: unknown) {
    if (isAborted(outerSignal) || isAborted(attemptSignal)) return { ok: true };
    return {
      ok: false,
      abortReason: classifySyncFailure(err, outerSignal, options.store),
    };
  }
}

function resolveNextSyncReason(
  completedReason: ConversationSyncReason,
  queuedReason: ConversationSyncReason | null,
  drained: DrainBufferResult,
): ConversationSyncReason | null {
  const skipRedundantResync =
    completedReason === "initial" &&
    queuedReason === "resync" &&
    drained.followUp === null &&
    drained.bridgedInitialSnapshot;
  if (skipRedundantResync || queuedReason === null) return drained.followUp;
  return mergeSyncReasons(drained.followUp, queuedReason);
}

function createStreamSyncCoordinator(
  options: ConversationEventStreamOptions,
  outerSignal: AbortSignal,
  attemptController: AbortController,
): StreamSyncCoordinator {
  let inFlight: Promise<void> | null = null;
  let queuedReason: ConversationSyncReason | null = null;
  let abortReason: SyncAbortReason = null;
  const buffered: ConversationEvent[] = [];

  const runLoop = async (firstReason: ConversationSyncReason): Promise<void> => {
    let nextReason: ConversationSyncReason | null = firstReason;
    try {
      while (nextReason !== null && !isAborted(outerSignal) && !isAborted(attemptController.signal)) {
        const step = await runOneReloadStep(options, nextReason, outerSignal, attemptController.signal);
        if (!step.ok) {
          abortReason = step.abortReason;
          attemptController.abort();
          return;
        }
        if (isAborted(outerSignal) || isAborted(attemptController.signal)) return;
        const drained = drainBufferedEvents(buffered, options.store);
        nextReason = resolveNextSyncReason(nextReason, queuedReason, drained);
        queuedReason = null;
      }
    } finally {
      inFlight = null;
    }
  };

  const startSync = (reason: ConversationSyncReason): void => {
    if (isAborted(outerSignal) || isAborted(attemptController.signal)) return;
    if (inFlight !== null) {
      queuedReason = mergeSyncReasons(queuedReason, reason);
      return;
    }
    inFlight = runLoop(reason);
  };

  return {
    startSync,
    handleEvent: (event) => {
      if (inFlight !== null) { buffered.push(event); return; }
      if (options.store.applyEvent(event) === "reload_required") {
        startSync(event.kind === "conversation_reset" ? event.reason : "resync");
      }
    },
    waitSettled: async (): Promise<SyncAbortReason> => {
      if (inFlight !== null) await inFlight;
      return abortReason;
    },
  };
}

function resolveSyncAbortOutcome(
  options: ConversationEventStreamOptions,
  abortReason: SyncAbortReason,
): AttemptOutcome {
  if (abortReason === "unauthorized") { options.onUnauthorized(); return { action: "stop" }; }
  if (abortReason === "version_mismatch") { options.onVersionMismatch(); return { action: "stop" }; }
  if (abortReason === "agent_not_found") return { action: "stop" };
  return { action: "retry", resetBackoff: abortReason !== "error" };
}

async function consumeConversationStreamOnce(
  options: ConversationEventStreamOptions,
  outerSignal: AbortSignal,
  isReconnect: boolean,
  progress: { connected: boolean },
): Promise<SyncAbortReason> {
  const attemptController = new AbortController();
  const forwardAbort = (): void => { attemptController.abort(); };
  outerSignal.addEventListener("abort", forwardAbort, { once: true });
  const coordinator = createStreamSyncCoordinator(options, outerSignal, attemptController);
  try {
    const afterSeq = options.store.getSnapshot().conversationSeq;
    const input: SubscribeConversationInput =
      afterSeq !== null ? { agentId: options.agentId, afterSeq } : { agentId: options.agentId };
    const streamPromise = options.adapter.subscribeConversation(input, {
      signal: attemptController.signal,
      ...(afterSeq !== null ? { lastEventId: String(afterSeq) } : {}),
    });
    if (!isReconnect) coordinator.startSync("initial");
    const stream = await streamPromise;
    if (isAborted(outerSignal) || isAborted(attemptController.signal)) {
      return await coordinator.waitSettled();
    }
    progress.connected = true;
    coordinator.startSync(isReconnect ? "reconnect" : "resync");
    for await (const rawEvent of stream) {
      if (isAborted(outerSignal) || isAborted(attemptController.signal)) break;
      coordinator.handleEvent(ConversationEventSchema.parse(rawEvent));
    }
    return await coordinator.waitSettled();
  } catch (err: unknown) {
    attemptController.abort();
    const abortReason = await coordinator.waitSettled();
    if (abortReason !== null) return abortReason;
    throw err;
  } finally {
    outerSignal.removeEventListener("abort", forwardAbort);
  }
}

async function runConversationAttempt(
  options: ConversationEventStreamOptions,
  signal: AbortSignal,
  isReconnect: boolean,
): Promise<AttemptOutcome> {
  const progress = { connected: false };
  try {
    const abortReason = await consumeConversationStreamOnce(options, signal, isReconnect, progress);
    if (isAborted(signal)) return { action: "stop" };
    return resolveSyncAbortOutcome(options, abortReason);
  } catch (err: unknown) {
    if (isAborted(signal)) return { action: "stop" };
    const code: BoardApiErrorCode = classifyApiError(err);
    if (code === "UNAUTHORIZED") { options.onUnauthorized(); return { action: "stop" }; }
    if (code === "CONTRACT_VERSION_MISMATCH") { options.onVersionMismatch(); return { action: "stop" }; }
    options.store.setError(code, extractInternalErrorDetail(err));
    return code === "AGENT_NOT_FOUND" ? { action: "stop" } : { action: "retry", resetBackoff: progress.connected };
  }
}

export function startConversationEventStream(
  options: ConversationEventStreamOptions,
): { readonly stop: () => void; readonly done: Promise<void> } {
  return startAbortableReconnectLoop({
    runAttempt: (signal, isReconnect) => runConversationAttempt(options, signal, isReconnect),
    initialBackoffMs: options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS,
    maxBackoffMs: options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
    ...(options.waitForReconnect !== undefined ? { waitForReconnect: options.waitForReconnect } : {}),
  });
}
