import {
  ConversationEventSchema,
  GetConversationOutputSchema,
  OutboundMessageIdSchema,
  type ConversationBlock,
  type MessageDeliveryState,
  type OutboundMessageId,
  type QueuedConversationMessage,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { selectQueuedTrayItems } from "./conversation-queue-view.ts";
import { createConversationStore, type ConversationStore } from "./conversation-store.ts";

const AGENT_ID = "m1:t1";
const SESSION_ID = "sess-1";

function makeAssistantBlock(id: string, text: string, sessionId = SESSION_ID): ConversationBlock {
  return {
    id, sessionId, timestamp: "2026-12-10T10:00:00.000Z",
    kind: "assistant_reply", text, isError: false, truncated: false, outputId: null,
  };
}

function makeOwnerBlock(id: string, text: string, timestamp: string, sessionId = SESSION_ID): ConversationBlock {
  return {
    id, sessionId, timestamp, kind: "owner_message",
    text, imageCount: 0, truncated: false, outputId: null,
  };
}

function makePage(params: {
  readonly seq: number;
  readonly blocks: readonly ConversationBlock[];
  readonly queuedMessages?: readonly QueuedConversationMessage[];
  readonly sessionId?: string;
  readonly isCurrentSession?: boolean;
}) {
  return GetConversationOutputSchema.parse({
    agentId: AGENT_ID, serverTime: "2026-12-10T10:01:00.000Z",
    conversationSeq: params.seq, hasPreviousSessions: true, mode: "conversation",
    sessionId: params.sessionId ?? SESSION_ID, isCurrentSession: params.isCurrentSession ?? true,
    blocks: params.blocks,
    ...(params.queuedMessages !== undefined ? { queuedMessages: params.queuedMessages } : {}),
    olderCursor: null, hasMoreOlder: false,
  });
}

function makeEmptyPage(seq: number) {
  return GetConversationOutputSchema.parse({
    agentId: AGENT_ID, serverTime: "2026-12-10T10:01:00.000Z",
    conversationSeq: seq, hasPreviousSessions: true, mode: "empty",
    sessionId: null, isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false,
  });
}

function recordLocal(
  store: ConversationStore,
  rawId: string,
  text: string,
  sentAt: string,
  deliveryState: MessageDeliveryState = "queued",
  imageCount = 0,
): OutboundMessageId {
  const messageId = OutboundMessageIdSchema.parse(rawId);
  store.recordOutboundMessage({ messageId, text, imageCount, sentAt, deliveryState });
  return messageId;
}

function pushQueueUpdate(
  store: ConversationStore,
  seq: number,
  queuedMessages: readonly QueuedConversationMessage[],
  sessionId = SESSION_ID,
): void {
  store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_queue_updated", seq, serverTime: "2026-12-10T10:01:05.000Z",
    agentId: AGENT_ID, sessionId, queuedMessages,
  }));
}

function pushOwnerAppended(
  store: ConversationStore,
  seq: number,
  id: string,
  text: string,
  sessionId = SESSION_ID,
): void {
  store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_blocks_appended", seq, serverTime: "2026-12-10T10:01:06.000Z",
    agentId: AGENT_ID, sessionId,
    blocks: [makeOwnerBlock(id, text, "2026-12-10T10:01:06.000Z", sessionId)],
  }));
}

it("pairs consecutive identical-text queued messages 1-to-1 without false deduplication", () => {
  const store = createConversationStore();
  store.applyInitialPage(makePage({ seq: 1, blocks: [makeAssistantBlock("a1", "working")] }));

  const msg1 = recordLocal(store, "msg:dup000000001", "run tests", "2026-12-10T10:01:01.000Z");
  const msg2 = recordLocal(store, "msg:dup000000002", "run tests", "2026-12-10T10:01:02.000Z");

  pushQueueUpdate(store, 2, [{ id: "cl_q_1", text: "run tests", timestamp: "2026-12-10T10:01:03.000Z" }]);
  expect(selectQueuedTrayItems(store.getSnapshot()).map((i) => i.testId)).toEqual([
    `outbound-msg-${msg1}`, `outbound-msg-${msg2}`,
  ]);

  pushQueueUpdate(store, 3, [
    { id: "cl_q_1", text: "run tests", timestamp: "2026-12-10T10:01:03.000Z" },
    { id: "cl_q_2", text: "run tests", timestamp: "2026-12-10T10:01:04.000Z" },
  ]);
  expect(selectQueuedTrayItems(store.getSnapshot())).toHaveLength(2);

  pushQueueUpdate(store, 4, [{ id: "cl_q_2", text: "run tests", timestamp: "2026-12-10T10:01:04.000Z" }]);
  pushOwnerAppended(store, 5, "u-dup-1", "run tests");
  expect(store.getSnapshot().deliveryByBlockId["u-dup-1"]).toBe("read");
  expect(selectQueuedTrayItems(store.getSnapshot()).map((i) => i.testId)).toEqual([`outbound-msg-${msg2}`]);

  pushQueueUpdate(store, 6, []);
  pushOwnerAppended(store, 7, "u-dup-2", "run tests");
  expect(store.getSnapshot().deliveryByBlockId["u-dup-2"]).toBe("read");
  expect(selectQueuedTrayItems(store.getSnapshot())).toEqual([]);
});

