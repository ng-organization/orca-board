// @vitest-environment happy-dom
import {
  AgentIdSchema,
  AgentSummarySchema,
  ConversationEventSchema,
  GetConversationOutputSchema,
} from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createConversationStore, type ConversationStore } from "../session/conversation-store.ts";
import { ConversationMessageList } from "../messages/ConversationMessageList.tsx";

afterEach(() => {
  cleanup();
});

function createWorkingAgent() {
  return AgentSummarySchema.parse({
    id: "m1:t1",
    terminalId: "m1:t1",
    machineCode: "m1",
    machineLabel: "box",
    projectId: "repo:1111111111111111",
    name: "worker",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status: "working",
    waitingKind: null,
    statusSince: "2026-12-16T08:00:00.000Z",
    activity: "pnpm test",
    turnSeq: 1,
  });
}

function makeRunningToolPayload(id: string, status: "running" | "succeeded") {
  return {
    id,
    sessionId: "sess-scroll",
    timestamp: "2026-12-16T08:00:05.000Z",
    kind: "tool_call" as const,
    toolCallId: `call_${id}`,
    toolName: "Bash",
    status,
    summary: "pnpm test",
    inputPreview: null,
    inputTruncated: false,
    inputOutputId: null,
    fileDiff: null,
    outputPreview: status === "succeeded" ? "done" : null,
    outputTruncated: false,
    outputTotalBytes: status === "succeeded" ? 4 : null,
    outputId: null,
  };
}

function createSeededScrollStore(): ConversationStore {
  const store = createConversationStore();
  store.applyInitialPage(
    GetConversationOutputSchema.parse({
      agentId: "m1:t1",
      serverTime: "2026-12-16T08:00:05.000Z",
      conversationSeq: 1,
      hasPreviousSessions: false,
      mode: "conversation",
      sessionId: "sess-scroll",
      isCurrentSession: true,
      blocks: [
        {
          id: "b-intro",
          sessionId: "sess-scroll",
          timestamp: "2026-12-16T08:00:01.000Z",
          kind: "assistant_reply",
          text: "Running test suite",
          isError: false,
          truncated: false,
          outputId: null,
        },
        makeRunningToolPayload("t-live", "running"),
      ],
      olderCursor: null,
      hasMoreOlder: false,
    }),
  );
  return store;
}

function mountScrollHarness(store: ConversationStore) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-scroll",
    fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
  });
  const noop = (): void => undefined;
  let agent = createWorkingAgent();
  const view = () => (
    <QueryClientProvider client={queryClient}>
      <ConversationMessageList
        locale="zh-CN"
        apiBundle={apiBundle}
        agentId={AgentIdSchema.parse("m1:t1")}
        agent={agent}
        referenceNowMs={Date.parse("2026-12-16T08:00:15.000Z")}
        snapshot={store.getSnapshot()}
        forceScrollBottomNonce={0}
        onLoadOlder={noop}
        onOpenSession={noop}
        onOpenTerminalFallback={noop}
        onUnauthorized={noop}
        onVersionMismatch={noop}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(view());
  const scroller = screen.getByTestId("conversation-scroll");
  const metrics = { scrollHeight: 600, clientHeight: 400 };
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => metrics.clientHeight });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => metrics.scrollHeight });
  return {
    scroller,
    setClientHeight: (next: number) => { metrics.clientHeight = next; },
    setScrollHeight: (next: number) => { metrics.scrollHeight = next; },
    sync: () => { rerender(view()); },
    finishTurn: () => {
      agent = { ...agent, status: "idle" };
      rerender(view());
    },
  };
}

it("keeps scroll pinned to bottom on conversation_block_updated when at bottom and preserves manual upward scroll", () => {
  const store = createSeededScrollStore();
  const { scroller, setScrollHeight, sync } = mountScrollHarness(store);
  scroller.scrollTop = 200;
  fireEvent.scroll(scroller);

  setScrollHeight(648);
  store.applyEvent(
    ConversationEventSchema.parse({
      kind: "conversation_block_updated",
      seq: 2,
      serverTime: "2026-12-16T08:00:08.000Z",
      agentId: "m1:t1",
      sessionId: "sess-scroll",
      block: makeRunningToolPayload("t-live", "succeeded"),
    }),
  );
  sync();
  expect(scroller.scrollTop).toBe(648);

  store.applyEvent(
    ConversationEventSchema.parse({
      kind: "conversation_blocks_appended",
      seq: 3,
      serverTime: "2026-12-16T08:00:09.000Z",
      agentId: "m1:t1",
      sessionId: "sess-scroll",
      blocks: [makeRunningToolPayload("t-live-2", "running")],
    }),
  );
  sync();
  scroller.scrollTop = 40;
  fireEvent.scroll(scroller);

  setScrollHeight(700);
  store.applyEvent(
    ConversationEventSchema.parse({
      kind: "conversation_block_updated",
      seq: 4,
      serverTime: "2026-12-16T08:00:12.000Z",
      agentId: "m1:t1",
      sessionId: "sess-scroll",
      block: makeRunningToolPayload("t-live-2", "succeeded"),
    }),
  );
  sync();
  expect(scroller.scrollTop).toBe(40);
});

function captureResizeObservers(): { readonly fire: () => void; readonly restore: () => void } {
  const callbacks: (() => void)[] = [];
  const original = globalThis.ResizeObserver;
  class StubResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      callbacks.push(() => { cb([], this); });
    }
    observe(): void { /* registered */ }
    unobserve(): void { /* noop */ }
    disconnect(): void { /* noop */ }
  }
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: StubResizeObserver });
  return {
    fire: () => { for (const cb of callbacks) cb(); },
    restore: () => {
      Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: original });
    },
  };
}

