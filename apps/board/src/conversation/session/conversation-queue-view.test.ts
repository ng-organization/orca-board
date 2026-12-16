import {
  ConversationEventSchema,
  GetConversationOutputSchema,
  OutboundMessageIdSchema,
  type ConversationBlock,
  type QueuedConversationMessage,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { selectQueuedTrayItems } from "./conversation-queue-view.ts";
import { createConversationStore, type ConversationStore } from "./conversation-store.ts";

const AGENT_ID = "m1:t1";
const SESSION_ID = "sess-1";

function makeAssistantBlock(id: string, text: string): ConversationBlock {
  return {
    id, sessionId: SESSION_ID, timestamp: "2026-12-10T10:00:00.000Z",
    kind: "assistant_reply", text, isError: false, truncated: false, outputId: null,
  };
}

function makeOwnerBlock(id: string, text: string, timestamp: string): ConversationBlock {
  return {
    id, sessionId: SESSION_ID, timestamp, kind: "owner_message",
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

function pushQueueUpdate(
  store: ConversationStore,
  seq: number,
  queuedMessages: readonly QueuedConversationMessage[],
): void {
  store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_queue_updated", seq, serverTime: "2026-12-10T10:01:05.000Z",
    agentId: AGENT_ID, sessionId: SESSION_ID, queuedMessages,
  }));
}

function pushOwnerAppended(store: ConversationStore, seq: number, id: string, text: string): void {
  store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_blocks_appended", seq, serverTime: "2026-12-10T10:01:06.000Z",
    agentId: AGENT_ID, sessionId: SESSION_ID,
    blocks: [makeOwnerBlock(id, text, "2026-12-10T10:01:06.000Z")],
  }));
}

it("pairs consecutive identical-text queued messages 1-to-1 without false deduplication", () => {
  const store = createConversationStore();
  store.applyInitialPage(makePage({ seq: 1, blocks: [makeAssistantBlock("a1", "working")] }));

  const msg1 = OutboundMessageIdSchema.parse("msg:dup000000001");
  const msg2 = OutboundMessageIdSchema.parse("msg:dup000000002");
  store.recordOutboundMessage({
    messageId: msg1, text: "run tests", imageCount: 0,
    sentAt: "2026-12-10T10:01:01.000Z", deliveryState: "queued",
  });
  store.recordOutboundMessage({
    messageId: msg2, text: "run tests", imageCount: 0,
    sentAt: "2026-12-10T10:01:02.000Z", deliveryState: "queued",
  });

  // First enqueue without outboundMessageId pairs only with msg1, leaving msg2 visible
  pushQueueUpdate(store, 2, [{ id: "cl_q_1", text: "run tests", timestamp: "2026-12-10T10:01:03.000Z" }]);
  expect(selectQueuedTrayItems(store.getSnapshot()).map((i) => i.testId)).toEqual([
    `outbound-msg-${msg1}`, `outbound-msg-${msg2}`,
  ]);

  // Second enqueue pairs with msg2
  pushQueueUpdate(store, 3, [
    { id: "cl_q_1", text: "run tests", timestamp: "2026-12-10T10:01:03.000Z" },
    { id: "cl_q_2", text: "run tests", timestamp: "2026-12-10T10:01:04.000Z" },
  ]);
  expect(selectQueuedTrayItems(store.getSnapshot())).toHaveLength(2);

  // First absorbed mid-turn while second remains queued
  pushQueueUpdate(store, 4, [{ id: "cl_q_2", text: "run tests", timestamp: "2026-12-10T10:01:04.000Z" }]);
  pushOwnerAppended(store, 5, "u-dup-1", "run tests");
  expect(store.getSnapshot().deliveryByBlockId["u-dup-1"]).toBe("read");
  expect(selectQueuedTrayItems(store.getSnapshot()).map((i) => i.testId)).toEqual([`outbound-msg-${msg2}`]);

  // Second consumed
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
    blocks: [{ ...makeAssistantBlock("old-a1", "old"), sessionId: "sess-old" }],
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
  store.recordOutboundMessage({
    messageId: msgFast, text: "Line A\r\nLine B", imageCount: 2,
    sentAt: "2026-12-10T10:01:01.000Z", deliveryState: "queued",
  });
  const msgSecond = OutboundMessageIdSchema.parse("msg:second000002");
  store.recordOutboundMessage({
    messageId: msgSecond, text: "Still queued", imageCount: 0,
    sentAt: "2026-12-10T10:01:02.000Z", deliveryState: "queued",
  });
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
