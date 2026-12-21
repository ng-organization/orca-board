import {
  AgentIdSchema,
  ConversationEventSchema,
  GetConversationOutputSchema,
  type ConversationEvent,
} from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { expect, it } from "vitest";
import { createConversationStore, type ConversationStore } from "./conversation-store.ts";
import { startConversationEventStream } from "./conversation-stream.ts";

function createDeferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolveFn = (): void => undefined;
  const promise = new Promise<void>((resolve) => { resolveFn = resolve; });
  return { promise, resolve: () => { resolveFn(); } };
}

function waitStoreCondition(store: ConversationStore, predicate: () => boolean): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const unsub = store.subscribe(() => {
      if (predicate()) { unsub(); resolve(); }
    });
  });
}

function createControllableStream() {
  const queue: ConversationEvent[] = [];
  let ended = false;
  let wake: (() => void) | null = null;
  let idleWaiters: Array<() => void> = [];
  const notify = (): void => { const fn = wake; wake = null; fn?.(); };
  const flushIdle = (): void => {
    if (queue.length > 0 || wake === null) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const fn of waiters) fn();
  };
  return {
    iterable: {
      [Symbol.asyncIterator](): AsyncIterator<ConversationEvent> {
        return {
          async next(): Promise<IteratorResult<ConversationEvent>> {
            while (queue.length === 0 && !ended) {
              await new Promise<void>((resolve) => {
                wake = resolve;
                flushIdle();
              });
            }
            const nextItem = queue.shift();
            return nextItem !== undefined ? { done: false, value: nextItem } : { done: true, value: undefined };
          },
        };
      },
    },
    push(event: ConversationEvent): void { queue.push(event); notify(); },
    waitDrained(): Promise<void> {
      if (queue.length === 0 && wake !== null) return Promise.resolve();
      return new Promise<void>((resolve) => { idleWaiters.push(resolve); });
    },
    end(): void { ended = true; notify(); },
  };
}

function makePage(seq: number, entries: readonly (readonly [string, string])[]) {
  return GetConversationOutputSchema.parse({
    agentId: "m1:t1", serverTime: "2026-12-20T10:00:00.000Z", conversationSeq: seq,
    hasPreviousSessions: false, mode: "conversation", sessionId: "sess-1", isCurrentSession: true,
    blocks: entries.map(([id, text]) => ({
      id, sessionId: "sess-1", timestamp: "2026-12-20T10:00:00.000Z",
      kind: "assistant_reply", text, isError: false, truncated: false, outputId: null,
    })),
    olderCursor: null, hasMoreOlder: false,
  });
}

function makeAppendEvent(seq: number, id: string, text: string): ConversationEvent {
  return ConversationEventSchema.parse({
    kind: "conversation_blocks_appended", seq, serverTime: "2026-12-20T10:00:06.000Z",
    agentId: "m1:t1", sessionId: "sess-1",
    blocks: [{ id, sessionId: "sess-1", timestamp: "2026-12-20T10:00:06.000Z", kind: "assistant_reply", text, isError: false, truncated: false, outputId: null }],
  });
}

function replyTexts(store: ConversationStore): readonly string[] {
  return store.getSnapshot().blocks.map((b) => (b.kind === "assistant_reply" ? b.text : ""));
}

