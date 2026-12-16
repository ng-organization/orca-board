import { eventIterator } from "@orpc/contract";
import { expect, it } from "vitest";
import {
  CONVERSATION_STREAM_MIN_INTERVAL_MS,
  ConversationEventSchema,
  ConversationQueueUpdatedEventSchema,
  SubscribeConversationInputSchema,
  shouldApplyConversationEvent,
  type ConversationBlock,
  type ConversationEvent,
} from "../index.ts";

const TS1 = "2026-12-07T08:00:00Z";
const TS2 = "2026-12-07T08:05:00Z";
const SESSION_1 = "sess-001";
const SESSION_2 = "sess-002";

const OWNER_BLOCK: ConversationBlock = {
  kind: "owner_message",
  id: "blk-1",
  sessionId: SESSION_2,
  timestamp: TS1,
  text: "Please check the failing test",
  imageCount: 1,
  truncated: false,
  outputId: null,
  deliveryState: "read",
  outboundMessageId: "msg:0194b8c2a1f04e7b",
};

const EDIT_TOOL_BLOCK: ConversationBlock = {
  kind: "tool_call",
  id: "blk-3",
  sessionId: SESSION_2,
  timestamp: TS1,
  toolCallId: "toolu_01",
  toolName: "Edit",
  status: "succeeded",
  summary: "src/app.ts",
  inputPreview: "replace line 10",
  inputTruncated: false,
  inputOutputId: null,
  fileDiff: {
    path: "src/app.ts",
    before: "const ok = false;",
    after: "const ok = true;",
    truncated: false,
    outputId: null,
  },
  outputPreview: "Updated 1 line",
  outputTruncated: false,
  outputTotalBytes: 14,
  outputId: null,
};

const RESET_EVENT: ConversationEvent = {
  kind: "conversation_reset",
  seq: 0,
  serverTime: TS1,
  agentId: "m1:t1",
  reason: "resync",
  sessionId: SESSION_2,
};

const APPEND_EVENT: ConversationEvent = {
  kind: "conversation_blocks_appended",
  seq: 1,
  serverTime: TS1,
  agentId: "m1:t1",
  sessionId: SESSION_2,
  blocks: [OWNER_BLOCK],
};

const UPDATE_EVENT: ConversationEvent = {
  kind: "conversation_block_updated",
  seq: 2,
  serverTime: TS1,
  agentId: "m1:t1",
  sessionId: SESSION_2,
  block: EDIT_TOOL_BLOCK,
};

const DELIVERY_EVENT: ConversationEvent = {
  kind: "conversation_delivery_updated",
  seq: 3,
  serverTime: TS1,
  agentId: "m1:t1",
  messageId: "msg:0194b8c2a1f04e7b",
  deliveryState: "read",
  matchedBlockId: "blk-1",
};

const SWITCH_EVENT: ConversationEvent = {
  kind: "conversation_session_switched",
  seq: 4,
  serverTime: TS2,
  agentId: "m1:t1",
  previousSessionId: SESSION_1,
  sessionId: SESSION_2,
  divider: {
    kind: "divider",
    id: "blk-sw",
    sessionId: SESSION_2,
    timestamp: TS2,
    reason: "session_switched",
    summary: null,
    previousSessionId: SESSION_1,
  },
};

const ALL_STREAM_EVENTS: readonly ConversationEvent[] = [
  RESET_EVENT,
  APPEND_EVENT,
  UPDATE_EVENT,
  DELIVERY_EVENT,
  SWITCH_EVENT,
];

it("validates stream events, rejects malformed variants, and enforces continuity", async () => {
  expect(CONVERSATION_STREAM_MIN_INTERVAL_MS).toBe(300);
  expect(SubscribeConversationInputSchema.safeParse({ agentId: "m1:t1", afterSeq: 0 }).success).toBe(true);
  expect(SubscribeConversationInputSchema.safeParse({ agentId: "m1:t1", afterSeq: -1 }).success).toBe(false);

  for (const ev of ALL_STREAM_EVENTS) {
    expect(ConversationEventSchema.safeParse(ev).success).toBe(true);
  }

  const badEvents: readonly unknown[] = [
    { kind: "conversation_delivery_updated", seq: 3, serverTime: TS1, agentId: "m1:t1", messageId: "msg:0194b8c2a1f04e7b", deliveryState: "delivered", matchedBlockId: "blk-1" },
    { kind: "conversation_blocks_appended", seq: 1, serverTime: TS1, agentId: "m1:t1", sessionId: SESSION_2, blocks: [] },
    { kind: "conversation_blocks_appended", seq: 1, serverTime: TS1, agentId: "m1:t1", sessionId: SESSION_1, blocks: [OWNER_BLOCK] },
    { kind: "conversation_block_updated", seq: 2, serverTime: TS1, agentId: "m1:t1", sessionId: SESSION_1, block: EDIT_TOOL_BLOCK },
    { ...SWITCH_EVENT, divider: { ...SWITCH_EVENT.divider, reason: "compacted", previousSessionId: null } },
  ];
  for (const bad of badEvents) {
    expect(ConversationEventSchema.safeParse(bad).success).toBe(false);
  }

  expect(shouldApplyConversationEvent(RESET_EVENT, 5)).toEqual({ apply: true, nextSeq: 0, reload: true });
  expect(shouldApplyConversationEvent(APPEND_EVENT, 0)).toEqual({ apply: true, nextSeq: 1, reload: false });
  expect(shouldApplyConversationEvent(APPEND_EVENT, 1)).toEqual({ apply: false, nextSeq: 1, reload: false });
  expect(shouldApplyConversationEvent(UPDATE_EVENT, 0)).toEqual({ apply: false, nextSeq: 0, reload: true });
  expect(shouldApplyConversationEvent(APPEND_EVENT, null)).toEqual({ apply: false, nextSeq: null, reload: true });

  const streamSchema = eventIterator(ConversationEventSchema);
  async function* makeStream(): AsyncGenerator<ConversationEvent, void, void> {
    for (const ev of ALL_STREAM_EVENTS) {
      await Promise.resolve();
      yield ev;
    }
  }
  const validated = await streamSchema["~standard"].validate(makeStream());
  expect("value" in validated).toBe(true);
});

it("rejects duplicate queuedMessages ids in ConversationQueueUpdatedEventSchema", () => {
  const duplicate = ConversationQueueUpdatedEventSchema.safeParse({
    kind: "conversation_queue_updated",
    seq: 2,
    serverTime: TS1,
    agentId: "m1:t1",
    sessionId: SESSION_2,
    queuedMessages: [
      { id: "cl_q_10_0", text: "First", timestamp: TS1 },
      { id: "cl_q_10_0", text: "Duplicate id", timestamp: TS2 },
    ],
  });
  expect(duplicate.success).toBe(false);
});
