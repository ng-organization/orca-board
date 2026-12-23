import {
  ConversationEventSchema,
  GetConversationOutputSchema,
  OutboundMessageIdSchema,
  type ConversationBlock,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { createConversationStore } from "./conversation-store.ts";

function makeAssistantBlock(id: string, text: string): ConversationBlock {
  return {
    id, sessionId: "sess-1", timestamp: "2026-12-07T10:00:00.000Z",
    kind: "assistant_reply", text, isError: false, truncated: false, outputId: null,
  };
}

function makeToolBlock(status: "running" | "succeeded", outputPreview: string | null) {
  return {
    id: "t1", sessionId: "sess-1", timestamp: "2026-12-07T10:01:02.000Z",
    kind: "tool_call" as const, toolCallId: "call_1", toolName: "Edit", status, summary: "Edit file",
    inputPreview: null, inputTruncated: false, inputOutputId: null, fileDiff: null,
    outputPreview, outputTruncated: false, outputTotalBytes: outputPreview !== null ? outputPreview.length : null, outputId: null,
  };
}

function makeConversationPage(blocks: ConversationBlock[], olderCursor: string | null) {
  return GetConversationOutputSchema.parse({
    agentId: "m1:t1", serverTime: "2026-12-07T10:01:00.000Z", conversationSeq: 2,
    hasPreviousSessions: false, mode: "conversation", sessionId: "sess-1",
    isCurrentSession: true, blocks, olderCursor, hasMoreOlder: olderCursor !== null,
  });
}

it("loads initial page, prepends older blocks without duplicates, and updates blocks live", () => {
  const store = createConversationStore();
  store.applyInitialPage(
    makeConversationPage(
      [makeAssistantBlock("b2", "second")],
      "cur1.page1payload.0123456789abcdef",
    ),
  );
  expect(store.getSnapshot().blocks.map((b) => b.id)).toEqual(["b2"]);

  store.prependOlderPage(
    makeConversationPage([makeAssistantBlock("b1", "first"), makeAssistantBlock("b2", "dup")], null),
  );
  expect(store.getSnapshot().blocks.map((b) => b.id)).toEqual(["b1", "b2"]);
  expect(store.getSnapshot().hasMoreOlder).toBe(false);

  expect(
    store.applyEvent(
      ConversationEventSchema.parse({
        kind: "conversation_blocks_appended",
        seq: 3,
        serverTime: "2026-12-07T10:01:02.000Z",
        agentId: "m1:t1",
        sessionId: "sess-1",
        blocks: [makeToolBlock("running", null)],
      }),
    ),
  ).toBe("applied");

  expect(
    store.applyEvent(
      ConversationEventSchema.parse({
        kind: "conversation_block_updated",
        seq: 4,
        serverTime: "2026-12-07T10:01:03.000Z",
        agentId: "m1:t1",
        sessionId: "sess-1",
        block: makeToolBlock("succeeded", "ok"),
      }),
    ),
  ).toBe("applied");
  expect(store.getSnapshot().blocks[2]).toEqual(
    expect.objectContaining({ kind: "tool_call", status: "succeeded", outputPreview: "ok" }),
  );
});

it("tracks outbound messages through queued/delivered to read and deduplicates matched blocks", () => {
  const store = createConversationStore();
  store.applyInitialPage(
    GetConversationOutputSchema.parse({
      agentId: "m1:t1", serverTime: "2026-12-07T10:01:00.000Z", conversationSeq: 1,
      hasPreviousSessions: false, mode: "empty", sessionId: null, isCurrentSession: true,
      blocks: [], olderCursor: null, hasMoreOlder: false,
    }),
  );

  const msgId = OutboundMessageIdSchema.parse("msg:abc123456789");
  store.recordOutboundMessage({
    messageId: msgId, text: "Check tests", imageCount: 1,
    sentAt: "2026-12-07T10:01:01.000Z", deliveryState: "queued",
  });
  expect(store.getSnapshot().trackedMessages[0]?.deliveryState).toBe("queued");

  store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_delivery_updated", seq: 2, serverTime: "2026-12-07T10:01:02.000Z",
    agentId: "m1:t1", messageId: msgId, deliveryState: "delivered", matchedBlockId: null,
  }));
  expect(store.getSnapshot().trackedMessages[0]?.deliveryState).toBe("delivered");

  store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_blocks_appended", seq: 3, serverTime: "2026-12-07T10:01:03.000Z",
    agentId: "m1:t1", sessionId: "sess-1",
    blocks: [{
      id: "u1", sessionId: "sess-1", timestamp: "2026-12-07T10:01:03.000Z",
      kind: "owner_message", text: "Check tests", imageCount: 1, truncated: false, outputId: null,
    }],
  }));
  store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_delivery_updated", seq: 4, serverTime: "2026-12-07T10:01:04.000Z",
    agentId: "m1:t1", messageId: msgId, deliveryState: "read", matchedBlockId: "u1",
  }));

  expect(store.getSnapshot().trackedMessages).toHaveLength(0);
  expect(store.getSnapshot().deliveryByBlockId["u1"]).toBe("read");
});

