// @vitest-environment happy-dom
import {
  AgentIdSchema,
  AgentSummarySchema,
  ConversationEventSchema,
  GetConversationOutputSchema,
  OutboundMessageIdSchema,
} from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createConversationStore, type ConversationStore } from "../session/conversation-store.ts";
import { ConversationMessageList } from "./ConversationMessageList.tsx";

afterEach(cleanup);

function makeWorkingAgent() {
  return AgentSummarySchema.parse({
    id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
    projectId: "repo:1111111111111111", name: "queue-worker", parentTerminalId: null,
    roleLabel: null, groupLabel: null, provider: "claude_code", status: "working",
    waitingKind: null, statusSince: "2026-12-16T08:00:00.000Z", activity: "Running checks", turnSeq: 1,
  });
}

function makeOwnerPayload(id: string, text: string, ts: string, extra: Readonly<Record<string, unknown>> = {}) {
  return {
    id, sessionId: "sess-698", timestamp: ts, kind: "owner_message" as const,
    text, imageCount: 0, truncated: false, outputId: null, ...extra,
  };
}

function makeReplyPayload(id: string, text: string, ts: string) {
  return {
    id, sessionId: "sess-698", timestamp: ts, kind: "assistant_reply" as const,
    text, isError: false, truncated: false, outputId: null,
  };
}

function renderListHarness(store: ConversationStore, viewingPreviousSession = false) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-q",
    fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
  });
  const noop = (): void => undefined;
  const agent = makeWorkingAgent();
  const build = (viewingPrevious: boolean) => (
    <QueryClientProvider client={queryClient}>
      <ConversationMessageList
        locale="zh-CN" apiBundle={apiBundle} agentId={AgentIdSchema.parse("m1:t1")} agent={agent}
        viewingPreviousSession={viewingPrevious} referenceNowMs={Date.parse("2026-12-16T08:00:15.000Z")}
        snapshot={store.getSnapshot()} forceScrollBottomNonce={0}
        onLoadOlder={noop} onOpenSession={noop} onOpenTerminalFallback={noop}
        onUnauthorized={noop} onVersionMismatch={noop}
      />
    </QueryClientProvider>
  );
  const view = render(build(viewingPreviousSession));
  return { rerenderList: (viewingPrevious = false) => { view.rerender(build(viewingPrevious)); } };
}

it("renders queued bubble inside conversation-blocks instead of empty state when conversation is initially empty", () => {
  const store = createConversationStore();
  store.applyInitialPage(GetConversationOutputSchema.parse({
    agentId: "m1:t1", serverTime: "2026-12-16T08:00:00.000Z", conversationSeq: 1, hasPreviousSessions: false,
    mode: "empty", sessionId: null, isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false,
  }));
  const { rerenderList } = renderListHarness(store);
  expect(screen.getByTestId("conversation-empty")).toBeTruthy();

  store.recordOutboundMessage({
    messageId: OutboundMessageIdSchema.parse("msg:698000000001"),
    text: "第一条排队消息\n保留 <title>内部标签</title>",
    imageCount: 2, sentAt: "2026-12-16T08:00:05.000Z", deliveryState: "queued",
  });
  rerenderList();

  expect(screen.queryByTestId("conversation-empty")).toBeNull();
  const bubbleArticle = screen.getByTestId("outbound-msg-msg:698000000001");
  expect(screen.getByTestId("conversation-blocks").contains(bubbleArticle)).toBe(true);
  expect(bubbleArticle.textContent).toContain("<title>内部标签</title>");
  expect(bubbleArticle.textContent).toContain("附 2 张图片");
  expect(screen.getByTestId("delivery-badge-msg:698000000001").textContent).toBe("排队中");
  expect(screen.getByTestId("delivery-badge-msg:698000000001").classList.contains("text-accent")).toBe(true);

  rerenderList(true);
  expect(screen.getByTestId("conversation-empty")).toBeTruthy();
  expect(screen.queryByTestId("outbound-msg-msg:698000000001")).toBeNull();
});