it("renders remote queuedMessages and clears on session switch or historical session view", () => {
  const store = createConversationStore();
  store.applyInitialPage(makePage({
    seq: 1, blocks: [makeAssistantBlock("a1", "step 1")],
    queuedMessages: [{ id: "q-remote-1", text: "From phone\nLine 2", timestamp: "2026-12-10T10:00:30.000Z" }],
  }));
  expect(selectQueuedTrayItems(store.getSnapshot())).toEqual([{
    key: "queue:q-remote-1", testId: "queued-msg-q-remote-1", badgeTestId: "delivery-badge-q-remote-1",
    text: "From phone\nLine 2", imageCount: 0, deliveryState: "queued",
  }]);

  store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_session_switched", seq: 2, serverTime: "2026-12-10T10:02:00.000Z",
    agentId: AGENT_ID, previousSessionId: SESSION_ID, sessionId: "sess-2",
    divider: {
      id: "div-2", sessionId: "sess-2", timestamp: "2026-12-10T10:02:00.000Z",
      kind: "divider", reason: "session_switched", summary: null, previousSessionId: SESSION_ID,
    },
  }));
  expect(selectQueuedTrayItems(store.getSnapshot())).toEqual([]);

  store.applyInitialPage(makePage({
    seq: 3, sessionId: "sess-old", isCurrentSession: false,
    blocks: [makeAssistantBlock("old-a1", "old", "sess-old")],
    queuedMessages: [{ id: "q-stale", text: "Should not show", timestamp: null }],
  }));
  expect(store.getSnapshot().queuedMessages).toEqual([]);
  expect(selectQueuedTrayItems(store.getSnapshot())).toEqual([]);
});

it("handles SSE-before-HTTP race, CRLF normalization, and reconnect applyResyncedPage", () => {
  const store = createConversationStore();
  store.applyInitialPage(makePage({ seq: 1, blocks: [makeAssistantBlock("a1", "working")] }));

  const msgFast = OutboundMessageIdSchema.parse("msg:fast00000001");
  pushQueueUpdate(store, 2, [
    { id: "cl_q_fast", text: "Line A\nLine B", timestamp: "2026-12-10T10:01:01.000Z", outboundMessageId: msgFast },
  ]);
  recordLocal(store, "msg:fast00000001", "Line A\r\nLine B", "2026-12-10T10:01:01.000Z", "queued", 2);
  const msgSecond = recordLocal(store, "msg:second000002", "Still queued", "2026-12-10T10:01:02.000Z");
  expect(selectQueuedTrayItems(store.getSnapshot())).toHaveLength(2);
  expect(selectQueuedTrayItems(store.getSnapshot())[0]?.imageCount).toBe(2);

  store.applyResyncedPage(makePage({
    seq: 5,
    blocks: [
      makeAssistantBlock("a1", "working"),
      {
        id: "u-fast-disk", sessionId: SESSION_ID, timestamp: "2026-12-10T10:01:03.000Z",
        kind: "owner_message", text: "Line A\nLine B", imageCount: 2, truncated: false, outputId: null,
      },
    ],
    queuedMessages: [
      { id: "cl_q_second", text: "Still queued", timestamp: "2026-12-10T10:01:02.500Z", outboundMessageId: msgSecond },
    ],
  }));
  expect(store.getSnapshot().deliveryByBlockId["u-fast-disk"]).toBe("read");
  expect(selectQueuedTrayItems(store.getSnapshot()).map((i) => i.testId)).toEqual([`outbound-msg-${msgSecond}`]);
});