it("handles session switches and triggers reload on conversation_reset", () => {
  const store = createConversationStore();
  store.applyInitialPage(makeConversationPage([makeAssistantBlock("b1", "hi")], null));

  expect(
    store.applyEvent(ConversationEventSchema.parse({
      kind: "conversation_session_switched", seq: 3, serverTime: "2026-12-07T10:02:00.000Z",
      agentId: "m1:t1", previousSessionId: "sess-1", sessionId: "sess-2",
      divider: {
        id: "div-2", sessionId: "sess-2", timestamp: "2026-12-07T10:02:00.000Z",
        kind: "divider", reason: "session_switched", summary: null, previousSessionId: "sess-1",
      },
    })),
  ).toBe("applied");
  expect(store.getSnapshot().sessionId).toBe("sess-2");
  expect(store.getSnapshot().hasPreviousSessions).toBe(true);

  expect(
    store.applyEvent(ConversationEventSchema.parse({
      kind: "conversation_reset", seq: 5, serverTime: "2026-12-07T10:03:00.000Z",
      agentId: "m1:t1", reason: "file_rotated", sessionId: "sess-2",
    })),
  ).toBe("reload_required");
});

it("does not leave a duplicate pending bubble when SSE arrives before recordOutboundMessage", () => {
  const store = createConversationStore();
  store.applyInitialPage(makeConversationPage([makeAssistantBlock("b1", "hi")], null));
  const msgId = OutboundMessageIdSchema.parse("msg:race12345678");

  store.applyEvent(
    ConversationEventSchema.parse({
      kind: "conversation_blocks_appended",
      seq: 3,
      serverTime: "2026-12-07T10:02:00.000Z",
      agentId: "m1:t1",
      sessionId: "sess-1",
      blocks: [{
        id: "u-race", sessionId: "sess-1", timestamp: "2026-12-07T10:02:00.000Z",
        kind: "owner_message", text: "Fast message", imageCount: 0,
        outboundMessageId: msgId, deliveryState: "read", truncated: false, outputId: null,
      }],
    }),
  );
  store.applyEvent(
    ConversationEventSchema.parse({
      kind: "conversation_delivery_updated",
      seq: 4,
      serverTime: "2026-12-07T10:02:01.000Z",
      agentId: "m1:t1",
      messageId: msgId,
      deliveryState: "read",
      matchedBlockId: "u-race",
    }),
  );

  store.recordOutboundMessage({
    messageId: msgId, text: "Fast message", imageCount: 0,
    sentAt: "2026-12-07T10:02:00.000Z", deliveryState: "delivered",
  });

  expect(store.getSnapshot().trackedMessages).toHaveLength(0);
  expect(store.getSnapshot().deliveryByBlockId["u-race"]).toBe("read");
});

