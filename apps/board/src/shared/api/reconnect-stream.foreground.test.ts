// @vitest-environment happy-dom
import {
  AgentIdSchema,
  Segment5BoardEventSchema,
  TerminalIdSchema,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OFFLINE_STATE_THRESHOLD_MS,
  createBoardStore,
} from "../../agents/state/board-store.ts";
import {
  startBoardEventStream,
  type EventStreamAdapter,
} from "../../agents/state/event-stream.ts";
import { createConversationStore } from "../../conversation/session/conversation-store.ts";
import { startConversationEventStream } from "../../conversation/session/conversation-stream.ts";
import { startTerminalScreenStream } from "../../terminals/screen/terminal-screen-stream.ts";

type StreamKind = "board" | "conversation" | "terminal";
type WakeTrigger = "visibilitychange" | "pageshow" | "online";

interface FailingStreamHandle {
  readonly getAttempts: () => number;
  readonly stop: () => void;
  readonly done: Promise<void>;
}

const MAX_BACKOFF_STEPS_MS = [500, 1_000, 2_000, 4_000, 8_000] as const;

function failUnexpected(): never {
  throw new Error("unexpected fatal stream callback");
}

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: state === "hidden",
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

function resetDocumentVisibility(): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: false,
  });
}

function startFailingBoardStream(): FailingStreamHandle {
  const store = createBoardStore();
  let attempts = 0;
  const handle = startBoardEventStream({
    adapter: {
      subscribeEvents: () => {
        attempts += 1;
        return Promise.reject(new TypeError("Failed to fetch"));
      },
    },
    store,
    now: () => Date.now(),
    onUnauthorized: failUnexpected,
    onVersionMismatch: failUnexpected,
  });
  return { getAttempts: () => attempts, stop: handle.stop, done: handle.done };
}

function startFailingConversationStream(): FailingStreamHandle {
  const store = createConversationStore();
  let attempts = 0;
  const handle = startConversationEventStream({
    agentId: AgentIdSchema.parse("m1:t1"),
    adapter: {
      subscribeConversation: () => {
        attempts += 1;
        return Promise.reject(new TypeError("Failed to fetch"));
      },
    },
    store,
    onReloadRequired: () => Promise.resolve(),
    onUnauthorized: failUnexpected,
    onVersionMismatch: failUnexpected,
  });
  return { getAttempts: () => attempts, stop: handle.stop, done: handle.done };
}

function startFailingTerminalStream(): FailingStreamHandle {
  let attempts = 0;
  const handle = startTerminalScreenStream({
    terminalId: TerminalIdSchema.parse("m1:t1"),
    adapter: {
      watchScreen: () => {
        attempts += 1;
        return Promise.reject(new TypeError("Failed to fetch"));
      },
    },
    initialBackoffMs: 500,
    maxBackoffMs: 10_000,
    onInit: () => undefined,
    onOutput: () => undefined,
    onResize: () => undefined,
    onEnded: () => undefined,
    onReconnecting: () => undefined,
    onUnauthorized: failUnexpected,
    onVersionMismatch: failUnexpected,
  });
  return { getAttempts: () => attempts, stop: handle.stop, done: handle.done };
}

function startFailingStream(kind: StreamKind): FailingStreamHandle {
  switch (kind) {
    case "board":
      return startFailingBoardStream();
    case "conversation":
      return startFailingConversationStream();
    case "terminal":
      return startFailingTerminalStream();
  }
}

async function enterMaxBackoffWait(stream: FailingStreamHandle): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  expect(stream.getAttempts()).toBe(1);
  for (const delayMs of MAX_BACKOFF_STEPS_MS) {
    await vi.advanceTimersByTimeAsync(delayMs);
  }
  expect(stream.getAttempts()).toBe(6);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(stream.getAttempts()).toBe(6);
}

async function fireWakeEvent(
  trigger: WakeTrigger,
  getAttempts: () => number,
): Promise<number> {
  if (trigger === "visibilitychange") {
    setDocumentVisibility("hidden");
    await vi.advanceTimersByTimeAsync(1_000);
    const attemptsWhileHidden = getAttempts();
    setDocumentVisibility("visible");
    return attemptsWhileHidden;
  }
  const attemptsBefore = getAttempts();
  window.dispatchEvent(new Event(trigger));
  return attemptsBefore;
}

