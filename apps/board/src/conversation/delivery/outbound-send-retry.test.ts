import {
  AgentIdSchema,
  GetConversationOutputSchema,
  OutboundMessageIdSchema,
  parseJson,
  type AgentId,
  type OutboundMessageId,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { selectQueuedTrayItems } from "../session/conversation-queue-view.ts";
import { createConversationStore, type ConversationStore } from "../session/conversation-store.ts";
import {
  OutboundSendRetryController,
  generateOutboundMessageId,
  isRetryableSendError,
} from "./outbound-send-retry.ts";

const AGENT_ID = AgentIdSchema.parse("m1:t1");
const OTHER_AGENT_ID = AgentIdSchema.parse("m1:t2");
const SendBodySchema = z.object({ text: z.string(), messageId: OutboundMessageIdSchema.optional() });

afterEach(() => {
  vi.useRealTimers();
});

function createOpenStore(): ConversationStore {
  const store = createConversationStore();
  store.applyInitialPage(
    GetConversationOutputSchema.parse({
      agentId: AGENT_ID,
      serverTime: "2026-12-20T10:00:00.000Z",
      conversationSeq: 1,
      hasPreviousSessions: false,
      mode: "conversation",
      sessionId: "sess-1",
      isCurrentSession: true,
      blocks: [],
      olderCursor: null,
      hasMoreOlder: false,
    }),
  );
  return store;
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function errorRes(status: number, code: string, retryable: boolean): Response {
  return jsonRes({ defined: true, status, code, message: code, data: { params: {}, retryable, aiHint: "retry_with_backoff" } }, status);
}

function okSendRes(messageId: OutboundMessageId, agentId: AgentId = AGENT_ID): Response {
  return jsonRes({
    messageId, agentId, deliveryState: "delivered", deliveryTracking: "tracked",
    sentAt: "2026-12-20T10:00:10.000Z", imageCount: 0,
  });
}

interface RecordedCall {
  readonly messageId: OutboundMessageId | undefined;
  readonly signal: AbortSignal | undefined;
}

function makeRetryHarness(
  respond: (call: RecordedCall) => Promise<Response>,
  options?: { readonly maxRetryDurationMs?: number },
) {
  const calls: RecordedCall[] = [];
  const store = createOpenStore();
  const onUnauthorized = vi.fn();
  const onVersionMismatch = vi.fn();
  const apiBundle = createBoardApiClient({
    baseUrl: `${["http", "://"].join("")}127.0.0.1:47130`,
    getToken: () => "tok-owner",
    fetch: async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const body = parseJson(await req.text(), SendBodySchema);
      const call: RecordedCall = { messageId: body.messageId, signal: init?.signal ?? req.signal };
      calls.push(call);
      return respond(call);
    },
  });
  const ctrl = new OutboundSendRetryController({
    agentId: AGENT_ID,
    apiBundle,
    store,
    getAgent: () => null,
    onUnauthorized,
    onVersionMismatch,
    now: () => Date.now(),
    ...(options?.maxRetryDurationMs !== undefined ? { maxRetryDurationMs: options.maxRetryDurationMs } : {}),
  });
  return { ctrl, store, calls, onUnauthorized, onVersionMismatch };
}

it("generates valid unique OutboundMessageIds and classifies retryable send errors", () => {
  const id1 = generateOutboundMessageId();
  const id2 = generateOutboundMessageId();
  expect(OutboundMessageIdSchema.safeParse(id1).success).toBe(true);
  expect(OutboundMessageIdSchema.safeParse(id2).success).toBe(true);
  expect(id1).not.toBe(id2);

  for (const code of [
    "TERMINAL_NOT_READY", "MACHINE_UNREACHABLE", "BACKEND_UNAVAILABLE", "MACHINE_BUSY_TIMEOUT",
    "CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE", "NETWORK_ERROR", "RATE_LIMITED",
  ] as const) {
    expect(isRetryableSendError(code), code).toBe(true);
  }
  for (const code of [
    "AGENT_STATUS_NOT_SENDABLE", "AGENT_NOT_FOUND", "IMAGE_ATTACHMENT_NOT_FOUND",
    "INVALID_INPUT", "FORBIDDEN", "INTERNAL_ERROR", "UNAUTHORIZED", "UNKNOWN_ERROR",
  ] as const) {
    expect(isRetryableSendError(code), code).toBe(false);
  }
});

it("retries with 500ms -> 1000ms -> 2000ms -> 4000ms backoff reusing the same messageId and updates in-place on success", async () => {
  vi.useFakeTimers();
  const msgId = OutboundMessageIdSchema.parse("msg:backoff00000001");
  let attempt = 0;
  const h = makeRetryHarness((call) => {
    attempt += 1;
    if (attempt <= 4) return Promise.resolve(errorRes(503, "TERMINAL_NOT_READY", true));
    return Promise.resolve(okSendRes(call.messageId ?? msgId));
  });

  h.ctrl.enqueue({ messageId: msgId, agentId: AGENT_ID, expectedStatus: "idle", text: "Backoff check", imageIds: [] });
  expect(h.calls).toHaveLength(0);

  await vi.advanceTimersByTimeAsync(499);
  expect(h.calls).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.calls).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(999);
  expect(h.calls).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.calls).toHaveLength(2);

  await vi.advanceTimersByTimeAsync(1_999);
  expect(h.calls).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.calls).toHaveLength(3);

  await vi.advanceTimersByTimeAsync(3_999);
  expect(h.calls).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.calls).toHaveLength(4);

  await vi.advanceTimersByTimeAsync(4_000);
  expect(h.calls).toHaveLength(5);
  expect(h.calls.every((c) => c.messageId === msgId)).toBe(true);

  const items = selectQueuedTrayItems(h.store.getSnapshot());
  expect(items).toEqual([
    expect.objectContaining({ key: `outbound:${msgId}`, text: "Backoff check", deliveryState: "delivered" }),
  ]);
  expect(items[0]?.retrying).toBeUndefined();
});

