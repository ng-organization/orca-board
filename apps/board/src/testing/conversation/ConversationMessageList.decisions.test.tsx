// @vitest-environment happy-dom
import {
  AgentIdSchema,
  AgentSummarySchema,
  ConversationSessionIdSchema,
  GetConversationOutputSchema,
  QuestionIdSchema,
} from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { ApprovalDecisionRecord } from "../../questions/question-store.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createConversationStore, type ConversationStoreSnapshot } from "../../conversation/session/conversation-store.ts";
import { ConversationMessageList } from "../../conversation/messages/ConversationMessageList.tsx";

afterEach(cleanup);

function makeIdleAgent() {
  return AgentSummarySchema.parse({
    id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
    projectId: "repo:1111111111111111", name: "worker-a", parentTerminalId: null,
    roleLabel: null, groupLabel: null, provider: "claude_code", status: "idle",
    waitingKind: null, statusSince: "2026-12-16T08:00:00.000Z", activity: null, turnSeq: 1,
  });
}

function renderMessageList(snapshot: ConversationStoreSnapshot, decisionRecords: readonly ApprovalDecisionRecord[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-d",
    fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
  });
  const noop = (): void => undefined;
  return render(
    <QueryClientProvider client={queryClient}>
      <ConversationMessageList
        locale="zh-CN" apiBundle={apiBundle} agentId={AgentIdSchema.parse("m1:t1")} agent={makeIdleAgent()}
        referenceNowMs={Date.parse("2026-12-16T08:00:15.000Z")}
        snapshot={snapshot} decisionRecords={decisionRecords} forceScrollBottomNonce={0}
        onLoadOlder={noop} onOpenSession={noop} onOpenTerminalFallback={noop}
        onUnauthorized={noop} onVersionMismatch={noop}
      />
    </QueryClientProvider>,
  );
}

it("anchors decision records after single blocks, activity/diff groups, leading null, and trailing fallback without drifting", () => {
  const s1 = ConversationSessionIdSchema.parse("sess-1");
  const store = createConversationStore();
  store.applyInitialPage(GetConversationOutputSchema.parse({
    agentId: "m1:t1", serverTime: "2026-12-16T08:05:00.000Z", conversationSeq: 1, hasPreviousSessions: false,
    mode: "conversation", sessionId: s1, isCurrentSession: true, olderCursor: null, hasMoreOlder: false,
    blocks: [
      { id: "t-1", sessionId: s1, timestamp: "2026-12-16T08:00:01.000Z", kind: "tool_call", toolCallId: "c1", toolName: "Read", status: "succeeded", summary: "a.ts", inputPreview: null, inputTruncated: false, inputOutputId: null, fileDiff: null, outputPreview: "ok", outputTruncated: false, outputTotalBytes: 2, outputId: null },
      { id: "t-2", sessionId: s1, timestamp: "2026-12-16T08:00:02.000Z", kind: "tool_call", toolCallId: "c2", toolName: "Bash", status: "succeeded", summary: "pnpm test", inputPreview: null, inputTruncated: false, inputOutputId: null, fileDiff: null, outputPreview: "ok", outputTruncated: false, outputTotalBytes: 2, outputId: null },
      { id: "r-1", sessionId: s1, timestamp: "2026-12-16T08:00:03.000Z", kind: "assistant_reply", text: "中间回复", isError: false, truncated: false, outputId: null },
      { id: "d-1", sessionId: s1, timestamp: "2026-12-16T08:00:04.000Z", kind: "tool_call", toolCallId: "c3", toolName: "Edit", status: "succeeded", summary: "edit", inputPreview: null, inputTruncated: false, inputOutputId: null, fileDiff: { path: "a.ts", before: "a", after: "b", truncated: false, outputId: null }, outputPreview: "ok", outputTruncated: false, outputTotalBytes: 2, outputId: null },
      { id: "r-2", sessionId: s1, timestamp: "2026-12-16T08:00:05.000Z", kind: "assistant_reply", text: "后续回复", isError: false, truncated: false, outputId: null },
    ],
  }));

  const records: readonly ApprovalDecisionRecord[] = [
    { id: QuestionIdSchema.parse("q:lead00000001"), kind: "approved", summary: "init", sessionId: s1, afterBlockId: null },
    { id: QuestionIdSchema.parse("q:act000000002"), kind: "denied", summary: "pnpm test", sessionId: s1, afterBlockId: "t-2" },
    { id: QuestionIdSchema.parse("q:diff00000003"), kind: "approved", summary: "edit a.ts", sessionId: s1, afterBlockId: "d-1" },
    { id: QuestionIdSchema.parse("q:miss00000004"), kind: "denied", summary: "older cmd", sessionId: s1, afterBlockId: "not-loaded-yet" },
  ];

  renderMessageList(store.getSnapshot(), records);

  const container = screen.getByTestId("conversation-blocks");
  const testIds = Array.from(container.children).map(
    (el) => el.getAttribute("data-testid") ?? el.getAttribute("data-block-id"),
  );
  expect(testIds).toEqual([
    "approval-decision-q:lead00000001",
    "t-1",
    "approval-decision-q:act000000002",
    "r-1",
    "d-1",
    "approval-decision-q:diff00000003",
    "r-2",
    "approval-decision-q:miss00000004",
  ]);
});

