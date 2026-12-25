// @vitest-environment happy-dom
// 验收测试：对话页分步上划、暂停期间高度悄悄变化、流式更新先到及选区期间收起等场景的跟底行为。
// 只碰外部可见行为：滚动区 scrollTop、「有新消息」胶囊与 document 选区。
import {
  AgentIdSchema,
  AgentSummarySchema,
  ConversationEventSchema,
  GetConversationOutputSchema,
} from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConversationMessageList } from "../../conversation/messages/ConversationMessageList.tsx";
import { createConversationStore } from "../../conversation/session/conversation-store.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import {
  AT_BOTTOM_SCROLL_TOP_PX,
  clearSelection,
  mockPointer,
  mountConversation,
  queryPill,
  selectInReply,
  selectionChanged,
  type Pointer,
  type SelectionPick,
} from "./conversation-scroll-selection-test-fixture.tsx";

const REPLY_TEXT = "**结论。**后文继续说明分步上划时的跟底行为，中英混排 mixed English 内容。";
const OUTSIDE_TEXT = "消息区外的文字 outside text";
const BOLD_PICK: SelectionPick = {
  label: "加粗中文",
  startNode: "结论。",
  startText: "结论",
  endNode: "后文继续",
  endText: "后文",
  expected: "结论。后文",
};
const POINTERS: readonly Pointer[] = ["coarse", "fine"];
const FOLLOW_GROW_PX = 120;
const KEYBOARD_UP_HEIGHT_PX = 300;
const KEYBOARD_DOWN_HEIGHT_PX = 400;
const INITIAL_SCROLL_HEIGHT_PX = 600;
const INITIAL_CLIENT_HEIGHT_PX = 400;
const SETTLE_MS = 1000;
const noop = (): void => undefined;

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  if (originalMatchMedia !== undefined) {
    Object.defineProperty(window, "matchMedia", originalMatchMedia);
  }
});

function mountDefault() {
  return mountConversation({
    initialStatus: "working",
    replyText: REPLY_TEXT,
    outsideText: OUTSIDE_TEXT,
  });
}

// 仅用于需要「无内容更新通知的悄悄变高」的场景，让夹具内部的夹紧逻辑看到真实 scrollHeight。
function mountSilentHeightView() {
  const store = createConversationStore();
  store.applyInitialPage(
    GetConversationOutputSchema.parse({
      agentId: "m1:t1",
      serverTime: "2026-12-20T08:00:05.000Z",
      conversationSeq: 1,
      hasPreviousSessions: false,
      mode: "conversation",
      sessionId: "sess-split",
      isCurrentSession: true,
      olderCursor: null,
      hasMoreOlder: false,
      blocks: [
        {
          id: "b-r1",
          sessionId: "sess-split",
          timestamp: "2026-12-20T08:00:02.000Z",
          kind: "assistant_reply",
          text: REPLY_TEXT,
          isError: false,
          truncated: false,
          outputId: null,
        },
        {
          id: "b-live",
          sessionId: "sess-split",
          timestamp: "2026-12-20T08:00:03.000Z",
          kind: "assistant_reply",
          text: "Streaming initial text.",
          isError: false,
          truncated: false,
          outputId: null,
        },
      ],
    }),
  );
  const agent = AgentSummarySchema.parse({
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
    statusSince: "2026-12-20T08:00:00.000Z",
    activity: "pnpm test",
    turnSeq: 1,
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-split",
    fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
  });
  const view = () => (
    <QueryClientProvider client={queryClient}>
      <ConversationMessageList
        locale="zh-CN"
        apiBundle={apiBundle}
        agentId={AgentIdSchema.parse("m1:t1")}
        agent={agent}
        referenceNowMs={Date.parse("2026-12-20T08:00:15.000Z")}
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
  const metrics = {
    scrollHeight: INITIAL_SCROLL_HEIGHT_PX,
    clientHeight: INITIAL_CLIENT_HEIGHT_PX,
    top: 0,
    pending: false,
  };
  let seq = 1;
  const maxTop = (): number => Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  const setTop = (value: number): void => {
    const next = Math.min(Math.max(0, value), maxTop());
    if (next !== metrics.top) {
      metrics.top = next;
      metrics.pending = true;
    }
  };
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => metrics.scrollHeight });
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => metrics.clientHeight });
  Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => metrics.top, set: setTop });
  const flushScroll = (): void => {
    for (let i = 0; i < 5 && metrics.pending; i += 1) {
      metrics.pending = false;
      fireEvent.scroll(scroller);
    }
  };
  const settle = (): void => {
    for (let i = 0; i < 3; i += 1) {
      act(() => {
        vi.advanceTimersByTime(SETTLE_MS);
      });
      flushScroll();
    }
  };
  scroller.scrollTop = maxTop();
  settle();
  return {
    scroller,
    settle,
    bottomTop: maxTop,
    userScrollTo: (top: number) => {
      scroller.scrollTop = top;
      settle();
    },
    resizeViewport: (px: number) => {
      metrics.clientHeight = px;
      setTop(metrics.top);
    },
    growSilently: async (px: number) => {
      metrics.scrollHeight += px;
      scroller.firstElementChild?.setAttribute("data-silent-grow-px", String(px));
      await Promise.resolve();
    },
    append: (growPx: number) => {
      seq += 1;
      store.applyEvent(
        ConversationEventSchema.parse({
          seq,
          serverTime: "2026-12-20T08:00:10.000Z",
          agentId: "m1:t1",
          sessionId: "sess-split",
          kind: "conversation_blocks_appended",
          blocks: [
            {
              id: `b-next-${String(seq)}`,
              sessionId: "sess-split",
              timestamp: "2026-12-20T08:00:10.000Z",
              kind: "assistant_reply",
              text: `Appended reply ${String(seq)}`,
              isError: false,
              truncated: false,
              outputId: null,
            },
          ],
        }),
      );
      metrics.scrollHeight += growPx;
      rerender(view());
      settle();
    },
  };
}

