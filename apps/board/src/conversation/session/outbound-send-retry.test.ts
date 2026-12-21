import {
  AgentIdSchema,
  GetConversationOutputSchema,
  OutboundMessageIdSchema,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { selectQueuedTrayItems } from "./conversation-queue-view.ts";
import { createConversationStore } from "./conversation-store.ts";
import { generateOutboundMessageId, isRetryableSendError } from "./outbound-send-retry.ts";

it("generates valid unique OutboundMessageIds and classifies retryable send errors", () => {
  const id1 = generateOutboundMessageId();
  const id2 = generateOutboundMessageId();
  expect(OutboundMessageIdSchema.safeParse(id1).success).toBe(true);
  expect(OutboundMessageIdSchema.safeParse(id2).success).toBe(true);
  expect(id1).not.toBe(id2);

  for (const code of [
    "TERMINAL_NOT_READY",
    "MACHINE_UNREACHABLE",
    "BACKEND_UNAVAILABLE",
    "MACHINE_BUSY_TIMEOUT",
    "CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE",
    "NETWORK_ERROR",
    "RATE_LIMITED",
  ] as const) {
    expect(isRetryableSendError(code), code).toBe(true);
  }

  for (const code of [
    "AGENT_STATUS_NOT_SENDABLE",
    "AGENT_NOT_FOUND",
    "IMAGE_ATTACHMENT_NOT_FOUND",
    "INVALID_INPUT",
    "FORBIDDEN",
    "INTERNAL_ERROR",
    "UNAUTHORIZED",
    "UNKNOWN_ERROR",
  ] as const) {
    expect(isRetryableSendError(code), code).toBe(false);
  }
});

it("transitions retrying message in-place on resolve, supports cancel removal, and keeps unverified tracking", () => {
  const store = createConversationStore();
  store.applyInitialPage(
    GetConversationOutputSchema.parse({
      agentId: "m1:t1",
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

  const msgA = OutboundMessageIdSchema.parse("msg:retry00000000a");
  const msgB = OutboundMessageIdSchema.parse("msg:retry00000000b");
  store.addRetryingOutboundMessage({ messageId: msgA, text: "Auto retry me", imageCount: 0 });
  store.addRetryingOutboundMessage({ messageId: msgB, text: "Cancel me", imageCount: 1 });

  expect(selectQueuedTrayItems(store.getSnapshot())).toEqual([
    expect.objectContaining({ key: `outbound:${msgA}`, text: "Auto retry me", retrying: true, retryMessageId: msgA }),
    expect.objectContaining({ key: `outbound:${msgB}`, text: "Cancel me", retrying: true, retryMessageId: msgB }),
  ]);

  store.removeRetryingOutboundMessage(msgB);
  expect(selectQueuedTrayItems(store.getSnapshot()).map((i) => i.key)).toEqual([`outbound:${msgA}`]);

  store.resolveRetryingOutboundMessage(
    msgA,
    {
      messageId: msgA,
      agentId: AgentIdSchema.parse("m1:t1"),
      deliveryState: "delivered",
      deliveryTracking: "unverified",
      deliveryTrackingReason: "session_locate_unavailable",
      sentAt: "2026-12-20T10:00:02.000Z",
      imageCount: 0,
    },
    "Auto retry me",
  );

  const items = selectQueuedTrayItems(store.getSnapshot());
  expect(items).toEqual([
    expect.objectContaining({
      key: `outbound:${msgA}`,
      text: "Auto retry me",
      deliveryState: "delivered",
      deliveryTracking: "unverified",
      deliveryTrackingReason: "session_locate_unavailable",
    }),
  ]);
  expect(items[0]?.retrying).toBeUndefined();
});
