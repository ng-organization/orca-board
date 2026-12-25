// @vitest-environment happy-dom
import {
  AgentIdSchema,
  AgentSummarySchema,
  ConversationEventSchema,
  GetConversationOutputSchema,
  OutboundMessageIdSchema,
} from "@orca-board/contract";
import { zhCnMessages } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createConversationStore, type ConversationStore } from "../session/conversation-store.ts";
import { ConversationMessageList } from "../messages/ConversationMessageList.tsx";

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

afterEach(() => {
  cleanup();
  if (originalMatchMedia !== undefined) {
    Object.defineProperty(window, "matchMedia", originalMatchMedia);
  }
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
      agent = AgentSummarySchema.parse({ ...agent, status: "idle", waitingKind: null });
      rerender(view());
    },
  };
}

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

/** A seeded conversation whose scroll position at the bottom has been reported. */
function mountAtBottom() {
  const store = createSeededScrollStore();
  const harness = mountScrollHarness(store);
  harness.scroller.scrollTop = 200;
  fireEvent.scroll(harness.scroller);
  return { store, ...harness };
}

it("keeps scroll pinned to bottom on conversation_block_updated when at bottom and preserves manual upward scroll", () => {
  const { store, scroller, setScrollHeight, sync } = mountAtBottom();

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

  appendRunningTool(store, 3, "t-live-2");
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

// #1728: the browser reports a scroll on the next frame, so new content can render before the scroll event arrives.
it("does not pull the page back when content arrives before the upward scroll is reported", () => {
  const { store, scroller, setScrollHeight, sync } = mountAtBottom();

  scroller.scrollTop = 0;
  setScrollHeight(700);
  appendRunningTool(store, 2, "t-late");
  sync();
  expect(scroller.scrollTop).toBe(0);
  expect(screen.queryByRole("button", { name: "有新消息" })).not.toBeNull();
});

it("does not pull the page back when the turn ends before the upward scroll is reported", () => {
  const { scroller, finishTurn } = mountAtBottom();

  scroller.scrollTop = 0;
  finishTurn();
  expect(scroller.scrollTop).toBe(0);
});

it("does not pull the page back when the container resizes before the upward scroll is reported", () => {
  const observers = captureResizeObservers();
  try {
    const { store, scroller, setClientHeight, sync } = mountAtBottom();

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
  const { store, scroller, setScrollHeight, sync } = mountAtBottom();

  // What the browser does on its own when content gets shorter: the position is clamped to the new bottom.
  setScrollHeight(450);
  scroller.scrollTop = 50;
  appendRunningTool(store, 2, "t-late");
  sync();
  expect(scroller.scrollTop).toBe(450);
});

it("keeps following when a taller container moved the position up and new content arrived before it was reported", () => {
  const { store, scroller, setClientHeight, setScrollHeight, sync } = mountAtBottom();

  // What the browser does on its own when the container gets taller: the position is clamped to the new bottom.
  setClientHeight(550);
  scroller.scrollTop = 50;
  setScrollHeight(750);
  appendRunningTool(store, 2, "t-late");
  sync();
  expect(scroller.scrollTop).toBe(750);
});

it("does not pull the page back when it is scrolled up right after following, before any scroll is reported", () => {
  const { store, scroller, setScrollHeight, sync } = mountAtBottom();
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
    const { store, scroller, setClientHeight, setScrollHeight, sync } = mountAtBottom();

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

const PILL_LABEL = zhCnMessages["conversation.jump_to_latest"];
const REALISTIC_REPLY = `**结论。**后文继续说明收起内容后的跟底行为，全角标点「引号」、《书名》；以及中英混排 mixed English 内容。\n\n${"这是一段用于验证收起输出时跟底行为的中文长段落 long paragraph coverage。".repeat(6)}`;
const COLLAPSIBLE_OUTPUT = Array.from(
  Array.from({ length: 12 }).keys(),
  (idx) => `输出第 ${String(idx + 1)} 行：测试日志 output line ${String(idx + 1)}`,
).join("\n");
const COLLAPSE_CLIENT_HEIGHT = 400;
const COLLAPSE_INITIAL_SCROLL_HEIGHT = 900;

function mockCoarseTouchPointer(): void {
  const noop = (): void => undefined;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: ["(pointer: coarse)", "(any-pointer: coarse)", "(hover: none)"].includes(query),
      media: query,
      onchange: null,
      addEventListener: noop,
      removeEventListener: noop,
      addListener: noop,
      removeListener: noop,
      dispatchEvent: () => false,
    }),
  });
}

function tapTouchElement(el: HTMLElement): void {
  const at = { clientX: 80, clientY: 160 };
  fireEvent.touchStart(el, { touches: [at], changedTouches: [at] });
  fireEvent.pointerDown(el, { pointerType: "touch", ...at });
  fireEvent.touchEnd(el, { changedTouches: [at] });
  fireEvent.pointerUp(el, { pointerType: "touch", ...at });
  fireEvent.mouseDown(el, at);
  fireEvent.mouseUp(el, at);
  fireEvent.click(el, at);
}

function createCollapsibleScrollStore(): ConversationStore {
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
          id: "b-rich",
          sessionId: "sess-scroll",
          timestamp: "2026-12-16T08:00:01.000Z",
          kind: "assistant_reply",
          text: REALISTIC_REPLY,
          isError: false,
          truncated: false,
          outputId: null,
        },
        {
          ...makeRunningToolPayload("t-collapsible", "succeeded"),
          outputPreview: COLLAPSIBLE_OUTPUT,
          outputTotalBytes: COLLAPSIBLE_OUTPUT.length,
        },
      ],
      olderCursor: null,
      hasMoreOlder: false,
    }),
  );
  return store;
}

