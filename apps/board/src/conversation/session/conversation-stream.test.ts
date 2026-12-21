import {
  AgentIdSchema,
  ConversationEventSchema,
  GetConversationOutputSchema,
  type ConversationEvent,
  type SubscribeConversationInput,
} from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { expect, it } from "vitest";
import { createConversationStore, type ConversationStore } from "./conversation-store.ts";
import {
  startConversationEventStream,
  type ConversationStreamAdapter,
} from "./conversation-stream.ts";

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

function toIterable(events: readonly ConversationEvent[], onEnd?: () => void): AsyncIterable<ConversationEvent> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<ConversationEvent> {
      let i = 0;
      return {
        next(): Promise<IteratorResult<ConversationEvent>> {
          const item = events[i];
          if (item !== undefined) { i += 1; return Promise.resolve({ done: false, value: item }); }
          onEnd?.();
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
}

interface ControllableStream {
  readonly iterable: AsyncIterable<ConversationEvent>;
  push(event: ConversationEvent): void;
  end(): void;
}

function createControllableStream(): ControllableStream {
  const queue: ConversationEvent[] = [];
  let ended = false;
  let wake: (() => void) | null = null;
  const notify = (): void => { const fn = wake; wake = null; fn?.(); };
  return {
    iterable: {
      [Symbol.asyncIterator](): AsyncIterator<ConversationEvent> {
        return {
          async next(): Promise<IteratorResult<ConversationEvent>> {
            while (queue.length === 0 && !ended) {
              await new Promise<void>((resolve) => { wake = resolve; });
            }
            const nextItem = queue.shift();
            return nextItem !== undefined ? { done: false, value: nextItem } : { done: true, value: undefined };
          },
        };
      },
    },
    push(event: ConversationEvent): void { queue.push(event); notify(); },
    end(): void { ended = true; notify(); },
  };
}

function makePage(seq: number, texts: readonly string[]) {
  return GetConversationOutputSchema.parse({
    agentId: "m1:t1", serverTime: "2026-12-07T10:00:00.000Z", conversationSeq: seq,
    hasPreviousSessions: false, mode: "conversation", sessionId: "sess-1", isCurrentSession: true,
    blocks: texts.map((text, idx) => ({
      id: `b-${String(idx + 1)}`, sessionId: "sess-1", timestamp: "2026-12-07T10:00:00.000Z",
      kind: "assistant_reply", text, isError: false, truncated: false, outputId: null,
    })),
    olderCursor: null, hasMoreOlder: false,
  });
}

function makeAppendEvent(seq: number, id: string, text: string): ConversationEvent {
  return ConversationEventSchema.parse({
    kind: "conversation_blocks_appended", seq, serverTime: "2026-12-07T10:00:06.000Z",
    agentId: "m1:t1", sessionId: "sess-1",
    blocks: [{ id, sessionId: "sess-1", timestamp: "2026-12-07T10:00:06.000Z", kind: "assistant_reply", text, isError: false, truncated: false, outputId: null }],
  });
}

function replyTexts(store: ConversationStore): readonly string[] {
  return store.getSnapshot().blocks.map((b) => (b.kind === "assistant_reply" ? b.text : ""));
}

it("streams conversation updates and passes afterSeq/lastEventId across reconnects", async () => {
  const store = createConversationStore();
  store.applyInitialPage(makePage(2, []));
  const calls: { readonly input: SubscribeConversationInput; readonly lastEventId: string | undefined }[] = [];
  const reset = ConversationEventSchema.parse({
    kind: "conversation_reset", seq: 4, serverTime: "2026-12-07T10:00:05.000Z",
    agentId: "m1:t1", reason: "file_rotated", sessionId: "sess-1",
  });
  const stream2 = createControllableStream();
  const reloadReasons: string[] = [];
  const adapter: ConversationStreamAdapter = {
    subscribeConversation(input, options) {
      calls.push({ input, lastEventId: options.lastEventId });
      if (calls.length === 1) return Promise.resolve(toIterable([reset]));
      stream2.push(makeAppendEvent(5, "b-live", "after reload"));
      return Promise.resolve(stream2.iterable);
    },
  };
  const handle = startConversationEventStream({
    agentId: AgentIdSchema.parse("m1:t1"), adapter, store,
    onReloadRequired: (reason) => {
      reloadReasons.push(reason);
      if (reason === "file_rotated" || reason === "reconnect") store.applyInitialPage(makePage(4, []));
      return Promise.resolve();
    },
    onUnauthorized: () => { throw new Error("unexpected unauthorized"); },
    onVersionMismatch: () => { throw new Error("unexpected version mismatch"); },
    waitForReconnect: () => Promise.resolve(),
  });
  await waitStoreCondition(store, () => store.getSnapshot().blocks.length === 1);
  handle.stop();
  stream2.end();
  await handle.done;
  expect(reloadReasons).toEqual(["initial", "resync", "file_rotated", "reconnect"]);
  expect(calls).toEqual([
    { input: { agentId: "m1:t1", afterSeq: 2 }, lastEventId: "2" },
    { input: { agentId: "m1:t1", afterSeq: 4 }, lastEventId: "4" },
  ]);
  expect(store.getSnapshot().blocks).toHaveLength(1);
});

it("anchors SSE before initial reload and buffers concurrent SSE frames without aborting", async () => {
  const store = createConversationStore();
  const eventsOrder: string[] = [];
  const stream = createControllableStream();
  const initialGetStarted = createDeferred();
  const initialGetGate = createDeferred();
  const handle = startConversationEventStream({
    agentId: AgentIdSchema.parse("m1:t1"),
    adapter: {
      subscribeConversation: () => { eventsOrder.push("subscribe"); return Promise.resolve(stream.iterable); },
    },
    store,
    onReloadRequired: async (reason) => {
      eventsOrder.push("get_start");
      initialGetStarted.resolve();
      await initialGetGate.promise;
      if (reason === "resync") store.applyResyncedPage(makePage(1, ["from-get", "from-sse-during-get"]));
      else store.applyInitialPage(makePage(0, ["from-get"]));
      eventsOrder.push("get_done");
    },
    onUnauthorized: () => { throw new Error("unexpected unauthorized"); },
    onVersionMismatch: () => { throw new Error("unexpected version mismatch"); },
    waitForReconnect: () => Promise.reject(new Error("unexpected reconnect backoff")),
  });
  await initialGetStarted.promise;
  stream.push(makeAppendEvent(1, "b-live", "from-sse-during-get"));
  await Promise.resolve();
  initialGetGate.resolve();
  await waitStoreCondition(store, () => store.getSnapshot().conversationSeq === 1);
  handle.stop();
  stream.end();
  await handle.done;
  expect(eventsOrder.slice(0, 2)).toEqual(["subscribe", "get_start"]);
  expect(replyTexts(store)).toEqual(["from-get", "from-sse-during-get"]);
});

it("reloads on SSE reconnect even when conversationSeq is 0 so blocks written during disconnect are not lost", async () => {
  const store = createConversationStore();
  let subscribeCount = 0;
  const reloadReasons: string[] = [];
  const stream1 = createControllableStream();
  const stream2 = createControllableStream();
  const initialResyncDone = createDeferred();
  const reconnectDone = createDeferred();
  const handle = startConversationEventStream({
    agentId: AgentIdSchema.parse("m1:t1"),
    adapter: {
      subscribeConversation: () => {
        subscribeCount += 1;
        return Promise.resolve(subscribeCount === 1 ? stream1.iterable : stream2.iterable);
      },
    },
    store,
    onReloadRequired: (reason) => {
      reloadReasons.push(reason);
      if (reason === "initial") { store.applyInitialPage(makePage(0, ["initial-msg"])); }
      else if (reason === "resync") { store.applyResyncedPage(makePage(0, ["initial-msg"])); initialResyncDone.resolve(); }
      else { store.applyResyncedPage(makePage(0, ["initial-msg", "missed-during-disconnect"])); reconnectDone.resolve(); }
      return Promise.resolve();
    },
    onUnauthorized: () => { throw new Error("unexpected unauthorized"); },
    onVersionMismatch: () => { throw new Error("unexpected version mismatch"); },
    waitForReconnect: () => Promise.resolve(),
  });
  await initialResyncDone.promise;
  stream1.end();
  await reconnectDone.promise;
  stream2.push(makeAppendEvent(1, "b-after-reconnect", "live-after-reconnect"));
  await waitStoreCondition(store, () => store.getSnapshot().blocks.length === 3);
  handle.stop();
  stream2.end();
  await handle.done;
  expect(subscribeCount).toBe(2);
  expect(reloadReasons).toEqual(["initial", "resync", "reconnect"]);
  expect(replyTexts(store)).toEqual(["initial-msg", "missed-during-disconnect", "live-after-reconnect"]);
});

it("keeps the live SSE stream open across conversation_reset without aborting or waiting for backoff", async () => {
  const store = createConversationStore();
  const stream = createControllableStream();
  let subscribeCount = 0;
  const reloadReasons: string[] = [];
  let backoffCalls = 0;
  const initialResyncDone = createDeferred();
  const handle = startConversationEventStream({
    agentId: AgentIdSchema.parse("m1:t1"),
    adapter: {
      subscribeConversation: () => { subscribeCount += 1; return Promise.resolve(stream.iterable); },
    },
    store,
    onReloadRequired: (reason) => {
      reloadReasons.push(reason);
      if (reason === "initial") store.applyInitialPage(makePage(2, ["before-rotate"]));
      else if (reason === "resync") { store.applyResyncedPage(makePage(2, ["before-rotate"])); initialResyncDone.resolve(); }
      else store.applyInitialPage(makePage(4, ["after-rotate-from-get"]));
      return Promise.resolve();
    },
    onUnauthorized: () => { throw new Error("unexpected unauthorized"); },
    onVersionMismatch: () => { throw new Error("unexpected version mismatch"); },
    waitForReconnect: () => { backoffCalls += 1; return Promise.resolve(); },
  });
  await initialResyncDone.promise;
  stream.push(ConversationEventSchema.parse({
    kind: "conversation_reset", seq: 4, serverTime: "2026-12-07T10:00:05.000Z",
    agentId: "m1:t1", reason: "file_rotated", sessionId: "sess-1",
  }));
  stream.push(makeAppendEvent(5, "b-after", "after reload"));
  await waitStoreCondition(store, () => store.getSnapshot().conversationSeq === 5);
  handle.stop();
  stream.end();
  await handle.done;
  expect(subscribeCount).toBe(1);
  expect(backoffCalls).toBe(0);
  expect(reloadReasons).toEqual(["initial", "resync", "file_rotated"]);
  expect(replyTexts(store)).toEqual(["after-rotate-from-get", "after reload"]);
});

it("stops immediately on 401 UNAUTHORIZED", async () => {
  const store = createConversationStore();
  let unauthorizedCount = 0;
  const handle = startConversationEventStream({
    agentId: AgentIdSchema.parse("m1:t1"),
    adapter: {
      subscribeConversation: () =>
        Promise.reject(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" })),
    },
    store,
    onReloadRequired: () => Promise.resolve(),
    onUnauthorized: () => { unauthorizedCount += 1; },
    onVersionMismatch: () => { throw new Error("unexpected version mismatch"); },
    waitForReconnect: () => Promise.resolve(),
  });
  await handle.done;
  expect(unauthorizedCount).toBe(1);
});

it("resets prior backoff when an established conversation stream throws a mid-stream network error", async () => {
  const store = createConversationStore();
  const observedDelays: number[] = [];
  let subscribeCalls = 0;
  let rejectMidStream: ((err: Error) => void) | null = null;
  let stopFn: (() => void) | null = null;

  const handle = startConversationEventStream({
    agentId: AgentIdSchema.parse("m1:t1"),
    store,
    onReloadRequired: () => Promise.resolve(),
    onUnauthorized: () => { throw new Error("unexpected unauthorized"); },
    onVersionMismatch: () => { throw new Error("unexpected version mismatch"); },
    waitForReconnect: (delayMs) => {
      observedDelays.push(delayMs);
      if (observedDelays.length === 4) stopFn?.();
      return Promise.resolve();
    },
    adapter: {
      subscribeConversation: () => {
        subscribeCalls += 1;
        if (subscribeCalls <= 3) return Promise.reject(new TypeError("Failed to fetch"));
        return Promise.resolve({
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise<IteratorResult<ConversationEvent>>((...[, reject]) => {
              rejectMidStream = reject;
              queueMicrotask(() => { rejectMidStream?.(new TypeError("Load failed")); });
            }),
          }),
        });
      },
    },
  });
  stopFn = handle.stop;
  await handle.done;
  expect(observedDelays).toEqual([500, 1_000, 2_000, 500]);
});