it("reconciles pending outbound message against reloaded owner blocks without outboundMessageId without matching older duplicates", () => {
  const store = createConversationStore();
  const oldOwnerBlock: ConversationBlock = {
    id: "u-old", sessionId: "sess-1", timestamp: "2026-12-07T10:00:00.000Z",
    kind: "owner_message", text: "Repeat me", imageCount: 0, truncated: false, outputId: null,
  };
  store.applyInitialPage(makeConversationPage([oldOwnerBlock], null));

  const msgId = OutboundMessageIdSchema.parse("msg:reload123456");
  store.recordOutboundMessage({
    messageId: msgId, text: "Repeat me", imageCount: 0,
    sentAt: "2026-12-07T10:05:00.000Z", deliveryState: "delivered",
  });

  store.applyResyncedPage(makeConversationPage([oldOwnerBlock], null));
  expect(store.getSnapshot().trackedMessages).toHaveLength(1);
  expect(store.getSnapshot().deliveryByBlockId["u-old"]).toBeUndefined();

  const newOwnerBlock: ConversationBlock = {
    id: "u-new", sessionId: "sess-1", timestamp: "2026-12-07T10:05:01.000Z",
    kind: "owner_message", text: "Repeat me", imageCount: 0, truncated: false, outputId: null,
  };
  store.applyResyncedPage(makeConversationPage([oldOwnerBlock, newOwnerBlock], null));
  expect(store.getSnapshot().trackedMessages).toHaveLength(0);
  expect(store.getSnapshot().deliveryByBlockId["u-new"]).toBe("read");
  expect(store.getSnapshot().deliveryByBlockId["u-old"]).toBeUndefined();
});

it("marks refreshingCached on applyCachedPage and settles versions/flag on fresh initial page or error", () => {
  const store = createConversationStore();
  const cachedPage = makeConversationPage([makeAssistantBlock("b1", "cached")], null);
  store.applyCachedPage(cachedPage);
  expect(store.getSnapshot().refreshingCached).toBe(true);
  expect(store.getSnapshot().blocks.map((b) => b.id)).toEqual(["b1"]);
  const contentBefore = store.getSnapshot().liveContentVersion;
  const appendBefore = store.getSnapshot().liveAppendVersion;

  store.applyInitialPage(
    makeConversationPage([makeAssistantBlock("b1", "cached"), makeAssistantBlock("b2", "fresh")], null),
  );
  expect(store.getSnapshot().refreshingCached).toBe(false);
  expect(store.getSnapshot().liveContentVersion).toBe(contentBefore + 1);
  expect(store.getSnapshot().liveAppendVersion).toBe(appendBefore + 1);

  store.applyCachedPage(cachedPage);
  expect(store.getSnapshot().refreshingCached).toBe(true);
  store.setError("NETWORK_ERROR");
  expect(store.getSnapshot().refreshingCached).toBe(false);
  expect(store.getSnapshot().errorCode).toBe("NETWORK_ERROR");
});

it("adopts restarted seq and authoritative blocks when applyResyncedPage recovers from a recycled tail", () => {
  const store = createConversationStore();
  store.applyInitialPage({
    ...makeConversationPage([makeAssistantBlock("b1", "v1"), makeAssistantBlock("b2", "x")], null),
    conversationSeq: 10,
  });

  store.applyResyncedPage({
    ...makeConversationPage([makeAssistantBlock("b1", "v2-updated"), makeAssistantBlock("b2", "x"), makeAssistantBlock("b3", "written-during-disconnect")], null),
    conversationSeq: 0,
  });
  expect(store.getSnapshot().conversationSeq).toBe(0);
  expect(store.getSnapshot().refreshingCached).toBe(false);
  expect(store.getSnapshot().blocks.map((b) => (b.kind === "assistant_reply" ? `${b.id}:${b.text}` : ""))).toEqual([
    "b1:v2-updated", "b2:x", "b3:written-during-disconnect",
  ]);
  expect(store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_blocks_appended", seq: 1, serverTime: "2026-12-07T10:01:04.000Z",
    agentId: "m1:t1", sessionId: "sess-1", blocks: [makeAssistantBlock("b4", "live-after-reconnect")],
  }))).toBe("applied");

  store.applyResyncedPage({
    ...makeConversationPage([makeAssistantBlock("b5", "new-window-1"), makeAssistantBlock("b6", "new-window-2")], null),
    conversationSeq: 0,
  });
  expect(store.getSnapshot().conversationSeq).toBe(0);
  expect(store.getSnapshot().blocks.map((b) => b.id)).toEqual(["b5", "b6"]);
});

