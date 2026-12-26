import {
  Segment5BoardEventSchema,
  type Segment5BoardEvent,
  type SubscribeEventsInput,
} from "@orca-board/contract";
import {
  classifyApiError,
  extractInternalErrorDetail,
  type BoardApiErrorCode,
  type BoardContractClient,
} from "../../shared/api/api-client.ts";
import {
  isDocumentHidden,
  subscribeDocumentVisibility,
} from "../../shared/api/foreground-wake.ts";
import { startAbortableReconnectLoop } from "../../shared/api/reconnect-stream.ts";
import {
  createHostReachabilityProbe,
  type HostReachabilityProbe,
} from "../../shared/shell/host-reachability.ts";
import { resolveDisconnectedState, type BoardStore } from "./board-store.ts";

export interface EventStreamAdapter {
  subscribeEvents(
    input: SubscribeEventsInput,
    options: { readonly signal: AbortSignal; readonly lastEventId?: string },
  ): Promise<AsyncIterable<Segment5BoardEvent>>;
}

export interface BoardEventStreamOptions {
  readonly adapter: EventStreamAdapter;
  readonly store: BoardStore;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly fetchHealth?: ((init: RequestInit) => Promise<Response>) | undefined;
  readonly now?: () => number;
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly waitForReconnect?: (
    delayMs: number,
    signal: AbortSignal,
  ) => Promise<void>;
}

const DEFAULT_INITIAL_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 10_000;

const inboxChangedListeners = new Set<() => void>();

export function subscribeInboxChanged(listener: () => void): () => void {
  inboxChangedListeners.add(listener);
  return () => {
    inboxChangedListeners.delete(listener);
  };
}

function notifyInboxChanged(): void {
  for (const listener of inboxChangedListeners) {
    listener();
  }
}

const NOOP_REACHABILITY_PROBE: HostReachabilityProbe = {
  start: () => undefined,
  cancel: () => undefined,
};

interface DisconnectProbeTracker {
  probeIfNeeded(onVerdict: (verdict: "unreachable" | "reachable") => void): void;
  reset(): void;
}

function createDisconnectProbeTracker(
  probe: HostReachabilityProbe,
): DisconnectProbeTracker {
  let hasProbed = false;
  let generation = 0;
  return {
    probeIfNeeded(onVerdict) {
      if (hasProbed) return;
      hasProbed = true;
      const currentGeneration = generation;
      probe.start((verdict) => {
        if (currentGeneration !== generation) return;
        if (verdict === "unreachable" || verdict === "reachable") {
          onVerdict(verdict);
        }
      });
    },
    reset() {
      generation += 1;
      hasProbed = false;
      probe.cancel();
    },
  };
}

type StreamAttemptOutcome =
  | { readonly action: "stop"; readonly reason: "aborted" | BoardApiErrorCode }
  | {
      readonly action: "retry";
      readonly resetBackoff: boolean;
      readonly immediate: boolean;
      readonly errorCode: BoardApiErrorCode | null;
      readonly isNetworkFailure: boolean;
    };

export function createOrpcEventStreamAdapter(
  client: BoardContractClient,
): EventStreamAdapter {
  return {
    subscribeEvents(input, options) {
      return client.events.subscribe(input, {
        signal: options.signal,
        context:
          options.lastEventId !== undefined
            ? { lastEventId: options.lastEventId }
            : {},
      });
    },
  };
}

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

interface ConsumeStreamResult {
  readonly connected: boolean;
  readonly resyncRequested: boolean;
}

async function consumeStreamOnce(
  adapter: EventStreamAdapter,
  store: BoardStore,
  probeTracker: DisconnectProbeTracker,
  outerSignal: AbortSignal,
  now: () => number,
  progress: { connected: boolean },
): Promise<ConsumeStreamResult> {
  const attemptController = new AbortController();
  const forwardAbort = (): void => {
    attemptController.abort();
  };
  outerSignal.addEventListener("abort", forwardAbort, { once: true });
  try {
    const afterSeq = store.getSnapshot().lastAppliedDurableSeq;
    const input: SubscribeEventsInput = afterSeq !== null ? { afterSeq } : {};
    const stream = await adapter.subscribeEvents(input, {
      signal: attemptController.signal,
      ...(afterSeq !== null ? { lastEventId: String(afterSeq) } : {}),
    });
    if (isSignalAborted(outerSignal)) {
      return { connected: false, resyncRequested: false };
    }
    progress.connected = true;
    probeTracker.reset();
    store.setConnectionState("connected", now());
    for await (const rawEvent of stream) {
      if (isSignalAborted(outerSignal)) {
        return { connected: true, resyncRequested: false };
      }
      const parsed = Segment5BoardEventSchema.parse(rawEvent);
      const status = store.applyEvent(parsed, now());
      if (status === "resync_required") {
        store.resetCursorForResync();
        attemptController.abort();
        return { connected: true, resyncRequested: true };
      }
      if (parsed.kind === "inbox_changed") {
        notifyInboxChanged();
      }
    }
    return { connected: true, resyncRequested: false };
  } finally {
    outerSignal.removeEventListener("abort", forwardAbort);
  }
}

