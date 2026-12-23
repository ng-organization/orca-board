// 「可能不是最新的」和「查不到」的原因只属于当时那段对话：换会话、换成正常的一页、重置以后都不留下；缓存里照样带着。
import { AgentIdSchema, ConversationEventSchema, GetConversationOutputSchema, type GetConversationOutput } from "@orca-board/contract";
import { expect, it } from "vitest";
import { createConversationPageCache } from "./conversation-page-cache.ts";
import { createConversationStore } from "./conversation-store.ts";

const AGENT = AgentIdSchema.parse("m1:t1");
const AT = "2026-12-23T01:00:00.000Z";
const REPLY = { kind: "assistant_reply", id: "a1", sessionId: "sess-a", timestamp: AT, text: "看完日志", isError: false, truncated: false, outputId: null };
const TELEMETRY = { modelId: null, modelShortName: null, modelFullName: null, effort: null, contextUsage: null };

function page(extra: object): GetConversationOutput {
  return GetConversationOutputSchema.parse({
    mode: "conversation", agentId: AGENT, serverTime: AT, conversationSeq: 1, hasPreviousSessions: false, sessionId: "sess-a",
    isCurrentSession: true, blocks: [REPLY], olderCursor: null, hasMoreOlder: false, ...extra,
  });
}
const OUTDATED = { possiblyOutdated: { reason: "local_probe_failed" } } as const;

const switched = ConversationEventSchema.parse({
  kind: "conversation_session_switched", seq: 2, serverTime: AT, agentId: AGENT, previousSessionId: "sess-a", sessionId: "sess-b",
  divider: { kind: "divider", id: "sw1", sessionId: "sess-b", timestamp: AT, reason: "session_switched", summary: null, previousSessionId: "sess-a" },
});

it("换到新会话：「可能不是最新的」和上一段的原因都不留，用量写成还没回复过", () => {
  const store = createConversationStore();
  store.applyInitialPage(page({
    ...OUTDATED,
    telemetry: { ...TELEMETRY, contextUsageMissing: { status: "unknown", reason: "usage_record_not_found" }, modelUnknownReason: "local_probe_failed" },
  }));
  expect(store.getSnapshot().possiblyOutdated).toEqual({ reason: "local_probe_failed" });
  store.applyEvent(switched);
  expect(store.getSnapshot().possiblyOutdated).toBeNull();
  expect(store.getSnapshot().telemetry).toEqual({ ...TELEMETRY, contextUsageMissing: { status: "no_reply_yet" } });
});

it("换到新会话：本来就不报用量的 AI 照旧算不报", () => {
  const store = createConversationStore();
  store.applyInitialPage(page({ telemetry: { ...TELEMETRY, contextUsageMissing: { status: "not_reported" } } }));
  store.applyEvent(switched);
  expect(store.getSnapshot().telemetry?.contextUsageMissing).toEqual({ status: "not_reported" });
});

it("断线重连后重取到正常的一页、或者重置：「可能不是最新的」都去掉", () => {
  const store = createConversationStore();
  store.applyInitialPage(page(OUTDATED));
  store.applyResyncedPage(page({ conversationSeq: 2 }));
  expect(store.getSnapshot().possiblyOutdated).toBeNull();
  store.applyInitialPage(page(OUTDATED));
  store.reset();
  expect(store.getSnapshot().possiblyOutdated).toBeNull();
});

it("页面缓存跟着推送更新时，「可能不是最新的」照样带着，不悄悄变成正常", () => {
  const store = createConversationStore();
  const cache = createConversationPageCache();
  cache.set(AGENT, page(OUTDATED));
  store.applyInitialPage(page(OUTDATED));
  store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_blocks_appended", seq: 2, serverTime: AT, agentId: AGENT, sessionId: "sess-a", blocks: [{ ...REPLY, id: "a2" }],
  }));
  cache.updateFromSnapshot(AGENT, store.getSnapshot(), 50);
  expect(cache.get(AGENT)).toMatchObject({ conversationSeq: 2, ...OUTDATED });
});
