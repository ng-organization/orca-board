import {
  AgentIdSchema,
  ConversationEventSchema,
  GetConversationOutputSchema,
  type AgentId,
  type GetConversationOutput,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { createConversationPageCache } from "./conversation-page-cache.ts";
import { createConversationStore } from "./conversation-store.ts";

const TS = "2026-12-20T10:00:00.000Z";

function makePage(
  agentId: AgentId,
  seq: number,
  blocks: readonly { readonly id: string; readonly text: string }[],
  options?: { readonly isCurrentSession?: boolean; readonly sessionId?: string; readonly olderCursor?: string | null },
): GetConversationOutput {
  const sessionId = options?.sessionId ?? "sess-1";
  const olderCursor = options?.olderCursor ?? null;
  return GetConversationOutputSchema.parse({
    agentId,
    serverTime: TS,
    conversationSeq: seq,
    hasPreviousSessions: false,
    mode: "conversation",
    sessionId,
    isCurrentSession: options?.isCurrentSession ?? true,
    blocks: blocks.map((b) => ({
      id: b.id,
      sessionId,
      timestamp: TS,
      kind: "assistant_reply",
      text: b.text,
      isError: false,
      truncated: false,
      outputId: null,
    })),
    olderCursor,
    hasMoreOlder: olderCursor !== null,
  });
}

it("evicts the least recently used agent when exceeding maxEntries and refreshes order on get", () => {
  const cache = createConversationPageCache(2);
  const a = AgentIdSchema.parse("m1:t1");
  const b = AgentIdSchema.parse("m1:t2");
  const c = AgentIdSchema.parse("m1:t3");

  cache.set(a, makePage(a, 1, [{ id: "a1", text: "A" }]));
  cache.set(b, makePage(b, 1, [{ id: "b1", text: "B" }]));
  expect(cache.get(a)?.agentId).toBe(a);
  cache.set(c, makePage(c, 1, [{ id: "c1", text: "C" }]));

  expect(cache.size()).toBe(2);
  expect(cache.get(b)).toBeUndefined();
  expect(cache.get(a)?.agentId).toBe(a);
  expect(cache.get(c)?.agentId).toBe(c);
});

it("ignores historical non-current sessions so previous session views never pollute current cache", () => {
  const cache = createConversationPageCache(4);
  const a = AgentIdSchema.parse("m1:t1");
  const current = makePage(a, 3, [{ id: "cur-1", text: "current" }], { isCurrentSession: true, sessionId: "sess-cur" });
  const history = makePage(a, 1, [{ id: "old-1", text: "history" }], { isCurrentSession: false, sessionId: "sess-old" });

  cache.set(a, current);
  cache.set(a, history);

  const stored = cache.get(a);
  expect(stored?.mode).toBe("conversation");
  expect(stored?.sessionId).toBe("sess-cur");
});

it("invalidates stale writes after clear() via generation token", () => {
  const cache = createConversationPageCache(4);
  const a = AgentIdSchema.parse("m1:t1");
  const genBeforeClear = cache.getGeneration();
  cache.set(a, makePage(a, 2, [{ id: "b1", text: "before 401" }]), genBeforeClear);
  expect(cache.size()).toBe(1);

  cache.clear();
  expect(cache.size()).toBe(0);
  expect(cache.get(a)).toBeUndefined();

  // Late async response from before 401 must be discarded.
  cache.set(a, makePage(a, 3, [{ id: "b2", text: "late write" }]), genBeforeClear);
  expect(cache.size()).toBe(0);
  expect(cache.get(a)).toBeUndefined();

  // New session after re-auth writes normally with the new generation.
  const genAfterClear = cache.getGeneration();
  cache.set(a, makePage(a, 4, [{ id: "b3", text: "fresh session" }]), genAfterClear);
  expect(cache.get(a)?.conversationSeq).toBe(4);
});

it("projects live appended blocks into cache and truncates oversized history while resetting olderCursor", () => {
  const cache = createConversationPageCache(4);
  const a = AgentIdSchema.parse("m1:t1");
  const store = createConversationStore();
  const initial = makePage(a, 2, [{ id: "b1", text: "first" }, { id: "b2", text: "second" }], {
    olderCursor: "cur1.page1payload.0123456789abcdef",
  });
  cache.set(a, initial);
  store.applyInitialPage(initial);

  store.applyEvent(
    ConversationEventSchema.parse({
      kind: "conversation_blocks_appended",
      seq: 3,
      serverTime: TS,
      agentId: a,
      sessionId: "sess-1",
      blocks: [{
        id: "b3", sessionId: "sess-1", timestamp: TS,
        kind: "assistant_reply", text: "third", isError: false, truncated: false, outputId: null,
      }],
    }),
  );

  cache.updateFromSnapshot(a, store.getSnapshot(), 2, cache.getGeneration());
  const cached = cache.get(a);
  expect(cached).toMatchObject({
    mode: "conversation",
    conversationSeq: 3,
    olderCursor: null,
    hasMoreOlder: false,
  });
  expect(
    cached?.mode === "conversation" ? cached.blocks.map((b) => b.id) : [],
  ).toEqual(["b2", "b3"]);
});