it("filters out decision records from other sessions and preserves empty state on new blank session", () => {
  const oldSession = ConversationSessionIdSchema.parse("sess-old");
  const newSession = ConversationSessionIdSchema.parse("sess-new");
  const staleRecord: ApprovalDecisionRecord = {
    id: QuestionIdSchema.parse("q:stale1111111"),
    kind: "denied",
    summary: "rm -rf tmp",
    sessionId: oldSession,
    afterBlockId: "b-old-1",
  };

  const blankStore = createConversationStore();
  blankStore.applyInitialPage(GetConversationOutputSchema.parse({
    agentId: "m1:t1", serverTime: "2026-12-16T08:10:00.000Z", conversationSeq: 2, hasPreviousSessions: true,
    mode: "empty", sessionId: null, isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false,
  }));
  const view = renderMessageList(blankStore.getSnapshot(), [staleRecord]);
  expect(screen.getByTestId("conversation-empty")).toBeTruthy();
  expect(screen.queryByTestId("approval-decision-q:stale1111111")).toBeNull();

  const nextStore = createConversationStore();
  nextStore.applyInitialPage(GetConversationOutputSchema.parse({
    agentId: "m1:t1", serverTime: "2026-12-16T08:11:00.000Z", conversationSeq: 3, hasPreviousSessions: true,
    mode: "conversation", sessionId: newSession, isCurrentSession: true, olderCursor: null, hasMoreOlder: false,
    blocks: [
      { id: "b-new-1", sessionId: newSession, timestamp: "2026-12-16T08:11:00.000Z", kind: "assistant_reply", text: "新会话回复", isError: false, truncated: false, outputId: null },
    ],
  }));
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-d",
    fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
  });
  const noop = (): void => undefined;
  view.rerender(
    <QueryClientProvider client={queryClient}>
      <ConversationMessageList
        locale="zh-CN" apiBundle={apiBundle} agentId={AgentIdSchema.parse("m1:t1")} agent={makeIdleAgent()}
        referenceNowMs={Date.parse("2026-12-16T08:11:15.000Z")}
        snapshot={nextStore.getSnapshot()} decisionRecords={[staleRecord]} forceScrollBottomNonce={0}
        onLoadOlder={noop} onOpenSession={noop} onOpenTerminalFallback={noop}
        onUnauthorized={noop} onVersionMismatch={noop}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByTestId("block-assistant-b-new-1")).toBeTruthy();
  expect(screen.queryByTestId("approval-decision-q:stale1111111")).toBeNull();
});

it("renders distinct empty copy when emptyReason is session_not_found vs default no_messages", () => {
  const store = createConversationStore();
  store.applyInitialPage(GetConversationOutputSchema.parse({
    agentId: "m1:t1", serverTime: "2026-12-16T08:10:00.000Z", conversationSeq: 1, hasPreviousSessions: false,
    mode: "empty", emptyReason: "session_not_found", unknownReason: "registration_not_found", sessionId: null, isCurrentSession: true,
    blocks: [], olderCursor: null, hasMoreOlder: false,
  }));
  const view = renderMessageList(store.getSnapshot(), []);
  const notFoundText = screen.getByTestId("conversation-empty").textContent;
  expect(notFoundText).toContain("找不到这段对话的记录");
  expect(notFoundText).not.toContain("刚启动还没说过话");

  store.applyInitialPage(GetConversationOutputSchema.parse({
    agentId: "m1:t1", serverTime: "2026-12-16T08:10:01.000Z", conversationSeq: 2, hasPreviousSessions: false,
    mode: "empty", emptyReason: "no_messages", sessionId: null, isCurrentSession: true,
    blocks: [], olderCursor: null, hasMoreOlder: false,
  }));
  view.unmount();
  renderMessageList(store.getSnapshot(), []);
  const freshText = screen.getByTestId("conversation-empty").textContent;
  expect(freshText).toContain("暂无对话内容");
  expect(freshText).not.toContain("刚启动还没说过话");
});