// 标准1：分两步往上挪（前一段已报滚动、后一段未报），来新内容时页面不动、「有新消息」还在。
const TWO_STEP_CASES = POINTERS.flatMap((pointer) => [
  { pointer, firstPx: 40, secondPx: 40 },
  { pointer, firstPx: 35, secondPx: 35 },
  { pointer, firstPx: 60, secondPx: 5 },
]);

it.each(TWO_STEP_CASES)(
  "标准1 分两步往上挪（先挪 $firstPx px 已报滚动、再挪 $secondPx px 未报）后来新内容，页面停在原处且保留「有新消息」（$pointer）",
  ({ pointer, firstPx, secondPx }) => {
    mockPointer(pointer);
    const view = mountDefault();
    view.userScrollTo(AT_BOTTOM_SCROLL_TOP_PX - firstPx);
    const targetTop = AT_BOTTOM_SCROLL_TOP_PX - firstPx - secondPx;
    view.scroller.scrollTop = targetTop;
    view.run("append", FOLLOW_GROW_PX);
    expect(view.scroller.scrollTop).toBe(targetTop);
    expect(queryPill()).not.toBeNull();
  },
);

// 标准2：分三步、每步都不到停跟阈值（64px），累计超线时来新内容同样停在原处、「有新消息」还在。
const THREE_STEP_CASES = POINTERS.flatMap((pointer) => [
  { pointer, stepPx: 30 },
  { pointer, stepPx: 25 },
]);

it.each(THREE_STEP_CASES)(
  "标准2 分三步各往上挪 $stepPx px（前两步已报滚动、第三步未报）后来新内容，页面停在原处且保留「有新消息」（$pointer）",
  ({ pointer, stepPx }) => {
    mockPointer(pointer);
    const view = mountDefault();
    view.userScrollTo(AT_BOTTOM_SCROLL_TOP_PX - stepPx);
    view.userScrollTo(AT_BOTTOM_SCROLL_TOP_PX - 2 * stepPx);
    const targetTop = AT_BOTTOM_SCROLL_TOP_PX - 3 * stepPx;
    view.scroller.scrollTop = targetTop;
    view.run("append", FOLLOW_GROW_PX);
    expect(view.scroller.scrollTop).toBe(targetTop);
    expect(queryPill()).not.toBeNull();
  },
);