function createInitialBoardStream(signal: AbortSignal): {
  readonly iterable: AsyncIterable<Segment5BoardEvent>;
  readonly fail: (err: Error) => void;
} {
  let yieldedSnapshot = false;
  let queuedError: Error | null = null;
  let pendingResolve: ((res: IteratorResult<Segment5BoardEvent>) => void) | null = null;
  let pendingReject: ((err: Error) => void) | null = null;
  const snapshot = Segment5BoardEventSchema.parse({
    kind: "snapshot",
    seq: 1,
    serverTime: "2026-12-07T10:10:00.000Z",
    reason: "initial",
    projects: [],
  });
  signal.addEventListener("abort", () => {
    const resolve = pendingResolve;
    pendingResolve = null;
    pendingReject = null;
    resolve?.({ done: true, value: undefined });
  });
  return {
    iterable: {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          if (!yieldedSnapshot) {
            yieldedSnapshot = true;
            return Promise.resolve({ done: false, value: snapshot });
          }
          if (queuedError !== null) {
            const err = queuedError;
            queuedError = null;
            return Promise.reject(err);
          }
          if (signal.aborted) {
            return Promise.resolve({ done: true, value: undefined });
          }
          return new Promise<IteratorResult<Segment5BoardEvent>>((resolve, reject) => {
            pendingResolve = resolve;
            pendingReject = reject;
          });
        },
      }),
    },
    fail(err: Error): void {
      const reject = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      if (reject !== null) reject(err);
      else queuedError = err;
    },
  };
}

afterEach(() => {
  resetDocumentVisibility();
  vi.useRealTimers();
});

const STREAM_WAKE_CASES: readonly (readonly [StreamKind, WakeTrigger])[] = [
  ["board", "visibilitychange"],
  ["board", "pageshow"],
  ["board", "online"],
  ["conversation", "visibilitychange"],
  ["conversation", "pageshow"],
  ["conversation", "online"],
  ["terminal", "visibilitychange"],
  ["terminal", "pageshow"],
  ["terminal", "online"],
];

describe("foreground and online immediate reconnect across all streams", () => {
  it.each(STREAM_WAKE_CASES)(
    "interrupts 10s backoff and resets retry delay for %s stream on %s",
    async (streamKind, trigger) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-07T10:10:00.000Z"));
      const stream = startFailingStream(streamKind);
      try {
        await enterMaxBackoffWait(stream);
        const attemptsBeforeWake = await fireWakeEvent(trigger, stream.getAttempts);
        expect(attemptsBeforeWake).toBe(6);

        await vi.advanceTimersByTimeAsync(50);
        expect(stream.getAttempts()).toBe(7);

        await vi.advanceTimersByTimeAsync(550);
        expect(stream.getAttempts()).toBe(8);
      } finally {
        stream.stop();
        await vi.advanceTimersByTimeAsync(0);
        await stream.done;
      }
    },
  );
});

it("excludes background duration from the 1-minute offline threshold and only marks offline after 1 minute in foreground", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-07T10:10:00.000Z"));
  const store = createBoardStore();
  let attempt = 0;
  const activeStream: { current: ReturnType<typeof createInitialBoardStream> | null } = {
    current: null,
  };
  const adapter: EventStreamAdapter = {
    subscribeEvents: (...args) => {
      attempt += 1;
      if (attempt === 1) {
        activeStream.current = createInitialBoardStream(args[1].signal);
        return Promise.resolve(activeStream.current.iterable);
      }
      return Promise.reject(new TypeError("Failed to fetch"));
    },
  };
  const handle = startBoardEventStream({
    adapter,
    store,
    now: () => Date.now(),
    onUnauthorized: failUnexpected,
    onVersionMismatch: failUnexpected,
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().connectionState).toBe("connected");

    setDocumentVisibility("hidden");
    activeStream.current?.fail(new TypeError("Failed to fetch"));
    await vi.advanceTimersByTimeAsync(2 * OFFLINE_STATE_THRESHOLD_MS);

    setDocumentVisibility("visible");
    await vi.advanceTimersByTimeAsync(50);
    expect(store.getSnapshot().connectionState).toBe("reconnecting");

    await vi.advanceTimersByTimeAsync(OFFLINE_STATE_THRESHOLD_MS - 10_000);
    expect(store.getSnapshot().connectionState).toBe("reconnecting");

    await vi.advanceTimersByTimeAsync(20_000);
    expect(store.getSnapshot().connectionState).toBe("offline");
  } finally {
    handle.stop();
    await vi.advanceTimersByTimeAsync(0);
    await handle.done;
  }
});
