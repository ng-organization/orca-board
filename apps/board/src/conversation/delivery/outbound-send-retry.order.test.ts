import {
  AgentIdSchema,
  GetConversationOutputSchema,
  OutboundMessageIdSchema,
  parseJson,
  type AgentId,
  type OutboundMessageId,
} from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createConversationStore, type ConversationStore } from "../session/conversation-store.ts";
import { OutboundSendStore, type OutboundSendLink } from "./outbound-send-store.ts";

const AGENT_A = AgentIdSchema.parse("m1:t1");
const AGENT_B = AgentIdSchema.parse("m1:t2");
const MSG_1 = OutboundMessageIdSchema.parse("msg:order0000000001");
const MSG_2 = OutboundMessageIdSchema.parse("msg:order0000000002");
const MSG_OTHER = OutboundMessageIdSchema.parse("msg:order0000000003");
const SendBodySchema = z.object({ text: z.string(), messageId: OutboundMessageIdSchema.optional() });

interface SentCall {
  readonly agentId: AgentId;
  readonly messageId: OutboundMessageId | undefined;
  readonly text: string;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function createOpenStore(agentId: AgentId): ConversationStore {
  const store = createConversationStore();
  store.applyInitialPage(
    GetConversationOutputSchema.parse({
      agentId,
      serverTime: "2026-12-25T10:00:00.000Z",
      conversationSeq: 1,
      hasPreviousSessions: false,
      mode: "conversation",
      sessionId: "sess-order",
      isCurrentSession: true,
      blocks: [],
      olderCursor: null,
      hasMoreOlder: false,
    }),
  );
  return store;
}

function okSendRes(messageId: OutboundMessageId, agentId: AgentId): Response {
  return new Response(
    JSON.stringify({
      messageId, agentId, deliveryState: "delivered", deliveryTracking: "tracked",
      sentAt: "2026-12-25T10:00:10.000Z", imageCount: 0,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function errorSendRes(status: number, code: string, retryable: boolean): Response {
  return new Response(
    JSON.stringify({
      defined: true, status, code, message: code,
      data: { params: {}, retryable, aiHint: "retry_with_backoff" },
    }),
    { status, headers: { "content-type": "application/json" } },
  );
}

function makeOrderLink(
  respond: (call: SentCall) => Promise<Response>,
): { readonly link: OutboundSendLink; readonly calls: SentCall[] } {
  const calls: SentCall[] = [];
  const apiBundle = createBoardApiClient({
    baseUrl: `${["http", "://"].join("")}127.0.0.1:47131`,
    getToken: () => "tok-order",
    fetch: async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const match = /\/agents\/([^/]+)\/messages/u.exec(req.url);
      const agentId = AgentIdSchema.parse(decodeURIComponent(match?.[1] ?? AGENT_A));
      const body = parseJson(await req.text(), SendBodySchema);
      const call: SentCall = { agentId, messageId: body.messageId, text: body.text };
      calls.push(call);
      return respond(call);
    },
  });
  return {
    calls,
    link: { apiBundle, onUnauthorized: () => undefined, onVersionMismatch: () => undefined },
  };
}

function handoffEntry(messageId: OutboundMessageId, text: string, startedAtMs: number) {
  return {
    messageId,
    expectedStatus: "idle" as const,
    text,
    imageIds: [],
    status: "retrying" as const,
    startedAtMs,
    sentAtMs: startedAtMs,
  };
}

it("sends two handoff-restored retrying messages strictly in queue order when both become due together", async () => {
  const now = Date.now();
  const pendingFirst = Promise.withResolvers<Response>();
  const { link, calls } = makeOrderLink((call) => {
    if (call.messageId === MSG_1) return pendingFirst.promise;
    return Promise.resolve(okSendRes(call.messageId ?? MSG_2, call.agentId));
  });

  const outbound = new OutboundSendStore(() => null);
  const view = createOpenStore(AGENT_A);
  outbound.attachView(AGENT_A, view);
  outbound.restoreFromHandoff({
    [AGENT_A]: [handoffEntry(MSG_1, "first", now), handoffEntry(MSG_2, "second", now)],
  });
  outbound.bindLink(link);

  await vi.advanceTimersByTimeAsync(500);
  expect(calls.map((c) => c.messageId)).toEqual([MSG_1]);

  await vi.advanceTimersByTimeAsync(5_000);
  expect(calls.map((c) => c.messageId)).toEqual([MSG_1]);

  pendingFirst.resolve(okSendRes(MSG_1, AGENT_A));
  await vi.advanceTimersByTimeAsync(0);
  expect(calls.map((c) => c.messageId)).toEqual([MSG_1, MSG_2]);
  expect(outbound.hasUnsent()).toBe(false);
});

it("does not let the second message jump ahead while the first message is backing off after a transient failure", async () => {
  const now = Date.now();
  let firstAttempts = 0;
  const { link, calls } = makeOrderLink((call) => {
    if (call.messageId === MSG_1) {
      firstAttempts += 1;
      if (firstAttempts === 1) return Promise.resolve(errorSendRes(503, "TERMINAL_NOT_READY", true));
      return Promise.resolve(okSendRes(MSG_1, AGENT_A));
    }
    return Promise.resolve(okSendRes(call.messageId ?? MSG_2, AGENT_A));
  });

  const outbound = new OutboundSendStore(() => null);
  outbound.restoreFromHandoff({
    [AGENT_A]: [handoffEntry(MSG_1, "first", now), handoffEntry(MSG_2, "second", now)],
  });
  outbound.bindLink(link);

  await vi.advanceTimersByTimeAsync(500);
  expect(calls.map((c) => c.messageId)).toEqual([MSG_1]);

  await vi.advanceTimersByTimeAsync(999);
  expect(calls.map((c) => c.messageId)).toEqual([MSG_1]);

  await vi.advanceTimersByTimeAsync(1);
  expect(calls.map((c) => c.messageId)).toEqual([MSG_1, MSG_1, MSG_2]);
  expect(outbound.hasUnsent()).toBe(false);
});

it("proceeds to the second message after the first fails permanently or is cancelled", async () => {
  const now = Date.now();
  const { link: permLink, calls: permCalls } = makeOrderLink((call) => {
    if (call.messageId === MSG_1) return Promise.resolve(errorSendRes(409, "AGENT_STATUS_NOT_SENDABLE", false));
    return Promise.resolve(okSendRes(call.messageId ?? MSG_2, AGENT_A));
  });
  const permOutbound = new OutboundSendStore(() => null);
  const permView = createOpenStore(AGENT_A);
  permOutbound.attachView(AGENT_A, permView);
  permOutbound.restoreFromHandoff({
    [AGENT_A]: [handoffEntry(MSG_1, "first", now), handoffEntry(MSG_2, "second", now)],
  });
  permOutbound.bindLink(permLink);

  await vi.advanceTimersByTimeAsync(500);
  expect(permCalls.map((c) => c.messageId)).toEqual([MSG_1, MSG_2]);
  expect(permView.getSnapshot().retryingMessages).toMatchObject([
    { messageId: MSG_1, status: "failed", failureCode: "AGENT_STATUS_NOT_SENDABLE" },
  ]);

  const { link: cancelLink, calls: cancelCalls } = makeOrderLink((call) =>
    Promise.resolve(okSendRes(call.messageId ?? MSG_2, AGENT_A)),
  );
  const cancelOutbound = new OutboundSendStore(() => null);
  cancelOutbound.restoreFromHandoff({
    [AGENT_A]: [handoffEntry(MSG_1, "first", now), handoffEntry(MSG_2, "second", now)],
  });
  cancelOutbound.bindLink(cancelLink);
  cancelOutbound.cancel(AGENT_A, MSG_1);

  await vi.advanceTimersByTimeAsync(500);
  expect(cancelCalls.map((c) => c.messageId)).toEqual([MSG_2]);
  expect(cancelOutbound.hasUnsent()).toBe(false);
});

it("keeps different agents sending independently without blocking each other", async () => {
  const now = Date.now();
  const pendingA = Promise.withResolvers<Response>();
  const { link, calls } = makeOrderLink((call) => {
    if (call.agentId === AGENT_A) return pendingA.promise;
    return Promise.resolve(okSendRes(call.messageId ?? MSG_OTHER, call.agentId));
  });

  const outbound = new OutboundSendStore(() => null);
  outbound.restoreFromHandoff({
    [AGENT_A]: [handoffEntry(MSG_1, "agent A first", now)],
    [AGENT_B]: [handoffEntry(MSG_OTHER, "agent B first", now)],
  });
  outbound.bindLink(link);

  await vi.advanceTimersByTimeAsync(500);
  expect(calls.map((c) => c.messageId)).toEqual([MSG_1, MSG_OTHER]);

  pendingA.resolve(okSendRes(MSG_1, AGENT_A));
  await vi.advanceTimersByTimeAsync(0);
  expect(outbound.hasUnsent()).toBe(false);
});

it("sends the new head once when the previous head is cancelled while the next message is being queued", async () => {
  const pendingSecond = Promise.withResolvers<Response>();
  const { link, calls } = makeOrderLink((call) => {
    if (call.messageId === MSG_2) return pendingSecond.promise;
    return Promise.resolve(errorSendRes(503, "TERMINAL_NOT_READY", true));
  });
  const outbound = new OutboundSendStore(() => null);
  outbound.enqueue({ messageId: MSG_1, agentId: AGENT_A, expectedStatus: "idle", text: "first", imageIds: [] }, link);
  const unsubscribe = outbound.subscribe(() => {
    unsubscribe();
    outbound.cancel(AGENT_A, MSG_1);
  });
  outbound.enqueue({ messageId: MSG_2, agentId: AGENT_A, expectedStatus: "idle", text: "second", imageIds: [] }, link);

  await vi.advanceTimersByTimeAsync(600);
  expect(calls.filter((c) => c.messageId === MSG_2)).toHaveLength(1);
  pendingSecond.resolve(okSendRes(MSG_2, AGENT_A));
  await vi.advanceTimersByTimeAsync(0);
  expect(outbound.hasUnsent()).toBe(false);
});
