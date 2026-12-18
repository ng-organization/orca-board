import {
  Segment5BoardEventSchema,
  type Segment5BoardEvent,
  type SubscribeEventsInput,
} from "@orca-board/contract";
import {
  classifyApiError,
  type BoardApiErrorCode,
  type BoardContractClient,
} from "../../shared/api/api-client.ts";
import {
  isDocumentHidden,
  subscribeDocumentVisibility,
} from "../../shared/api/foreground-wake.ts";
import { startAbortableReconnectLoop } from "../../shared/api/reconnect-stream.ts";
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

type StreamAttemptOutcome =
  | { readonly action: "stop"; readonly reason: "aborted" | BoardApiErrorCode }
  | {
      readonly action: "retry";
      readonly resetBackoff: boolean;
      readonly immediate: boolean;
      readonly errorCode: BoardApiErrorCode | null;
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
    }
    return { connected: true, resyncRequested: false };
  } finally {
    outerSignal.removeEventListener("abort", forwardAbort);
  }
}

async function runSingleAttempt(
  options: BoardEventStreamOptions,
  signal: AbortSignal,
  now: () => number,
): Promise<StreamAttemptOutcome> {
  const progress = { connected: false };
  try {
    const result = await consumeStreamOnce(
      options.adapter,
      options.store,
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
    };
  } catch (err: unknown) {
    if (isSignalAborted(signal)) {
      return { action: "stop", reason: "aborted" };
    }
    const code = classifyApiError(err);
    if (code === "UNAUTHORIZED") {
      options.store.clearAll();
      options.onUnauthorized();
      return { action: "stop", reason: code };
    }
    if (code === "CONTRACT_VERSION_MISMATCH") {
      options.store.setError(code);
      options.onVersionMismatch();
      return { action: "stop", reason: code };
    }
    options.store.setError(code);
    return {
      action: "retry",
      resetBackoff: progress.connected,
      immediate: false,
      errorCode: code,
    };
  }
}

function markDisconnectedState(store: BoardStore, currentNow: number): void {
  store.syncVisibility(isDocumentHidden(), currentNow);
  const sinceMs = store.getSnapshot().disconnectedSinceMs ?? currentNow;
  store.setConnectionState(resolveDisconnectedState(sinceMs, currentNow), currentNow);
}

export function startBoardEventStream(options: BoardEventStreamOptions): {
  readonly stop: () => void;
  readonly done: Promise<void>;
} {
  const initialMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  const maxMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const now = options.now ?? Date.now;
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
      const outcome = await runSingleAttempt(options, signal, now);
      if (outcome.action === "stop") {
        return { action: "stop" };
      }
      markDisconnectedState(options.store, now());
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

  const done = loop.done.finally(() => {
    unsubscribeVisibility();
  });

  return {
    stop(): void {
      unsubscribeVisibility();
      loop.stop();
    },
    done,
  };
}