it("starts initial reload immediately without waiting for subscribeConversation, then resyncs when SSE connects later", async () => {
  const store = createConversationStore();
  const subscribeGate = createDeferred();
  const stream = createControllableStream();
  const reloadReasons: string[] = [];
  const resyncDone = createDeferred();

  const handle = startConversationEventStream({
    agentId: AgentIdSchema.parse("m1:t1"),
    adapter: { subscribeConversation: async () => { await subscribeGate.promise; return stream.iterable; } },
    store,
    onReloadRequired: (reason) => {
      reloadReasons.push(reason);
      if (reason === "initial") {
        store.applyInitialPage(makePage(3, [["b-1", "first-screen"]]));
      } else {
        store.applyResyncedPage(makePage(4, [["b-1", "first-screen"], ["b-2", "missed-during-handshake"]]));
        resyncDone.resolve();
      }
      return Promise.resolve();
    },
    onUnauthorized: () => { throw new Error("unexpected unauthorized"); },
    onVersionMismatch: () => { throw new Error("unexpected version mismatch"); },
    waitForReconnect: () => Promise.reject(new Error("unexpected reconnect backoff")),
  });

  await waitStoreCondition(store, () => store.getSnapshot().conversationSeq === 3);
  expect(reloadReasons).toEqual(["initial"]);

  subscribeGate.resolve();
  await resyncDone.promise;
  stream.push(makeAppendEvent(5, "b-5", "live-after-resync"));
  await waitStoreCondition(store, () => store.getSnapshot().conversationSeq === 5);
  handle.stop();
  stream.end();
  await handle.done;

  expect(reloadReasons).toEqual(["initial", "resync"]);
  expect(replyTexts(store)).toEqual(["first-screen", "missed-during-handshake", "live-after-resync"]);
});

it("still runs a follow-up resync after SSE connects before initial GET settles even when seq 0->1 is contiguous, filling blocks written between GET and tail init", async () => {
  const store = createConversationStore();
  const stream = createControllableStream();
  const initialStarted = createDeferred();
  const initialGate = createDeferred();
  const resyncDone = createDeferred();
  const reloadReasons: string[] = [];

  const handle = startConversationEventStream({
    agentId: AgentIdSchema.parse("m1:t1"),
    adapter: { subscribeConversation: () => Promise.resolve(stream.iterable) },
    store,
    onReloadRequired: async (reason) => {
      reloadReasons.push(reason);
      if (reason === "initial") {
        initialStarted.resolve();
        await initialGate.promise;
        store.applyInitialPage(makePage(0, [["b-1", "at-offset-X"]]));
      } else {
        store.applyResyncedPage(makePage(1, [["b-1", "at-offset-X"], ["b-2", "missed-X-to-Y"], ["b-3", "at-offset-Y"]]));
        resyncDone.resolve();
      }
    },
    onUnauthorized: () => { throw new Error("unexpected unauthorized"); },
    onVersionMismatch: () => { throw new Error("unexpected version mismatch"); },
    waitForReconnect: () => Promise.reject(new Error("unexpected reconnect backoff")),
  });

  await initialStarted.promise;
  stream.push(makeAppendEvent(1, "b-3", "at-offset-Y"));
  await stream.waitDrained();
  initialGate.resolve();
  await resyncDone.promise;
  stream.push(makeAppendEvent(2, "b-4", "next-live-event"));
  await waitStoreCondition(store, () => store.getSnapshot().conversationSeq === 2);
  handle.stop();
  stream.end();
  await handle.done;

  expect(reloadReasons).toEqual(["initial", "resync"]);
  expect(replyTexts(store)).toEqual(["at-offset-X", "missed-X-to-Y", "at-offset-Y", "next-live-event"]);
});

it("triggers resync automatically when buffered SSE frames have a sequence gap after initial page arrives", async () => {
  const store = createConversationStore();
  const stream = createControllableStream();
  const initialGate = createDeferred();
  const initialStarted = createDeferred();
  const resyncDone = createDeferred();
  const reloadReasons: string[] = [];

  const handle = startConversationEventStream({
    agentId: AgentIdSchema.parse("m1:t1"),
    adapter: { subscribeConversation: () => Promise.resolve(stream.iterable) },
    store,
    onReloadRequired: async (reason) => {
      reloadReasons.push(reason);
      if (reason === "initial") {
        initialStarted.resolve();
        await initialGate.promise;
        store.applyInitialPage(makePage(3, [["b-1", "m1"], ["b-2", "m2"]]));
      } else {
        store.applyResyncedPage(makePage(5, [["b-1", "m1"], ["b-2", "m2"], ["b-4", "m4-gap-filled"], ["b-5", "m5-gap-filled"]]));
        resyncDone.resolve();
      }
    },
    onUnauthorized: () => { throw new Error("unexpected unauthorized"); },
    onVersionMismatch: () => { throw new Error("unexpected version mismatch"); },
    waitForReconnect: () => Promise.reject(new Error("unexpected reconnect backoff")),
  });

  await initialStarted.promise;
  stream.push(makeAppendEvent(5, "b-5", "seq-5-with-gap"));
  await stream.waitDrained();
  initialGate.resolve();
  await resyncDone.promise;
  handle.stop();
  stream.end();
  await handle.done;

  expect(reloadReasons).toEqual(["initial", "resync"]);
  expect(replyTexts(store)).toEqual(["m1", "m2", "m4-gap-filled", "m5-gap-filled"]);
});