// 标准4：暂停跟底期间人往上翻过，内容高度悄悄变高（无内容更新通知）后，可视区长高压不动位置，取消选中仍不得拽回底部。
it("标准4 选区暂停期间先往上翻 40px 已报滚动、内容悄悄变高后可视区长高并再划 30px 未报，取消选区不拽回且保留「有新消息」", async () => {
  mockPointer("coarse");
  const view = mountSilentHeightView();
  selectInReply("coarse", BOLD_PICK);
  view.append(48);
  view.userScrollTo(AT_BOTTOM_SCROLL_TOP_PX - 40);
  await view.growSilently(200);
  view.resizeViewport(600);
  const targetTop = AT_BOTTOM_SCROLL_TOP_PX - 70;
  view.scroller.scrollTop = targetTop;
  selectionChanged(clearSelection);
  view.settle();
  expect(view.scroller.scrollTop).toBe(targetTop);
  expect(queryPill()).not.toBeNull();
});

it("标准4 选区暂停期间未报滚动往上翻 80px、内容悄悄变高后可视区长高，取消选区不拽回且保留「有新消息」", async () => {
  mockPointer("coarse");
  const view = mountSilentHeightView();
  selectInReply("coarse", BOLD_PICK);
  view.append(48);
  const targetTop = AT_BOTTOM_SCROLL_TOP_PX - 80;
  view.scroller.scrollTop = targetTop;
  await view.growSilently(200);
  view.resizeViewport(600);
  selectionChanged(clearSelection);
  view.settle();
  expect(view.scroller.scrollTop).toBe(targetTop);
  expect(queryPill()).not.toBeNull();
});

it("标准4 未选文字时先往上翻 40px 已报滚动、内容悄悄变高后可视区长高并再划 40px 未报，来新内容不拽回且保留「有新消息」", async () => {
  mockPointer("coarse");
  const view = mountSilentHeightView();
  view.userScrollTo(AT_BOTTOM_SCROLL_TOP_PX - 40);
  await view.growSilently(200);
  view.resizeViewport(600);
  const targetTop = AT_BOTTOM_SCROLL_TOP_PX - 80;
  view.scroller.scrollTop = targetTop;
  view.append(48);
  expect(view.scroller.scrollTop).toBe(targetTop);
  expect(queryPill()).not.toBeNull();
});

function captureResizeObservers(): { readonly fire: () => void; readonly restore: () => void } {
  const callbacks: (() => void)[] = [];
  const original = globalThis.ResizeObserver;
  class StubResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      callbacks.push(() => {
        cb([], this);
      });
    }
    observe(): void { /* registered */ }
    unobserve(): void { /* noop */ }
    disconnect(): void { /* noop */ }
  }
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: StubResizeObserver });
  return {
    fire: () => {
      for (const cb of callbacks) cb();
    },
    restore: () => {
      Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: original });
    },
  };
}

// 标准5：内容悄悄变矮，之后可视区长高又缩回（触发 ResizeObserver、期间无滚动事件），人没划过时取消选区仍跟到底、不留「有新消息」。
it("标准5 选区暂停期间内容悄悄变矮，之后可视区长高又缩回，取消选区仍跟到底且不留「有新消息」", async () => {
  const observers = captureResizeObservers();
  try {
    mockPointer("coarse");
    const view = mountDefault();
    selectInReply("coarse", BOLD_PICK);
    view.run("append");
    view.run("append");
    view.shrinkContent(200);
    await Promise.resolve();
    view.resizeViewport(500);
    observers.fire();
    view.resizeViewport(400);
    observers.fire();
    selectionChanged(clearSelection);
    view.settle();
    expect(view.scroller.scrollTop).toBe(view.bottomTop());
    expect(queryPill()).toBeNull();
  } finally {
    observers.restore();
  }
});

