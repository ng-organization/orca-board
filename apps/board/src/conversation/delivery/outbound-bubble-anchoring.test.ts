import { OutboundMessageIdSchema, type ConversationBlock } from "@orca-board/contract";
import { expect, it } from "vitest";
import { groupConversationBlocks } from "../activity/activity-grouping.ts";
import type { QueuedTrayItem } from "../session/conversation-queue-view.ts";
import { anchorPendingOutboundItems } from "./outbound-bubble-anchoring.ts";

const SESSION_ID = "sess-anchor-1158";

function ownerBlock(id: string, ts: string | null): ConversationBlock {
  return {
    id, sessionId: SESSION_ID, timestamp: ts, kind: "owner_message",
    text: id, imageCount: 0, truncated: false, outputId: null,
  };
}

function replyBlock(id: string, ts: string | null): ConversationBlock {
  return {
    id, sessionId: SESSION_ID, timestamp: ts, kind: "assistant_reply",
    text: id, isError: false, truncated: false, outputId: null,
  };
}

function thinkingBlock(id: string, ts: string | null): ConversationBlock {
  return {
    id, sessionId: SESSION_ID, timestamp: ts, kind: "thinking",
    text: id, truncated: false, outputId: null,
  };
}

function toolBlock(id: string, ts: string | null): ConversationBlock {
  return {
    id, sessionId: SESSION_ID, timestamp: ts, kind: "tool_call",
    toolCallId: `tc_${id}`, toolName: "Read", status: "succeeded", summary: id,
    inputPreview: null, inputTruncated: false, inputOutputId: null, fileDiff: null,
    outputPreview: null, outputTruncated: false, outputTotalBytes: null, outputId: null,
  };
}

function makePending(
  id: string,
  deliveryState: "queued" | "delivered",
  sentAt?: string,
  retrying = false,
): QueuedTrayItem {
  const msgId = OutboundMessageIdSchema.parse(id);
  return {
    key: `outbound:${msgId}`,
    testId: `outbound-msg-${msgId}`,
    badgeTestId: `delivery-badge-${msgId}`,
    text: id,
    imageCount: 1,
    deliveryState,
    ...(sentAt !== undefined ? { sentAt } : {}),
    ...(retrying ? { retrying: true, retryMessageId: msgId } : {}),
  };
}

it("anchors delivered unmatched bubble before later AI reply while keeping queued and retrying bubbles trailing", () => {
  const grouped = groupConversationBlocks([
    ownerBlock("u0", "2026-12-21T08:00:00.000Z"),
    replyBlock("a0", "2026-12-21T08:00:01.000Z"),
    replyBlock("a1", "2026-12-21T08:01:03.000Z"),
  ]);
  const delivered = makePending("msg:115800000101", "delivered", "2026-12-21T08:01:00.000Z");
  const queued = makePending("msg:115800000102", "queued");
  const retrying = makePending("msg:115800000103", "queued", undefined, true);

  const res = anchorPendingOutboundItems(grouped.items, [delivered, queued, retrying]);
  expect(res.leadingDelivered).toEqual([]);
  expect(res.afterItemDeliveredByIndex.get(1)).toEqual([delivered]);
  expect(res.trailingDelivered).toEqual([]);
  expect(res.trailingQueued).toEqual([queued, retrying]);
  expect(res.lastOwnerBlockId).toBeNull();
  expect(res.lastOwnerPendingKey).toBe(retrying.key);
});

it("places delivered bubble in leading bucket when all visible blocks are newer, and marks later owner block as last owner", () => {
  const grouped = groupConversationBlocks([
    replyBlock("a1", "2026-12-21T08:01:03.000Z"),
    ownerBlock("u2", "2026-12-21T08:02:00.000Z"),
  ]);
  const delivered = makePending("msg:115800000201", "delivered", "2026-12-21T08:01:00.000Z");

  const res = anchorPendingOutboundItems(grouped.items, [delivered]);
  expect(res.leadingDelivered).toEqual([delivered]);
  expect(res.trailingDelivered).toEqual([]);
  expect(res.lastOwnerBlockId).toBe("u2");
  expect(res.lastOwnerPendingKey).toBeNull();
});

it("rewinds across contiguous timestampless non-owner turn items when preceded by history <= sentAt", () => {
  const grouped = groupConversationBlocks([
    ownerBlock("u0", "2026-12-21T08:00:00.000Z"),
    replyBlock("a0", "2026-12-21T08:00:01.000Z"),
    thinkingBlock("th1", null),
    toolBlock("t1", null),
    replyBlock("a1", "2026-12-21T08:01:05.000Z"),
  ]);
  const delivered = makePending("msg:115800000301", "delivered", "2026-12-21T08:01:00.000Z");

  const res = anchorPendingOutboundItems(grouped.items, [delivered]);
  expect(res.afterItemDeliveredByIndex.get(1)).toEqual([delivered]);
  expect(res.afterItemDeliveredByIndex.get(3)).toBeUndefined();

  const withoutPreceding = groupConversationBlocks([
    toolBlock("t-lead", null),
    replyBlock("a1", "2026-12-21T08:01:05.000Z"),
  ]);
  const resNoPreceding = anchorPendingOutboundItems(withoutPreceding.items, [delivered]);
  expect(resNoPreceding.leadingDelivered).toEqual([]);
  expect(resNoPreceding.afterItemDeliveredByIndex.get(0)).toEqual([delivered]);
});

it("preserves stable order for multiple consecutive unmatched delivered items and missing or invalid sentAt", () => {
  const grouped = groupConversationBlocks([
    ownerBlock("u0", "2026-12-21T08:00:00.000Z"),
    replyBlock("a1", "2026-12-21T08:01:10.000Z"),
  ]);
  const d1 = makePending("msg:115800000401", "delivered", "2026-12-21T08:01:01.000Z");
  const d2 = makePending("msg:115800000402", "delivered", "2026-12-21T08:01:02.000Z");
  const dMissing = makePending("msg:115800000403", "delivered");
  const dInvalid = makePending("msg:115800000404", "delivered", "not-a-timestamp");
  const dAfter = makePending("msg:115800000405", "delivered", "2026-12-21T08:02:00.000Z");

  const res = anchorPendingOutboundItems(grouped.items, [d1, d2, dMissing, dInvalid, dAfter]);
  expect(res.afterItemDeliveredByIndex.get(0)).toEqual([d1, d2]);
  expect(res.trailingDelivered).toEqual([dMissing, dInvalid, dAfter]);
  expect(res.lastOwnerBlockId).toBeNull();
  expect(res.lastOwnerPendingKey).toBe(dAfter.key);
});