function appendRunningTool(store: ConversationStore, seq: number, id: string): void {
  store.applyEvent(
    ConversationEventSchema.parse({
      kind: "conversation_blocks_appended",
      seq,
      serverTime: "2026-12-16T08:00:09.000Z",
      agentId: "m1:t1",
      sessionId: "sess-scroll",
      blocks: [makeRunningToolPayload(id, "running")],
    }),
  );
}

// #1728: the browser reports a scroll on the next frame, so new content can render before the scroll event arrives.
it("does not pull the page back when content arrives before the upward scroll is reported", () => {
  const store = createSeededScrollStore();
  const { scroller, setScrollHeight, sync } = mountScrollHarness(store);
  scroller.scrollTop = 200;
  fireEvent.scroll(scroller);

  scroller.scrollTop = 0;
  setScrollHeight(700);
  appendRunningTool(store, 2, "t-late");
  sync();
  expect(scroller.scrollTop).toBe(0);
  expect(screen.queryByRole("button", { name: "有新消息" })).not.toBeNull();
});

it("does not pull the page back when the turn ends before the upward scroll is reported", () => {
  const store = createSeededScrollStore();
  const { scroller, finishTurn } = mountScrollHarness(store);
  scroller.scrollTop = 200;
  fireEvent.scroll(scroller);

  scroller.scrollTop = 0;
  finishTurn();
  expect(scroller.scrollTop).toBe(0);
});

it("does not pull the page back when the container resizes before the upward scroll is reported", () => {
  const observers = captureResizeObservers();
  try {
    const store = createSeededScrollStore();
    const { scroller, setClientHeight, sync } = mountScrollHarness(store);
    scroller.scrollTop = 200;
    fireEvent.scroll(scroller);

    scroller.scrollTop = 0;
    setClientHeight(240);
    observers.fire();
    expect(scroller.scrollTop).toBe(0);

    appendRunningTool(store, 2, "t-late");
    sync();
    expect(scroller.scrollTop).toBe(0);
    expect(screen.queryByRole("button", { name: "有新消息" })).not.toBeNull();
  } finally {
    observers.restore();
  }
});

it("keeps following when shorter content moved the position up but the page is still at the bottom", () => {
  const store = createSeededScrollStore();
  const { scroller, setScrollHeight, sync } = mountScrollHarness(store);
  scroller.scrollTop = 200;
  fireEvent.scroll(scroller);

  // What the browser does on its own when content gets shorter: the position is clamped to the new bottom.
  setScrollHeight(450);
  scroller.scrollTop = 50;
  appendRunningTool(store, 2, "t-late");
  sync();
  expect(scroller.scrollTop).toBe(450);
});

it("keeps following when a taller container moved the position up and new content arrived before it was reported", () => {
  const store = createSeededScrollStore();
  const { scroller, setClientHeight, setScrollHeight, sync } = mountScrollHarness(store);
  scroller.scrollTop = 200;
  fireEvent.scroll(scroller);

  // What the browser does on its own when the container gets taller: the position is clamped to the new bottom.
  setClientHeight(550);
  scroller.scrollTop = 50;
  setScrollHeight(750);
  appendRunningTool(store, 2, "t-late");
  sync();
  expect(scroller.scrollTop).toBe(750);
});

it("does not pull the page back when it is scrolled up right after following, before any scroll is reported", () => {
  const store = createSeededScrollStore();
  const { scroller, setScrollHeight, sync } = mountScrollHarness(store);
  scroller.scrollTop = 200;
  fireEvent.scroll(scroller);
  setScrollHeight(900);
  appendRunningTool(store, 2, "t-first");
  sync();
  expect(scroller.scrollTop).toBe(900);

  scroller.scrollTop = 200;
  setScrollHeight(1000);
  appendRunningTool(store, 3, "t-late");
  sync();
  expect(scroller.scrollTop).toBe(200);
});

it("keeps scroll pinned to bottom on queue updates and when container height shrinks on mobile keyboard open", () => {
  const resizeCallbacks: (() => void)[] = [];
  const OriginalResizeObserver = globalThis.ResizeObserver;
  class StubResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      resizeCallbacks.push(() => { cb([], this); });
    }
    observe(): void { /* registered */ }
    unobserve(): void { /* noop */ }
    disconnect(): void { /* noop */ }
  }
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: StubResizeObserver });
  try {
    const store = createSeededScrollStore();
    const { scroller, setClientHeight, setScrollHeight, sync } = mountScrollHarness(store);
    scroller.scrollTop = 200;
    fireEvent.scroll(scroller);

    setScrollHeight(680);
    store.applyEvent(
      ConversationEventSchema.parse({
        kind: "conversation_queue_updated",
        seq: 2,
        serverTime: "2026-12-16T08:00:08.000Z",
        agentId: "m1:t1",
        sessionId: "sess-scroll",
        queuedMessages: [{ id: "q-1", text: "手机排队消息", timestamp: "2026-12-16T08:00:08.000Z" }],
      }),
    );
    sync();
    expect(scroller.scrollTop).toBe(680);

    scroller.scrollTop = 280;
    setClientHeight(240);
    fireEvent.scroll(scroller);
    for (const cb of resizeCallbacks) cb();
    expect(scroller.scrollTop).toBe(680);
  } finally {
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: OriginalResizeObserver });
  }
});