// 标准6：分步上划（划 60px 已报、键盘收起、期间有新内容进来、再划 40px 未报）后取消选区，页面不被拽回且保留「有新消息」。
it.each(POINTERS)(
  "标准6 选区暂停时划 60px 已报滚动、键盘收起后来新内容、再划 40px 未报后取消选区，页面停在原处且保留「有新消息」（%s）",
  (pointer) => {
    mockPointer(pointer);
    const view = mountDefault();
    view.resizeViewport(KEYBOARD_UP_HEIGHT_PX);
    const bottomBefore = view.bottomTop();
    view.userScrollTo(bottomBefore);
    selectInReply(pointer, BOLD_PICK);
    view.run("append");
    view.userScrollTo(bottomBefore - 60);
    view.resizeViewport(KEYBOARD_DOWN_HEIGHT_PX);
    view.settle();
    view.run("append");
    const targetTop = bottomBefore - 100;
    view.scroller.scrollTop = targetTop;
    selectionChanged(clearSelection);
    view.settle();
    expect(view.scroller.scrollTop).toBe(targetTop);
    expect(queryPill()).not.toBeNull();
  },
);

// 标准7：往上划、滚动事件还没到时先到的是流式更新，位置不动且必须冒「有新消息」。
it.each(POINTERS)(
  "标准7 未报滚动往上划 80px 时先到流式更新，页面停在原处且冒出「有新消息」（%s）",
  (pointer) => {
    mockPointer(pointer);
    const view = mountDefault();
    const targetTop = AT_BOTTOM_SCROLL_TOP_PX - 80;
    view.scroller.scrollTop = targetTop;
    view.run("stream", FOLLOW_GROW_PX);
    expect(view.scroller.scrollTop).toBe(targetTop);
    expect(queryPill()).not.toBeNull();
  },
);

it("标准7 分两步往上挪（先 40px 已报、再 40px 未报）时先到流式更新，页面停在原处且冒出「有新消息」", () => {
  mockPointer("coarse");
  const view = mountDefault();
  view.userScrollTo(AT_BOTTOM_SCROLL_TOP_PX - 40);
  const targetTop = AT_BOTTOM_SCROLL_TOP_PX - 80;
  view.scroller.scrollTop = targetTop;
  view.run("stream", FOLLOW_GROW_PX);
  expect(view.scroller.scrollTop).toBe(targetTop);
  expect(queryPill()).not.toBeNull();
});

// 标准8：选中文字期间收起内容（新底边仍未低于旧 scrollTop），之后可视区长高压低位置并来新内容，取消选区仍跟到底。
it("标准8 选区暂停期间收起内容后旧内容高未更新，可视区长高压低位置并来长回复后取消选区仍跟到底且无「有新消息」", async () => {
  mockPointer("coarse");
  const view = mountDefault();
  selectInReply("coarse", BOLD_PICK);
  view.run("append");
  view.run("append");
  view.run("append");
  // 收起 144px 后 scrollHeight 从 744 降到 600，maxScrollTop 仍是 200（未压低 scrollTop）。
  view.shrinkContent(144);
  await Promise.resolve();
  // 可视区长高到 500 时真底边变成 100，浏览器把位置压低到 100；没发 scroll 就来长回复。
  view.resizeViewport(500);
  view.run("append", 200);
  selectionChanged(clearSelection);
  view.settle();
  expect(view.scroller.scrollTop).toBe(view.bottomTop());
  expect(queryPill()).toBeNull();
});

// 对照：没往上翻过的，照旧跟到底、不出「有新消息」。
it.each(POINTERS)(
  "对照 没往上翻过时，追加、流式更新和状态变化照旧跟到底且不出「有新消息」（%s）",
  (pointer) => {
    mockPointer(pointer);
    const view = mountDefault();
    for (const trigger of ["append", "stream", "working"] as const) {
      view.run(trigger, FOLLOW_GROW_PX);
      expect(view.scroller.scrollTop).toBe(view.bottomTop());
      expect(queryPill()).toBeNull();
    }
  },
);

it("对照 没往上翻过且没选字时，键盘弹起再收起并来新内容照旧跟到底且不出「有新消息」", () => {
  mockPointer("coarse");
  const view = mountDefault();
  view.resizeViewport(KEYBOARD_UP_HEIGHT_PX);
  view.userScrollTo(view.bottomTop());
  view.resizeViewport(KEYBOARD_DOWN_HEIGHT_PX);
  view.settle();
  view.run("append", FOLLOW_GROW_PX);
  expect(view.scroller.scrollTop).toBe(view.bottomTop());
  expect(queryPill()).toBeNull();
});