it("does not merge a newly sent image message into a pre-existing plain-text block within 15s or cross-claim 1 vs 2 images", () => {
  const store = createConversationStore();
  const recentPlain: ConversationBlock = {
    id: "u-pre-plain", sessionId: "sess-1", timestamp: "2026-12-07T10:00:55.000Z",
    kind: "owner_message", text: "相同文字", imageCount: 0, truncated: false, outputId: null,
  };
  store.applyCachedPage(makeConversationPage([recentPlain], "cur1.page1payload.0123456789abcdef"));
  store.applyInitialPage(makeConversationPage([recentPlain], "cur1.page1payload.0123456789abcdef"));
  store.prependOlderPage(makeConversationPage([{ ...recentPlain, id: "u-older-plain" }], null));
  store.applyResyncedPage(makeConversationPage([{ ...recentPlain, id: "u-older-plain" }, recentPlain], null));

  const coldStore = createConversationStore();
  coldStore.applyInitialPage(makeConversationPage([recentPlain], null));
  coldStore.recordOutboundMessage({
    messageId: OutboundMessageIdSchema.parse("msg:coldimg11581"), text: "相同文字", imageCount: 1,
    sentAt: "2026-12-07T10:01:00.000Z", deliveryState: "delivered",
  });
  expect(coldStore.getSnapshot().trackedMessages).toHaveLength(1);
  expect(coldStore.getSnapshot().deliveryByBlockId["u-pre-plain"]).toBeUndefined();

  const msg1 = OutboundMessageIdSchema.parse("msg:img1158one01");
  const msg2 = OutboundMessageIdSchema.parse("msg:img1158two02");
  store.recordOutboundMessage({
    messageId: msg1, text: "相同文字", imageCount: 1, sentAt: "2026-12-07T10:01:00.000Z", deliveryState: "delivered",
  });
  store.recordOutboundMessage({
    messageId: msg2, text: "相同文字", imageCount: 2, sentAt: "2026-12-07T10:01:01.000Z", deliveryState: "delivered",
  });
  expect(store.getSnapshot().trackedMessages.map((m) => m.messageId)).toEqual([msg1, msg2]);
  expect(store.getSnapshot().deliveryByBlockId["u-pre-plain"]).toBeUndefined();

  store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_blocks_appended", seq: 3, serverTime: "2026-12-07T10:01:02.000Z",
    agentId: "m1:t1", sessionId: "sess-1",
    blocks: [{
      id: "u-new-two", sessionId: "sess-1", timestamp: "2026-12-07T10:01:01.000Z",
      kind: "owner_message", text: "[Image #2] [Image #3] 相同文字", imageCount: 2, truncated: false, outputId: null,
    }],
  }));
  expect(store.getSnapshot().trackedMessages.map((m) => m.messageId)).toEqual([msg1]);
  expect(store.getSnapshot().deliveryByBlockId["u-new-two"]).toBe("read");

  store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_blocks_appended", seq: 4, serverTime: "2026-12-07T10:01:03.000Z",
    agentId: "m1:t1", sessionId: "sess-1",
    blocks: [{
      id: "u-new-one", sessionId: "sess-1", timestamp: "2026-12-07T10:01:00.000Z",
      kind: "owner_message", text: "[Image #1] 相同文字", imageCount: 1, truncated: false, outputId: null,
    }],
  }));
  expect(store.getSnapshot().trackedMessages).toHaveLength(0);
  expect(store.getSnapshot().deliveryByBlockId).toEqual({ "u-new-two": "read", "u-new-one": "read" });
});
