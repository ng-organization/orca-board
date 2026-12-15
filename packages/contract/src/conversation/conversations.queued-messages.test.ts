import { expect, it } from "vitest";
import {
  ConversationEventSchema,
  GetConversationOutputSchema,
  shouldApplyConversationEvent,
  type ConversationBlock,
} from "../index.ts";

const TS1 = "2026-12-07T08:00:00Z";
const TS2 = "2026-12-07T08:01:00Z";
const SESSION_ID = "sess-queue-001";

const BASE_BLOCK: ConversationBlock = {
  kind: "owner_message",
  id: "blk-1",
  sessionId: SESSION_ID,
  timestamp: TS1,
  text: "Initial owner prompt",
  imageCount: 0,
  truncated: false,
  outputId: null,
};

const BASE_CONVERSATION_OUTPUT = {
  mode: "conversation" as const,
  agentId: "m1:t1",
  serverTime: TS2,
  conversationSeq: 3,
  hasPreviousSessions: false,
  sessionId: SESSION_ID,
  isCurrentSession: true,
  blocks: [BASE_BLOCK],
  olderCursor: null,
  hasMoreOlder: false,
};

it("[AC-3] accepts whitelisted queuedMessages on conversations.get output and rejects extra fields", () => {
  const withQueue = GetConversationOutputSchema.safeParse({
    ...BASE_CONVERSATION_OUTPUT,
    queuedMessages: [
      { id: "q-1", text: "First queued line\nSecond queued line", timestamp: TS2 },
      { id: "q-2", text: "Second queued prompt", timestamp: TS2, outboundMessageId: "msg:0194b8c2a1f04e7b" },
    ],
  });
  expect(withQueue.success).toBe(true);

  const withEmptyQueue = GetConversationOutputSchema.safeParse({
    ...BASE_CONVERSATION_OUTPUT,
    queuedMessages: [],
  });
  expect(withEmptyQueue.success).toBe(true);

  const withExtraField = GetConversationOutputSchema.safeParse({
    ...BASE_CONVERSATION_OUTPUT,
    queuedMessages: [
      { id: "q-3", text: "Leaked extra field", timestamp: TS2, rawProviderRecord: "{}" },
    ],
  });
  expect(withExtraField.success).toBe(false);
});

it("[AC-3] validates conversation_queue_updated SSE events and enforces sequence continuity", () => {
  const queueUpdatedEvent: unknown = {
    kind: "conversation_queue_updated",
    seq: 5,
    serverTime: TS2,
    agentId: "m1:t1",
    sessionId: SESSION_ID,
    queuedMessages: [
      { id: "q-1", text: "Follow-up prompt", timestamp: TS2, outboundMessageId: "msg:0194b8c2a1f04e7b" },
    ],
  };
  const parsed = ConversationEventSchema.safeParse(queueUpdatedEvent);
  expect(parsed.success).toBe(true);
  if (!parsed.success) {
    throw new Error("expected valid conversation_queue_updated event");
  }

  expect(
    ConversationEventSchema.safeParse({
      kind: "conversation_queue_updated",
      seq: 6,
      serverTime: TS2,
      agentId: "m1:t1",
      sessionId: SESSION_ID,
      queuedMessages: [],
    }).success,
  ).toBe(true);

  expect(
    ConversationEventSchema.safeParse({
      kind: "conversation_queue_updated",
      seq: 7,
      serverTime: TS2,
      agentId: "m1:t1",
      sessionId: SESSION_ID,
      queuedMessages: [{ id: "q-1", text: "hi", timestamp: TS2, extraField: true }],
    }).success,
  ).toBe(false);

  expect(shouldApplyConversationEvent(parsed.data, 4)).toEqual({ apply: true, nextSeq: 5, reload: false });
  expect(shouldApplyConversationEvent(parsed.data, 5)).toEqual({ apply: false, nextSeq: 5, reload: false });
  expect(shouldApplyConversationEvent(parsed.data, 3)).toEqual({ apply: false, nextSeq: 3, reload: true });
  expect(shouldApplyConversationEvent(parsed.data, null)).toEqual({ apply: false, nextSeq: null, reload: true });
});