function mountExpandedToolAtBottom() {
  mockCoarseTouchPointer();
  const store = createCollapsibleScrollStore();
  const harness = mountScrollHarness(store);
  const metrics = { scrollHeight: COLLAPSE_INITIAL_SCROLL_HEIGHT, top: 0 };
  const bottomTop = (): number => Math.max(0, metrics.scrollHeight - COLLAPSE_CLIENT_HEIGHT);
  Object.defineProperty(harness.scroller, "clientHeight", {
    configurable: true,
    get: () => COLLAPSE_CLIENT_HEIGHT,
  });
  Object.defineProperty(harness.scroller, "scrollHeight", {
    configurable: true,
    get: () => metrics.scrollHeight,
  });
  Object.defineProperty(harness.scroller, "scrollTop", {
    configurable: true,
    get: () => metrics.top,
    set: (value: number) => {
      metrics.top = Math.min(Math.max(0, value), bottomTop());
    },
  });

  // Expand the real tool output first, then report scroll at bottom.
  tapTouchElement(screen.getByTestId("tool-toggle-t-collapsible"));
  expect(screen.queryByTestId("tool-call-body-t-collapsible")).not.toBeNull();
  harness.scroller.scrollTop = bottomTop();
  fireEvent.scroll(harness.scroller);

  return {
    store,
    scroller: harness.scroller,
    sync: harness.sync,
    bottomTop,
    setHeight: (delta: number) => {
      metrics.scrollHeight += delta;
      metrics.top = Math.min(metrics.top, bottomTop());
    },
    collapseWithoutScroll: async (shrinkPx: number) => {
      tapTouchElement(screen.getByTestId("tool-toggle-t-collapsible"));
      expect(screen.queryByTestId("tool-call-body-t-collapsible")).toBeNull();
      metrics.scrollHeight -= shrinkPx;
      // Mirror browser clamping when content shrinks, without emitting scroll or ResizeObserver.
      harness.scroller.scrollTop = bottomTop();
      await Promise.resolve();
    },
    pushReplyWithoutScroll: (seq: number, growPx: number) => {
      metrics.scrollHeight += growPx;
      store.applyEvent(
        ConversationEventSchema.parse({
          kind: "conversation_blocks_appended",
          seq,
          serverTime: "2026-12-16T08:00:09.000Z",
          agentId: "m1:t1",
          sessionId: "sess-scroll",
          blocks: [
            {
              id: `b-new-${String(seq)}`,
              sessionId: "sess-scroll",
              timestamp: "2026-12-16T08:00:09.000Z",
              kind: "assistant_reply",
              text: `**新进展。**追加中英混排内容 streamed reply ${String(seq)}。`,
              isError: false,
              truncated: false,
              outputId: null,
            },
          ],
        }),
      );
      harness.sync();
    },
    updateReplyWithoutScroll: (seq: number, growPx: number) => {
      metrics.scrollHeight += growPx;
      store.applyEvent(
        ConversationEventSchema.parse({
          kind: "conversation_block_updated",
          seq,
          serverTime: "2026-12-16T08:00:10.000Z",
          agentId: "m1:t1",
          sessionId: "sess-scroll",
          block: {
            id: "b-rich",
            sessionId: "sess-scroll",
            timestamp: "2026-12-16T08:00:01.000Z",
            kind: "assistant_reply",
            text: `${REALISTIC_REPLY}\n\n流式补充内容 streamed update ${String(seq)}`,
            isError: false,
            truncated: false,
            outputId: null,
          },
        }),
      );
      harness.sync();
    },
  };
}