it("aborts a pending subscribeConversation and stops immediately when parallel initial reload returns 401", async () => {
  const store = createConversationStore();
  let subscribeAborted = false;
  let unauthorizedCount = 0;

  const handle = startConversationEventStream({
    agentId: AgentIdSchema.parse("m1:t1"),
    adapter: {
      subscribeConversation: (...[, options]) =>
        new Promise((...[, reject]) => {
          options.signal.addEventListener("abort", () => {
            subscribeAborted = true;
            reject(new DOMException("aborted", "AbortError"));
          }, { once: true });
        }),
    },
    store,
    onReloadRequired: () => Promise.reject(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" })),
    onUnauthorized: () => { unauthorizedCount += 1; },
    onVersionMismatch: () => { throw new Error("unexpected version mismatch"); },
    waitForReconnect: () => Promise.reject(new Error("unexpected reconnect backoff")),
  });

  await handle.done;
  expect(subscribeAborted).toBe(true);
  expect(unauthorizedCount).toBe(1);
});

it("recovers live seq 1..2 after reconnect when server tail recycled and sent conversation_reset(resync, seq 0)", async () => {
  const store = createConversationStore();
  const s1 = createControllableStream();
  const s2 = createControllableStream();
  let subCalls = 0;
  const firstSettled = createDeferred();
  const reconnectStarted = createDeferred();
  const reconnectGate = createDeferred();
  const reconnectDone = createDeferred();

  const handle = startConversationEventStream({
    agentId: AgentIdSchema.parse("m1:t1"),
    adapter: {
      subscribeConversation: () => {
        subCalls += 1;
        return Promise.resolve((subCalls === 1 ? s1 : s2).iterable);
      },
    },
    store,
    onReloadRequired: async (reason) => {
      if (reason === "initial") {
        store.applyInitialPage(makePage(10, [["b-1", "v1"]]));
      } else if (reason === "resync") {
        store.applyResyncedPage(makePage(10, [["b-1", "v1"]]));
        firstSettled.resolve();
      } else {
        reconnectStarted.resolve();
        await reconnectGate.promise;
        store.applyResyncedPage(makePage(0, [["b-1", "v1"], ["b-3", "during-disconnect"]]));
        reconnectDone.resolve();
      }
    },
    onUnauthorized: () => { throw new Error("unexpected unauthorized"); },
    onVersionMismatch: () => { throw new Error("unexpected version mismatch"); },
    waitForReconnect: () => Promise.resolve(),
  });

  await firstSettled.promise;
  s1.end();
  await reconnectStarted.promise;
  s2.push(ConversationEventSchema.parse({
    kind: "conversation_reset", seq: 0, serverTime: "2026-12-20T10:00:05.000Z",
    agentId: "m1:t1", reason: "resync", sessionId: "sess-1",
  }));
  await s2.waitDrained();
  reconnectGate.resolve();
  await reconnectDone.promise;

  s2.push(makeAppendEvent(1, "b-4", "live-1-after-reconnect"));
  s2.push(makeAppendEvent(2, "b-5", "live-2-after-reconnect"));
  await waitStoreCondition(store, () => store.getSnapshot().conversationSeq === 2);
  handle.stop();
  s2.end();
  await handle.done;

  expect(replyTexts(store)).toEqual(["v1", "during-disconnect", "live-1-after-reconnect", "live-2-after-reconnect"]);
});