async function runSingleAttempt(
  options: BoardEventStreamOptions,
  probeTracker: DisconnectProbeTracker,
  signal: AbortSignal,
  now: () => number,
): Promise<StreamAttemptOutcome> {
  const progress = { connected: false };
  try {
    const result = await consumeStreamOnce(
      options.adapter,
      options.store,
      probeTracker,
      signal,
      now,
      progress,
    );
    if (isSignalAborted(signal)) {
      return { action: "stop", reason: "aborted" };
    }
    return {
      action: "retry",
      resetBackoff: result.connected && !result.resyncRequested,
      immediate: result.resyncRequested,
      errorCode: null,
      isNetworkFailure: false,
    };
  } catch (err: unknown) {
    if (isSignalAborted(signal)) {
      return { action: "stop", reason: "aborted" };
    }
    const code = classifyApiError(err);
    if (code === "UNAUTHORIZED") {
      probeTracker.reset();
      options.store.clearAll();
      options.onUnauthorized();
      return { action: "stop", reason: code };
    }
    if (code === "CONTRACT_VERSION_MISMATCH") {
      probeTracker.reset();
      options.store.setHostUnreachable(false);
      options.store.setError(code, extractInternalErrorDetail(err));
      options.onVersionMismatch();
      return { action: "stop", reason: code };
    }
    options.store.setError(code, extractInternalErrorDetail(err));
    return {
      action: "retry",
      resetBackoff: progress.connected,
      immediate: false,
      errorCode: code,
      isNetworkFailure: code === "NETWORK_ERROR",
    };
  }
}

function markDisconnectedState(store: BoardStore, currentNow: number): void {
  const hidden = isDocumentHidden();
  store.syncVisibility(hidden, currentNow);
  const snap = store.getSnapshot();
  if (hidden && (snap.connectionState === "reconnecting" || snap.connectionState === "offline")) {
    return;
  }
  const sinceMs = snap.disconnectedSinceMs ?? currentNow;
  store.setConnectionState(resolveDisconnectedState(sinceMs, currentNow), currentNow);
}

function syncDisconnectedReachability(
  store: BoardStore,
  probeTracker: DisconnectProbeTracker,
  isNetworkFailure: boolean,
): void {
  if (!isNetworkFailure) {
    probeTracker.reset();
    store.setHostUnreachable(false);
    return;
  }
  probeTracker.probeIfNeeded((verdict) => {
    store.setHostUnreachable(verdict === "unreachable");
  });
}

export function startBoardEventStream(options: BoardEventStreamOptions): {
  readonly stop: () => void;
  readonly done: Promise<void>;
} {
  const initialMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  const maxMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const now = options.now ?? Date.now;
  const reachabilityProbe =
    options.fetchHealth !== undefined
      ? createHostReachabilityProbe({ fetchHealth: options.fetchHealth })
      : NOOP_REACHABILITY_PROBE;
  const probeTracker = createDisconnectProbeTracker(reachabilityProbe);
  options.store.syncVisibility(isDocumentHidden(), now());
  const unsubscribeVisibility = subscribeDocumentVisibility((hidden) => {
    options.store.syncVisibility(hidden, now());
  });
  let hasAttempted = false;

  const loop = startAbortableReconnectLoop({
    runAttempt: async (signal) => {
      if (!hasAttempted) {
        hasAttempted = true;
        options.store.setConnectionState("connecting", now());
      } else {
        markDisconnectedState(options.store, now());
      }
      const outcome = await runSingleAttempt(options, probeTracker, signal, now);
      if (outcome.action === "stop") {
        probeTracker.reset();
        return { action: "stop" };
      }
      markDisconnectedState(options.store, now());
      syncDisconnectedReachability(options.store, probeTracker, outcome.isNetworkFailure);
      return {
        action: "retry",
        resetBackoff: outcome.resetBackoff,
        immediate: outcome.immediate,
      };
    },
    initialBackoffMs: initialMs,
    maxBackoffMs: maxMs,
    ...(options.waitForReconnect !== undefined
      ? { waitForReconnect: options.waitForReconnect }
      : {}),
  });

  const cleanup = (): void => {
    probeTracker.reset();
    unsubscribeVisibility();
  };

  const done = loop.done.finally(cleanup);

  return {
    stop(): void {
      cleanup();
      loop.stop();
    },
    done,
  };
}