// 性质（标准 1）：停在底部收起工具输出（scrollHeight 与 scrollTop 同降且无 scroll / 尺寸回调）后，
// 无论收起高度与新增高度谁大谁小，只要新增高出 64px 以上，都应跟到新底边且不冒「有新消息」。
const COLLAPSE_AND_GROW_SAMPLES = [
  { label: "收起大于新增（净变矮）", collapsePx: 100, growPx: 70 },
  { label: "收起等于新增（总高度相互抵消）", collapsePx: 120, growPx: 120 },
  { label: "收起小于新增（净变高）", collapsePx: 80, growPx: 150 },
  { label: "收起大段输出后小幅新增", collapsePx: 300, growPx: 80 },
  { label: "收起后大幅涌入新内容", collapsePx: 200, growPx: 320 },
] as const;

it.each(COLLAPSE_AND_GROW_SAMPLES)(
  "标准1 性质：停在底部收起工具输出同帧来超 64px 新内容时跟到新底边且不出「有新消息」（$label）",
  async ({ collapsePx, growPx }) => {
    const view = mountExpandedToolAtBottom();
    await view.collapseWithoutScroll(collapsePx);
    view.pushReplyWithoutScroll(2, growPx);
    expect(view.scroller.scrollTop).toBe(view.bottomTop());
    expect(screen.queryByRole("button", { name: PILL_LABEL })).toBeNull();
  },
);

it("标准1 例子：收起长输出同帧新增 65px（刚超 64px 阈值）仍跟到新底边且不出「有新消息」", async () => {
  const view = mountExpandedToolAtBottom();
  await view.collapseWithoutScroll(240);
  view.pushReplyWithoutScroll(2, 65);
  expect(view.scroller.scrollTop).toBe(view.bottomTop());
  expect(screen.queryByRole("button", { name: PILL_LABEL })).toBeNull();
});

it("标准1 例子：收起长输出同帧发生等高流式内容更新（总高度抵消）仍跟到新底边且不出「有新消息」", async () => {
  const view = mountExpandedToolAtBottom();
  await view.collapseWithoutScroll(180);
  view.updateReplyWithoutScroll(2, 180);
  expect(view.scroller.scrollTop).toBe(view.bottomTop());
  expect(screen.queryByRole("button", { name: PILL_LABEL })).toBeNull();
});

it("收起工具输出被压小后再未报 scroll 往上划超 64px，新内容不拽回底部且出「有新消息」", async () => {
  const view = mountExpandedToolAtBottom();
  await view.collapseWithoutScroll(240);
  const targetTop = view.bottomTop() - 80;
  view.scroller.scrollTop = targetTop;
  view.pushReplyWithoutScroll(2, 120);
  expect(view.scroller.scrollTop).toBe(targetTop);
  expect(screen.queryByRole("button", { name: PILL_LABEL })).not.toBeNull();
});

it("收起工具输出的同时位置已离新底边超 64px（未报 scroll），不重置水位且新内容不拽回底部", async () => {
  const view = mountExpandedToolAtBottom();
  tapTouchElement(screen.getByTestId("tool-toggle-t-collapsible"));
  expect(screen.queryByTestId("tool-call-body-t-collapsible")).toBeNull();
  view.setHeight(-240);
  const targetTop = 100;
  view.scroller.scrollTop = targetTop;
  await Promise.resolve();
  view.pushReplyWithoutScroll(2, 120);
  expect(view.scroller.scrollTop).toBe(targetTop);
  expect(screen.queryByRole("button", { name: PILL_LABEL })).not.toBeNull();
});