it("keeps queued bubbles at the end of conversation-blocks and settles them to real read position with 已读", () => {
  const store = createConversationStore();
  store.applyInitialPage(GetConversationOutputSchema.parse({
    agentId: "m1:t1", serverTime: "2026-12-16T08:00:05.000Z", conversationSeq: 1, hasPreviousSessions: false,
    mode: "conversation", sessionId: "sess-698", isCurrentSession: true, olderCursor: null, hasMoreOlder: false,
    blocks: [
      makeOwnerPayload("b-u0", "先前消息", "2026-12-16T08:00:01.000Z", { deliveryState: "read" }),
      makeReplyPayload("b-a1", "AI 正在干活", "2026-12-16T08:00:02.000Z"),
    ],
  }));
  const { rerenderList } = renderListHarness(store);
  expect(screen.getByTestId("delivery-badge-b-u0").classList.contains("text-accent")).toBe(true);

  const msgId = OutboundMessageIdSchema.parse("msg:698000000002");
  store.recordOutboundMessage({
    messageId: msgId, text: "追加排队要求", imageCount: 0, sentAt: "2026-12-16T08:00:06.000Z", deliveryState: "queued",
  });
  rerenderList();

  expect(screen.getByTestId("delivery-badge-b-u0").classList.contains("text-text-muted")).toBe(true);
  const queuedEl = screen.getByTestId(`outbound-msg-${msgId}`);
  expect(screen.getByTestId("conversation-blocks").lastElementChild).toBe(queuedEl);
  expect(screen.getByTestId(`delivery-badge-${msgId}`).textContent).toBe("排队中");
  expect(screen.getByTestId(`delivery-badge-${msgId}`).classList.contains("text-accent")).toBe(true);

  store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_blocks_appended", seq: 2, serverTime: "2026-12-16T08:00:09.000Z", agentId: "m1:t1", sessionId: "sess-698",
    blocks: [
      makeOwnerPayload("b-u1", "追加排队要求", "2026-12-16T08:00:08.000Z", { outboundMessageId: msgId }),
      makeReplyPayload("b-a2", "已按追加要求处理完毕", "2026-12-16T08:00:09.000Z"),
    ],
  }));
  store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_delivery_updated", seq: 3, serverTime: "2026-12-16T08:00:09.500Z",
    agentId: "m1:t1", messageId: msgId, deliveryState: "read", matchedBlockId: "b-u1",
  }));
  rerenderList();

  expect(screen.queryByTestId(`outbound-msg-${msgId}`)).toBeNull();
  const settledOwner = screen.getByTestId("block-owner-b-u1");
  const afterReply = screen.getByTestId("block-assistant-b-a2");
  expect((settledOwner.compareDocumentPosition(afterReply) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true);
  expect(screen.getByTestId("delivery-badge-b-u1").textContent).toBe("已读");
  expect(screen.getByTestId("delivery-badge-b-u1").classList.contains("text-accent")).toBe(true);
});

it("#655 U19：已发送与排队中用户气泡均把开头 > 引用块渲染为正文上方单行引用预览且不裸露 >", () => {
  const store = createConversationStore();
  store.applyInitialPage(GetConversationOutputSchema.parse({
    agentId: "m1:t1", serverTime: "2026-12-16T08:00:05.000Z", conversationSeq: 1, hasPreviousSessions: false,
    mode: "conversation", sessionId: "sess-698", isCurrentSession: true, olderCursor: null, hasMoreOlder: false,
    blocks: [
      makeOwnerPayload(
        "b-quoted",
        "> 历史引用第一行\n> 历史引用第二行\n\n确认这样改",
        "2026-12-16T08:00:01.000Z",
      ),
    ],
  }));
  store.recordOutboundMessage({
    messageId: OutboundMessageIdSchema.parse("msg:698000000099"),
    text: "> ```\n> const limit = 24;\n> return limit;\n> ```\n\n排队里的代码引用回复",
    imageCount: 0,
    sentAt: "2026-12-16T08:00:06.000Z",
    deliveryState: "queued",
  });
  renderListHarness(store);

  const histBubble = screen.getByTestId("block-owner-b-quoted");
  expect(histBubble.textContent).toContain("历史引用第一行");
  expect(histBubble.textContent).not.toContain("历史引用第二行");
  expect(histBubble.textContent).toContain("确认这样改");
  expect(histBubble.textContent).not.toContain(">");

  const queuedBubble = screen.getByTestId("outbound-msg-msg:698000000099");
  expect(queuedBubble.textContent).toContain("const limit = 24;");
  expect(queuedBubble.textContent).not.toContain("return limit;");
  expect(queuedBubble.textContent).toContain("排队里的代码引用回复");
  expect(queuedBubble.textContent).not.toContain(">");
});