it("stops retrying on permanent error without losing the user text", async () => {
  vi.useFakeTimers();
  const msgId = OutboundMessageIdSchema.parse("msg:permerr00000001");
  const h = makeRetryHarness(() => Promise.resolve(errorRes(409, "AGENT_STATUS_NOT_SENDABLE", false)));

  h.ctrl.enqueue({ messageId: msgId, agentId: AGENT_ID, expectedStatus: "idle", text: "Keep my words", imageIds: [] });
  await vi.advanceTimersByTimeAsync(500);
  expect(h.calls).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.calls).toHaveLength(1);

  const items = selectQueuedTrayItems(h.store.getSnapshot());
  expect(items).toEqual([
    expect.objectContaining({
      key: `outbound:${msgId}`,
      text: "Keep my words",
      failed: true,
      failureCode: "AGENT_STATUS_NOT_SENDABLE",
    }),
  ]);
  expect(items[0]?.retrying).toBeUndefined();
});

it("aborts in-flight attempt on cancel and ignores enqueue after dispose or for wrong agent", async () => {
  vi.useFakeTimers();
  const msgCancel = OutboundMessageIdSchema.parse("msg:cancel000000001");
  const msgAfterDispose = OutboundMessageIdSchema.parse("msg:disposed0000001");
  const msgWrongAgent = OutboundMessageIdSchema.parse("msg:wrongagent00001");

  const h = makeRetryHarness((call) => {
    const deferred = Promise.withResolvers<Response>();
    call.signal?.addEventListener("abort", () => { deferred.reject(new Error("aborted")); });
    return deferred.promise;
  });

  h.ctrl.enqueue({ messageId: msgWrongAgent, agentId: OTHER_AGENT_ID, expectedStatus: "idle", text: "Wrong agent", imageIds: [] });
  expect(selectQueuedTrayItems(h.store.getSnapshot())).toEqual([]);

  h.ctrl.enqueue({ messageId: msgCancel, agentId: AGENT_ID, expectedStatus: "idle", text: "Cancel me", imageIds: [] });
  await vi.advanceTimersByTimeAsync(500);
  expect(h.calls).toHaveLength(1);
  expect(h.calls[0]?.signal?.aborted).toBe(false);

  h.ctrl.cancel(msgCancel);
  expect(h.calls[0]?.signal?.aborted).toBe(true);
  expect(selectQueuedTrayItems(h.store.getSnapshot())).toEqual([]);

  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.calls).toHaveLength(1);

  h.ctrl.dispose();
  h.ctrl.enqueue({ messageId: msgAfterDispose, agentId: AGENT_ID, expectedStatus: "idle", text: "Late enqueue", imageIds: [] });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.calls).toHaveLength(1);
  expect(selectQueuedTrayItems(h.store.getSnapshot())).toEqual([]);
});