// 标准1：变矮不一定来自点“收起”。送达回执撤掉重复的待发气泡时，既不算内容版本变化，也没有 aria-expanded。
it("标准1 停在底部时送达回执撤掉待发气泡让页面变矮，紧接着来超 64px 新内容仍跟到底且不出「有新消息」", async () => {
  const view = mountExpandedToolAtBottom();
  const messageId = "msg:receiptgone01";
  const pendingText = "很长的一条已发消息 long pending bubble。".repeat(8);
  view.store.recordOutboundMessage({
    messageId: OutboundMessageIdSchema.parse(messageId),
    text: pendingText,
    imageCount: 0,
    sentAt: "2026-12-16T08:00:07.000Z",
    deliveryState: "queued",
  });
  view.setHeight(200);
  view.sync();
  view.store.applyEvent(
    ConversationEventSchema.parse({
      kind: "conversation_blocks_appended",
      seq: 2,
      serverTime: "2026-12-16T08:00:08.000Z",
      agentId: "m1:t1",
      sessionId: "sess-scroll",
      blocks: [
        {
          id: "b-owner",
          sessionId: "sess-scroll",
          timestamp: "2026-12-16T08:00:08.000Z",
          kind: "owner_message",
          text: "终端里记下来的文字跟发出去的不一样",
          imageCount: 0,
          truncated: false,
          outputId: null,
        },
      ],
    }),
  );
  view.sync();
  view.scroller.scrollTop = view.bottomTop();
  fireEvent.scroll(view.scroller);
  expect(screen.queryByText(pendingText)).not.toBeNull();

  view.store.applyEvent(
    ConversationEventSchema.parse({
      kind: "conversation_delivery_updated",
      seq: 3,
      serverTime: "2026-12-16T08:00:09.000Z",
      agentId: "m1:t1",
      messageId,
      deliveryState: "read",
      matchedBlockId: "b-owner",
    }),
  );
  view.sync();
  expect(screen.queryByText(pendingText)).toBeNull();
  view.setHeight(-200);
  await Promise.resolve();
  view.pushReplyWithoutScroll(4, 120);
  expect(view.scroller.scrollTop).toBe(view.bottomTop());
  expect(screen.queryByRole("button", { name: PILL_LABEL })).toBeNull();
});

it("内容未变矮的 DOM 改动不会冲掉静默上翻水位，累计超 64px 后新内容不拽回", async () => {
  const view = mountExpandedToolAtBottom();
  const marker = document.createElement("span");
  view.scroller.appendChild(marker);
  view.scroller.scrollTop = view.bottomTop() - 40;
  marker.setAttribute("data-tick", "1");
  await Promise.resolve();
  const targetTop = view.bottomTop() - 80;
  view.scroller.scrollTop = targetTop;
  view.pushReplyWithoutScroll(2, 120);
  expect(view.scroller.scrollTop).toBe(targetTop);
  expect(screen.queryByRole("button", { name: PILL_LABEL })).not.toBeNull();
});

it("内容变矮同时静默上翻未超 64px 时，基线只压到新底边，再上翻累计超 64px 不拽回", async () => {
  const view = mountExpandedToolAtBottom();
  const marker = document.createElement("div");
  view.scroller.appendChild(marker);
  marker.remove();
  view.setHeight(-200);
  view.scroller.scrollTop = view.bottomTop() - 40;
  await Promise.resolve();
  const targetTop = view.bottomTop() - 70;
  view.scroller.scrollTop = targetTop;
  view.pushReplyWithoutScroll(2, 120);
  expect(view.scroller.scrollTop).toBe(targetTop);
  expect(screen.queryByRole("button", { name: PILL_LABEL })).not.toBeNull();
});