it("does not text-fallback pair a local outbound message with a server queue item carrying another outboundMessageId", () => {
  const store = createConversationStore();
  const msgA = OutboundMessageIdSchema.parse("msg:otherdev000a");
  store.applyInitialPage(makePage({
    seq: 1, blocks: [makeAssistantBlock("a1", "working")],
    queuedMessages: [{ id: "cl_q_a", text: "run tests", timestamp: "2026-12-10T10:01:01.000Z", outboundMessageId: msgA }],
  }));
  const msgB = recordLocal(store, "msg:localdev000b", "run tests", "2026-12-10T10:01:02.000Z");

  expect(store.getSnapshot().trackedMessages[0]?.matchedQueueId).toBeNull();
  expect(selectQueuedTrayItems(store.getSnapshot()).map((i) => i.testId)).toEqual([
    "queued-msg-cl_q_a", `outbound-msg-${msgB}`,
  ]);

  pushQueueUpdate(store, 2, []);
  expect(selectQueuedTrayItems(store.getSnapshot()).map((i) => i.testId)).toEqual([`outbound-msg-${msgB}`]);

  const msgEarly = OutboundMessageIdSchema.parse("msg:early0000001");
  pushQueueUpdate(store, 3, [
    { id: "cl_q_early", text: "run tests", timestamp: "2026-12-10T10:01:03.000Z", outboundMessageId: msgEarly },
  ]);
  expect(store.getSnapshot().trackedMessages[0]?.matchedQueueId).toBeNull();
  recordLocal(store, "msg:early0000001", "run tests", "2026-12-10T10:01:01.500Z");
  expect(selectQueuedTrayItems(store.getSnapshot()).map((i) => i.testId)).toEqual([
    `outbound-msg-${msgEarly}`, `outbound-msg-${msgB}`,
  ]);
});

it("clears queue-bound tracked and dequeuedTracked across session switches while preserving unbound /clear message", () => {
  const store = createConversationStore();
  store.applyInitialPage(makePage({ seq: 1, blocks: [makeAssistantBlock("a1", "working")] }));

  recordLocal(store, "msg:olddeq000001", "same prompt", "2026-12-10T10:01:01.000Z");
  pushQueueUpdate(store, 2, [{ id: "q-deq", text: "same prompt", timestamp: "2026-12-10T10:01:01.000Z" }]);
  pushQueueUpdate(store, 3, []);

  recordLocal(store, "msg:oldbnd000002", "stale bound", "2026-12-10T10:01:02.000Z");
  pushQueueUpdate(store, 4, [{ id: "q-bnd", text: "stale bound", timestamp: "2026-12-10T10:01:02.000Z" }]);
  const msgAfterClear = recordLocal(store, "msg:clear0000003", "fresh session start", "2026-12-10T10:01:03.000Z", "delivered");

  store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_session_switched", seq: 5, serverTime: "2026-12-10T10:01:04.000Z",
    agentId: AGENT_ID, previousSessionId: SESSION_ID, sessionId: "sess-2",
    divider: {
      id: "div-2", sessionId: "sess-2", timestamp: "2026-12-10T10:01:04.000Z",
      kind: "divider", reason: "session_switched", summary: null, previousSessionId: SESSION_ID,
    },
  }));
  expect(selectQueuedTrayItems(store.getSnapshot()).map((i) => i.testId)).toEqual([`outbound-msg-${msgAfterClear}`]);
  pushOwnerAppended(store, 6, "u-other-s2", "same prompt", "sess-2");
  expect(store.getSnapshot().deliveryByBlockId["u-other-s2"]).toBeUndefined();
  pushOwnerAppended(store, 7, "u-clear-s2", "fresh session start", "sess-2");
  expect(store.getSnapshot().deliveryByBlockId["u-clear-s2"]).toBe("read");
  expect(selectQueuedTrayItems(store.getSnapshot())).toEqual([]);
});

it("clears old session delivery state, dequeuedTracked, and queue-bound tracked on cross-session resync and empty mode", () => {
  const store = createConversationStore();
  store.applyInitialPage(makePage({ seq: 1, blocks: [makeAssistantBlock("a1", "s1")] }));

  recordLocal(store, "msg:s1read000001", "done in s1", "2026-12-10T10:01:01.000Z", "delivered");
  pushOwnerAppended(store, 2, "u-s1", "done in s1");
  expect(store.getSnapshot().deliveryByBlockId["u-s1"]).toBe("read");

  recordLocal(store, "msg:s1canc000002", "carry text", "2026-12-10T10:01:02.000Z");
  pushQueueUpdate(store, 3, [{ id: "q-s1-c", text: "carry text", timestamp: null }]);
  pushQueueUpdate(store, 4, []);
  recordLocal(store, "msg:s1bnd0000003", "stuck in s1", "2026-12-10T10:01:03.000Z");
  pushQueueUpdate(store, 5, [{ id: "q-s1-b", text: "stuck in s1", timestamp: null }]);
  recordLocal(store, "msg:s2unbnd00004", "carry text", "2026-12-10T10:01:04.000Z", "delivered");

  store.applyResyncedPage(makePage({
    seq: 8, sessionId: "sess-2",
    blocks: [makeOwnerBlock("u-s2", "carry text", "2026-12-10T10:01:05.000Z", "sess-2")],
  }));
  expect(store.getSnapshot().deliveryByBlockId).toEqual({ "u-s2": "read" });
  expect(selectQueuedTrayItems(store.getSnapshot())).toEqual([]);

  recordLocal(store, "msg:emptybnd0005", "bound before empty", "2026-12-10T10:02:01.000Z");
  pushQueueUpdate(store, 9, [{ id: "q-s2-b", text: "bound before empty", timestamp: null }], "sess-2");
  const msgPending = recordLocal(store, "msg:emptypnd0006", "pending for empty", "2026-12-10T10:02:02.000Z", "delivered");
  store.applyInitialPage(makeEmptyPage(10));
  expect(store.getSnapshot().deliveryByBlockId).toEqual({});
  expect(selectQueuedTrayItems(store.getSnapshot()).map((i) => i.testId)).toEqual([`outbound-msg-${msgPending}`]);
});

