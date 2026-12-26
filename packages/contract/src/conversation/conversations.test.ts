import { describe, expect, it } from "vitest";
import {
  CONVERSATION_MAX_PAGE_LIMIT,
  CONVERSATION_OUTPUT_MAX_BYTES,
  CONVERSATION_OUTPUT_MIN_BYTES,
  ConversationBlockIdSchema,
  ConversationBlockSchema,
  ConversationCursorSchema,
  ConversationSessionIdSchema,
  GetConversationInputSchema,
  GetConversationOutputInputSchema,
  GetConversationOutputOutputSchema,
  GetConversationOutputSchema,
  ImageAttachmentIdSchema,
  ListConversationSessionsInputSchema,
  ListConversationSessionsOutputSchema,
  OutboundMessageIdSchema,
  OutputRefIdSchema,
  SESSION_LOCATE_MISS_REASONS,
  SessionLocateMissReasonSchema,
  type ConversationBlock,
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

const THINKING_BLOCK: ConversationBlock = {
  kind: "thinking",
  id: "blk-2",
  sessionId: SESSION_2,
  timestamp: TS1,
  text: "Reviewing test output...",
  truncated: true,
  outputId: "out-think-1",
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

const BASH_TOOL_BLOCK: ConversationBlock = {
  kind: "tool_call",
  id: "blk-4",
  sessionId: SESSION_2,
  timestamp: TS1,
  toolCallId: "toolu_02",
  toolName: "Bash",
  status: "succeeded",
  summary: "pnpm test",
  inputPreview: null,
  inputTruncated: false,
  inputOutputId: null,
  fileDiff: null,
  outputPreview: "PASS ... (truncated)",
  outputTruncated: true,
  outputTotalBytes: 120_000,
  outputId: "out-bash-2",
};

const REPLY_BLOCK: ConversationBlock = {
  kind: "assistant_reply",
  id: "blk-5",
  sessionId: SESSION_2,
  timestamp: TS2,
  text: "Fixed and verified.",
  isError: false,
  truncated: false,
  outputId: null,
};

const COMPACT_DIVIDER: ConversationBlock = {
  kind: "divider",
  id: "blk-6",
  sessionId: SESSION_2,
  timestamp: TS2,
  reason: "compacted",
  summary: "Prior context compacted",
  previousSessionId: null,
};

const UNREADABLE_BLOCK: ConversationBlock = {
  kind: "unreadable",
  id: "blk-7",
  sessionId: SESSION_2,
  timestamp: null,
  count: 2,
};

const VALID_BLOCKS: readonly ConversationBlock[] = [
  OWNER_BLOCK,
  THINKING_BLOCK,
  EDIT_TOOL_BLOCK,
  BASH_TOOL_BLOCK,
  REPLY_BLOCK,
  COMPACT_DIVIDER,
  UNREADABLE_BLOCK,
];

describe("Segment 3 opaque identifiers and normalized conversation blocks", () => {
  it("accepts safe opaque ids and rejects path traversal, slashes, whitespace, and bad prefixes", () => {
    expect(ConversationSessionIdSchema.safeParse("550e8400-e29b-41d4-a716-446655440000").success).toBe(true);
    expect(ConversationBlockIdSchema.safeParse("blk_1:0").success).toBe(true);
    expect(
      ConversationCursorSchema.safeParse(
        "cur1.opaqueHandle1234.0123456789abcdef0123456789abcdef",
      ).success,
    ).toBe(true);
    expect(OutputRefIdSchema.safeParse("tool-out_42").success).toBe(true);
    expect(ImageAttachmentIdSchema.safeParse("img:0194b8c2a1f04e7b").success).toBe(true);
    expect(OutboundMessageIdSchema.safeParse("msg:0194b8c2a1f04e7b").success).toBe(true);

    for (const bad of ["", "../etc", "a/b", "a..b", "has space", "bad\nid"]) {
      expect(ConversationSessionIdSchema.safeParse(bad).success).toBe(false);
      expect(ConversationBlockIdSchema.safeParse(bad).success).toBe(false);
      expect(OutputRefIdSchema.safeParse(bad).success).toBe(false);
    }
    for (const bad of ["", "bad/cursor", "has space", "a=b", "cGxhaW4tYmFzZTY0LWN1cnNvci10b2tlbi0xMjM0NTY"]) {
      expect(ConversationCursorSchema.safeParse(bad).success).toBe(false);
    }
    expect(ImageAttachmentIdSchema.safeParse("/tmp/pic.png").success).toBe(false);
    expect(OutboundMessageIdSchema.safeParse("img:0194b8c2a1f04e7b").success).toBe(false);
  });

  it("accepts all 6 whitelisted block kinds and rejects raw extra fields or invalid truncation pairs", () => {
    for (const block of VALID_BLOCKS) {
      expect(ConversationBlockSchema.safeParse(block).success).toBe(true);
    }
    const invalidBlocks: readonly unknown[] = [
      { ...OWNER_BLOCK, rawProviderLine: "{}" },
      { ...THINKING_BLOCK, truncated: true, outputId: null },
      { ...THINKING_BLOCK, truncated: false, outputId: "out-1" },
      { ...EDIT_TOOL_BLOCK, outputTruncated: true, outputId: null },
      { ...BASH_TOOL_BLOCK, outputTruncated: false, outputId: "out-bash-2" },
      { ...COMPACT_DIVIDER, reason: "compacted", previousSessionId: SESSION_1 },
      { ...UNREADABLE_BLOCK, count: 0 },
    ];
    for (const bad of invalidBlocks) {
      expect(ConversationBlockSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("conversations.get positive and negative schemas", () => {
  it("validates empty, paged conversation, and terminal_fallback modes", () => {
    expect(
      GetConversationInputSchema.safeParse({
        agentId: "m1:t1",
        sessionId: SESSION_1,
        beforeCursor: "cur1.opaqueHandle1234.0123456789abcdef0123456789abcdef",
        limit: CONVERSATION_MAX_PAGE_LIMIT,
      }).success,
    ).toBe(true);
    expect(GetConversationInputSchema.safeParse({ agentId: "m1:t1", limit: CONVERSATION_MAX_PAGE_LIMIT + 1 }).success).toBe(false);
    expect(
      GetConversationOutputSchema.safeParse({
        mode: "empty", agentId: "m1:t1", serverTime: TS1, conversationSeq: 0,
        sessionId: null, isCurrentSession: true, hasPreviousSessions: false,
        blocks: [], olderCursor: null, hasMoreOlder: false,
      }).success,
    ).toBe(true);
    expect(
      GetConversationOutputSchema.safeParse({
        mode: "conversation", agentId: "m1:t1", serverTime: TS2, conversationSeq: 9,
        sessionId: SESSION_2, isCurrentSession: true, hasPreviousSessions: true,
        blocks: VALID_BLOCKS,
        olderCursor: "cur1.prevPage4096.0123456789abcdef0123456789abcdef",
        hasMoreOlder: true,
      }).success,
    ).toBe(true);
    expect(
      GetConversationOutputSchema.safeParse({
        mode: "terminal_fallback", agentId: "m2:t3", serverTime: TS2, conversationSeq: 0,
        sessionId: null, isCurrentSession: true, hasPreviousSessions: false,
        fallbackReason: "unreadable_format", terminalId: "m2:t3",
      }).success,
    ).toBe(true);
  });

  it("rejects mismatched cursors, cross-session blocks, and cross-machine fallback", () => {
    const badOutputs: readonly unknown[] = [
      {
        mode: "conversation", agentId: "m1:t1", serverTime: TS2, conversationSeq: 1,
        sessionId: SESSION_2, isCurrentSession: true, hasPreviousSessions: false,
        blocks: [], olderCursor: null, hasMoreOlder: true,
      },
      {
        mode: "conversation", agentId: "m1:t1", serverTime: TS2, conversationSeq: 1,
        sessionId: SESSION_1, isCurrentSession: false, hasPreviousSessions: true,
        blocks: [OWNER_BLOCK], olderCursor: null, hasMoreOlder: false,
      },
      {
        mode: "terminal_fallback", agentId: "m1:t1", serverTime: TS2, conversationSeq: 0,
        sessionId: null, isCurrentSession: true, hasPreviousSessions: false,
        fallbackReason: "unreadable_format", terminalId: "m2:t1",
      },
    ];
    for (const bad of badOutputs) {
      expect(GetConversationOutputSchema.safeParse(bad).success).toBe(false);
    }
  });
});

it("validates optional emptyReason values and shared 6-category SessionLocateMissReasonSchema", () => {
  expect(
    GetConversationOutputSchema.safeParse({
      mode: "empty", agentId: "m1:t1", serverTime: TS1, conversationSeq: 0,
      sessionId: null, isCurrentSession: true, hasPreviousSessions: false,
      blocks: [], olderCursor: null, hasMoreOlder: false, emptyReason: "session_not_found", unknownReason: "transcript_missing",
    }).success,
  ).toBe(true);
  expect(
    GetConversationOutputSchema.safeParse({
      mode: "empty", agentId: "m1:t1", serverTime: TS1, conversationSeq: 0,
      sessionId: null, isCurrentSession: true, hasPreviousSessions: false,
      blocks: [], olderCursor: null, hasMoreOlder: false, emptyReason: "invalid_reason",
    }).success,
  ).toBe(false);
  for (const reason of SESSION_LOCATE_MISS_REASONS) {
    expect(SessionLocateMissReasonSchema.safeParse(reason).success).toBe(true);
  }
  expect(SessionLocateMissReasonSchema.safeParse("/Users/alice/.claude").success).toBe(false);
});

describe("conversations.listSessions and getOutput schemas", () => {
  it("validates ordered session lists, chunked output loading, and rejects inconsistencies", () => {
    expect(ListConversationSessionsInputSchema.safeParse({ agentId: "m1:t1" }).success).toBe(true);
    expect(
      ListConversationSessionsOutputSchema.safeParse({
        agentId: "m1:t1", serverTime: TS2, currentSessionId: SESSION_2,
        sessions: [
          { sessionId: SESSION_1, order: 1, startedAt: TS1, lastActivityAt: TS1, title: "Initial run", isCurrent: false },
          { sessionId: SESSION_2, order: 2, startedAt: TS1, lastActivityAt: TS2, title: null, isCurrent: true },
        ],
      }).success,
    ).toBe(true);
    expect(
      ListConversationSessionsOutputSchema.safeParse({
        agentId: "m1:t1", serverTime: TS2, currentSessionId: SESSION_2,
        sessions: [
          { sessionId: SESSION_1, order: 1, startedAt: TS2, lastActivityAt: TS1, title: null, isCurrent: false },
        ],
      }).success,
    ).toBe(false);
    expect(
      GetConversationOutputInputSchema.safeParse({
        agentId: "m1:t1", outputId: "out-bash-2", maxBytes: CONVERSATION_OUTPUT_MIN_BYTES,
      }).success,
    ).toBe(true);
    expect(
      GetConversationOutputInputSchema.safeParse({
        agentId: "m1:t1", outputId: "out-bash-2", maxBytes: CONVERSATION_OUTPUT_MAX_BYTES + 1,
      }).success,
    ).toBe(false);
    expect(
      GetConversationOutputOutputSchema.safeParse({
        agentId: "m1:t1", sessionId: SESSION_2, outputId: "out-bash-2", content: "chunk",
        byteOffset: 0, totalBytes: 120_000, hasMore: true,
        nextCursor: "cur1.nextChunk8192.0123456789abcdef0123456789abcdef",
      }).success,
    ).toBe(true);
    expect(
      GetConversationOutputOutputSchema.safeParse({
        agentId: "m1:t1", sessionId: SESSION_2, outputId: "out-1", content: "x",
        byteOffset: 0, totalBytes: 1, hasMore: false,
        nextCursor: "cur1.staleChunk01.0123456789abcdef0123456789abcdef",
      }).success,
    ).toBe(false);
  });
});