// 标准1：三种 DOM 改动各自都要能认出变矮。先把展开工具时攒下的改动记录放掉，免得别的记录顺带触发。
const SHRINKING_DOM_CHANGES = [
  { label: "只撤节点", change: (host: HTMLElement) => { host.firstChild?.remove(); } },
  { label: "只改文字", change: (host: HTMLElement) => { if (host.firstChild instanceof Text) host.firstChild.data = "短"; } },
  { label: "只改属性", change: (host: HTMLElement) => { host.setAttribute("data-compact", "1"); } },
] as const;

it.each(SHRINKING_DOM_CHANGES)(
  "标准1（$label）内容变矮且没有 aria-expanded 后，紧接着来超 64px 新内容仍跟到底",
  async ({ change }) => {
    const view = mountExpandedToolAtBottom();
    const host = document.createElement("span");
    host.appendChild(document.createTextNode("很长的一段 long text"));
    view.scroller.appendChild(host);
    await Promise.resolve();
    change(host);
    view.setHeight(-200);
    await Promise.resolve();
    view.pushReplyWithoutScroll(2, 120);
    expect(view.scroller.scrollTop).toBe(view.bottomTop());
    expect(screen.queryByRole("button", { name: PILL_LABEL })).toBeNull();
  },
);

it("内容变矮且 scroll 事件先于 DOM 观察到达时，不把压低的 scrollTop 误判为上翻", () => {
  const { store, scroller, setScrollHeight, sync } = mountAtBottom();
  // H: 600 -> 480, C: 400 -> maxTop 从 200 降到 80；scroll 事件先于 MutationObserver 到达。
  setScrollHeight(480);
  scroller.scrollTop = 80;
  fireEvent.scroll(scroller);

  setScrollHeight(700);
  appendRunningTool(store, 2, "t-after-shrink-scroll");
  sync();
  expect(scroller.scrollTop).toBe(700);
  expect(screen.queryByRole("button", { name: PILL_LABEL })).toBeNull();
});

it("空对话页收到排队更新，不冒「有新消息」", () => {
  const store = createConversationStore();
  store.applyInitialPage(
    GetConversationOutputSchema.parse({
      agentId: "m1:t1", serverTime: "2026-12-16T08:00:05.000Z", conversationSeq: 1, hasPreviousSessions: false,
      mode: "empty", sessionId: null, isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false,
    }),
  );
  const { sync } = mountScrollHarness(store);
  store.applyEvent(
    ConversationEventSchema.parse({
      seq: 2, serverTime: "2026-12-16T08:00:10.000Z", agentId: "m1:t1", sessionId: "sess-scroll",
      kind: "conversation_queue_updated", queuedMessages: [],
    }),
  );
  sync();
  expect(screen.queryByRole("button", { name: PILL_LABEL })).toBeNull();
});

it("停跟期间键盘收起后划回贴底阈值内，基线重置并继续跟到底", () => {
  const { store, scroller, setClientHeight, setScrollHeight, sync } = mountAtBottom();
  setClientHeight(300);
  scroller.scrollTop = 300;
  fireEvent.scroll(scroller);

  scroller.scrollTop = 100;
  fireEvent.scroll(scroller);

  setClientHeight(400);
  scroller.scrollTop = 180;
  fireEvent.scroll(scroller);

  setScrollHeight(750);
  appendRunningTool(store, 2, "t-after-return");
  sync();
  expect(scroller.scrollTop).toBe(750);
  expect(screen.queryByRole("button", { name: PILL_LABEL })).toBeNull();
});

it("可视区未变时静默上翻后内容悄悄长高，仍保留上翻水位且累计超 64px 不拽回", async () => {
  const view = mountExpandedToolAtBottom();
  const startTop = view.bottomTop();
  const marker = document.createElement("span");
  view.scroller.appendChild(marker);
  await Promise.resolve();
  view.scroller.scrollTop = startTop - 40;
  view.setHeight(120);
  marker.setAttribute("data-grow", "1");
  await Promise.resolve();
  const targetTop = startTop - 80;
  view.scroller.scrollTop = targetTop;
  view.pushReplyWithoutScroll(2, 120);
  expect(view.scroller.scrollTop).toBe(targetTop);
  expect(screen.queryByRole("button", { name: PILL_LABEL })).not.toBeNull();
});