it("does not let cancelled queued items in dequeuedTracked hijack subsequent same-text messages on resync or unattributed append", () => {
  const store = createConversationStore();
  store.applyInitialPage(makePage({ seq: 1, blocks: [makeAssistantBlock("a1", "working")] }));

  recordLocal(store, "msg:cancel000001", "deploy staging", "2026-12-10T10:01:01.000Z");
  pushQueueUpdate(store, 2, [{ id: "cl_q_c1", text: "deploy staging", timestamp: null }]);
  pushQueueUpdate(store, 3, []);
  recordLocal(store, "msg:retry0000001", "deploy staging", "2026-12-10T10:01:03.000Z", "delivered");
  store.applyResyncedPage(makePage({
    seq: 4, queuedMessages: [],
    blocks: [makeAssistantBlock("a1", "working"), makeOwnerBlock("u-retry-1", "deploy staging", "2026-12-10T10:01:04.000Z")],
  }));
  expect(store.getSnapshot().deliveryByBlockId["u-retry-1"]).toBe("read");
  expect(selectQueuedTrayItems(store.getSnapshot())).toEqual([]);

  recordLocal(store, "msg:cancel000002", "check logs", "2026-12-10T10:02:01.000Z");
  pushQueueUpdate(store, 5, [{ id: "cl_q_c2", text: "check logs", timestamp: null }]);
  pushQueueUpdate(store, 6, []);
  recordLocal(store, "msg:retry0000002", "check logs", "2026-12-10T10:02:02.000Z", "delivered");
  pushOwnerAppended(store, 7, "u-retry-2", "check logs");
  expect(store.getSnapshot().deliveryByBlockId["u-retry-2"]).toBe("read");
  expect(selectQueuedTrayItems(store.getSnapshot())).toEqual([]);

  recordLocal(store, "msg:cancel000003", "tail errors", "2026-12-10T10:03:01.000Z");
  pushQueueUpdate(store, 8, [{ id: "cl_q_c3", text: "tail errors", timestamp: null }]);
  pushQueueUpdate(store, 9, []);
  store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_blocks_appended", seq: 10, serverTime: "2026-12-10T10:03:03.000Z",
    agentId: AGENT_ID, sessionId: SESSION_ID, blocks: [makeAssistantBlock("a2", "still working")],
  }));
  pushOwnerAppended(store, 11, "u-term-3", "tail errors");
  expect(store.getSnapshot().deliveryByBlockId["u-term-3"]).toBeUndefined();
});

it("does not merge an image-only queued message with a text-and-image queue item or cross-pair 1 vs 2 images", () => {
  const store = createConversationStore();
  store.applyInitialPage(makePage({ seq: 1, blocks: [makeAssistantBlock("a1", "working")] }));

  const pureImg = recordLocal(store, "msg:pureimg00001", "", "2026-12-10T10:01:01.000Z", "queued", 1);
  const oneImg = recordLocal(store, "msg:sameimg00001", "请看报错", "2026-12-10T10:01:02.000Z", "queued", 1);
  const twoImg = recordLocal(store, "msg:sameimg00002", "请看报错", "2026-12-10T10:01:03.000Z", "queued", 2);

  pushQueueUpdate(store, 2, [{ id: "cl_q_two", text: "[Image #2] [Image #3] 请看报错", timestamp: null }]);
  expect(store.getSnapshot().trackedMessages.map((m) => [m.messageId, m.matchedQueueId])).toEqual([
    [pureImg, null], [oneImg, null], [twoImg, "cl_q_two"],
  ]);

  pushQueueUpdate(store, 3, [
    { id: "cl_q_two", text: "[Image #2] [Image #3] 请看报错", timestamp: null },
    { id: "cl_q_one", text: "[Image #1] 请看报错", timestamp: null },
    { id: "cl_q_pure", text: "[Image #4]", timestamp: null },
  ]);
  expect(store.getSnapshot().trackedMessages.map((m) => [m.messageId, m.matchedQueueId])).toEqual([
    [pureImg, "cl_q_pure"], [oneImg, "cl_q_one"], [twoImg, "cl_q_two"],
  ]);
});