it("stops retrying once maxRetryDurationMs is reached and marks messages failed on UNAUTHORIZED", async () => {
  vi.useFakeTimers();
  const msgTimeout = OutboundMessageIdSchema.parse("msg:timeout00000001");
  const hTimeout = makeRetryHarness(
    () => Promise.resolve(errorRes(503, "MACHINE_UNREACHABLE", true)),
    { maxRetryDurationMs: 2_000 },
  );
  hTimeout.ctrl.enqueue({ messageId: msgTimeout, agentId: AGENT_ID, expectedStatus: "idle", text: "Keep after timeout", imageIds: [] });
  await vi.advanceTimersByTimeAsync(500);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(hTimeout.calls).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(hTimeout.calls).toHaveLength(2);
  expect(selectQueuedTrayItems(hTimeout.store.getSnapshot())).toEqual([
    expect.objectContaining({ text: "Keep after timeout", failed: true, failureCode: "RETRY_EXPIRED" }),
  ]);

  const msgAuth = OutboundMessageIdSchema.parse("msg:authfail0000001");
  const hAuth = makeRetryHarness(() => Promise.resolve(errorRes(401, "UNAUTHORIZED", false)));
  hAuth.ctrl.enqueue({ messageId: msgAuth, agentId: AGENT_ID, expectedStatus: "idle", text: "Auth expired text", imageIds: [] });
  await vi.advanceTimersByTimeAsync(500);
  expect(hAuth.onUnauthorized).toHaveBeenCalledTimes(1);
  expect(selectQueuedTrayItems(hAuth.store.getSnapshot())).toEqual([
    expect.objectContaining({ text: "Auth expired text", failed: true, failureCode: "UNAUTHORIZED" }),
  ]);
});

it("aborts in-flight and clears scheduled tasks on dispose without writing failed state or leaving timers", async () => {
  vi.useFakeTimers();
  const msgInFlight = OutboundMessageIdSchema.parse("msg:disposeinflight1");
  const msgScheduled = OutboundMessageIdSchema.parse("msg:disposesched0001");
  const h = makeRetryHarness((call) => {
    const deferred = Promise.withResolvers<Response>();
    call.signal?.addEventListener("abort", () => { deferred.reject(new Error("aborted")); });
    return deferred.promise;
  });

  h.ctrl.enqueue({ messageId: msgInFlight, agentId: AGENT_ID, expectedStatus: "idle", text: "In flight when disposed", imageIds: [] });
  await vi.advanceTimersByTimeAsync(500);
  expect(h.calls).toHaveLength(1);
  expect(h.calls[0]?.signal?.aborted).toBe(false);

  h.ctrl.enqueue({ messageId: msgScheduled, agentId: AGENT_ID, expectedStatus: "idle", text: "Scheduled when disposed", imageIds: [] });
  expect(vi.getTimerCount()).toBe(1);

  h.ctrl.dispose();
  expect(h.calls[0]?.signal?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);

  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.calls).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
  const items = selectQueuedTrayItems(h.store.getSnapshot());
  expect(items.some((item) => item.failed === true)).toBe(false);
  expect(h.store.getSnapshot().errorCode).toBeNull();
});
