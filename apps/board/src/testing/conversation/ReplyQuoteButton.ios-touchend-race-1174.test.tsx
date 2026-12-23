// @vitest-environment happy-dom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findTextNode } from "../../conversation/messages/quote-selection-test-fixture.tsx";
import {
  ownerBlock,
  renderConversation,
  replyBlock,
  replyElement,
} from "../../conversation/messages/reply-markdown-test-fixture.tsx";

const QUOTE_BAR_ID = "reply-quote-bar";
const FIRST_REPLY_ID = "r-race-1";
const SECOND_REPLY_ID = "r-race-2";
const OWNER_TAIL_ID = "o-race-tail";
const SCROLLER_TOP_PX = 56;
const DOCKED_SCROLLER_HEIGHT_PX = 523;
const INITIAL_SCROLL_TOP_PX = 100;
const SCROLL_MARGIN_PX = 8;

const FIRST_TEXT = [
  "首段文字：用于先挂出底部引用条的基础选区。",
  "次段文字：用于测试手指重新按下长按拖选或往下拖进底边遮挡区。",
].join("\n\n");

const SECOND_TEXT = "第二条回复：用于验证把手拖过单条回复边界后的解锁自愈。";

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalMatchMedia !== undefined) {
    Object.defineProperty(window, "matchMedia", originalMatchMedia);
  }
});

function setupCoarseBoard() {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      media: query,
      matches: query === "(pointer: coarse)",
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  });
  renderConversation([
    replyBlock(FIRST_REPLY_ID, FIRST_TEXT),
    replyBlock(SECOND_REPLY_ID, SECOND_TEXT),
    ownerBlock(OWNER_TAIL_ID, "后继提问：跨出回复边界的终点。"),
  ]);
  const scroller = screen.getByTestId("conversation-scroll");
  const dockedRect = new DOMRect(0, SCROLLER_TOP_PX, 390, DOCKED_SCROLLER_HEIGHT_PX);
  Object.defineProperty(scroller, "getBoundingClientRect", {
    configurable: true,
    value: () => dockedRect,
  });
  scroller.scrollTop = INITIAL_SCROLL_TOP_PX;
  return {
    firstReply: replyElement(FIRST_REPLY_ID),
    secondReply: replyElement(SECOND_REPLY_ID),
    scroller,
    dockedBottom: dockedRect.bottom,
  };
}

function advanceMs(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function applyRangeSelection(startNode: Text, startOffset: number, endNode: Text, endOffset: number): void {
  const sel = document.getSelection();
  if (sel === null) throw new Error("selection unavailable");
  sel.setBaseAndExtent(startNode, startOffset, endNode, endOffset);
  document.dispatchEvent(new Event("selectionchange"));
}

function startPrimaryFinger(target: Element, pointerId: number, x = 72, y = 480): void {
  const point = { identifier: pointerId, clientX: x, clientY: y };
  act(() => {
    fireEvent.pointerDown(target, { pointerType: "touch", pointerId, isPrimary: true, clientX: x, clientY: y });
    fireEvent.touchStart(target, { touches: [point], changedTouches: [point] });
  });
}

function slidePrimaryFinger(target: Element, pointerId: number, x: number, y = 480): void {
  const point = { identifier: pointerId, clientX: x, clientY: y };
  act(() => {
    fireEvent.pointerMove(target, { pointerType: "touch", pointerId, clientX: x, clientY: y });
    fireEvent.touchMove(target, { touches: [point], changedTouches: [point] });
  });
}

function mountInitialQuoteBar(firstReply: HTMLElement): Text {
  const firstNode = findTextNode(firstReply, "首段文字");
  act(() => {
    applyRangeSelection(firstNode, 0, firstNode, 4);
  });
  advanceMs(200);
  expect(screen.queryByTestId(QUOTE_BAR_ID)).not.toBeNull();
  return firstNode;
}

it("#1174 竞态回归 1：引用条已挂出时拖把手跨出单条回复并吞掉 touchend，静默到期后自动清零 touchHeld，后续无按压选字按 150ms 防抖正常弹出", () => {
  const { firstReply, secondReply } = setupCoarseBoard();
  const firstNode = mountInitialQuoteBar(firstReply);
  const secondNode = findTextNode(secondReply, "第二条回复");
  const handleTarget = firstNode.parentElement ?? firstReply;

  startPrimaryFinger(handleTarget, 10);
  act(() => {
    slidePrimaryFinger(handleTarget, 10, 120);
    applyRangeSelection(firstNode, 0, firstNode, 10);
  });
  advanceMs(80);
  act(() => {
    slidePrimaryFinger(handleTarget, 10, 180);
    applyRangeSelection(firstNode, 0, secondNode, 4);
  });

  advanceMs(200);
  expect(screen.queryByTestId(QUOTE_BAR_ID), "跨出单条回复后引用条应收起").toBeNull();

  advanceMs(400);
  expect(screen.queryByTestId(QUOTE_BAR_ID)).toBeNull();

  act(() => {
    applyRangeSelection(secondNode, 0, secondNode, 5);
  });
  advanceMs(200);
  expect(screen.queryByTestId(QUOTE_BAR_ID), "跨界吞 touchend 静默自愈后不应锁死 touchHeld").not.toBeNull();
  expect(screen.getByTestId(QUOTE_BAR_ID).textContent).toContain("第二条回复");
});

it("#1174 竞态回归 2：引用条已挂出时拖把手拉进底部遮挡区并吞掉 touchend，拖动期间不补滚，静默到期后精确补滚一次且不重复累加", () => {
  const { firstReply, scroller, dockedBottom } = setupCoarseBoard();
  let activeBottom = dockedBottom - 40;
  const stubRect = (): DOMRect => new DOMRect(16, activeBottom - 22, 180, 22);
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(stubRect);
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() => {
    const rect = stubRect();
    return Object.assign([rect], { item: (idx: number) => (idx === 0 ? rect : null) });
  });

  const firstNode = mountInitialQuoteBar(firstReply);
  const secondParaNode = findTextNode(firstReply, "次段文字");
  const handleTarget = secondParaNode.parentElement ?? firstReply;
  expect(scroller.scrollTop).toBe(INITIAL_SCROLL_TOP_PX);

  const overflowPx = 6;
  startPrimaryFinger(handleTarget, 20);
  act(() => {
    activeBottom = dockedBottom - 10;
    slidePrimaryFinger(handleTarget, 20, 110, 560);
    applyRangeSelection(firstNode, 0, secondParaNode, 4);
  });
  advanceMs(100);
  act(() => {
    activeBottom = dockedBottom + overflowPx;
    slidePrimaryFinger(handleTarget, 20, 150, 585);
    applyRangeSelection(firstNode, 0, secondParaNode, 12);
  });

  advanceMs(200);
  expect(scroller.scrollTop, "手指尚未停稳静默前不应提前推动 scrollTop").toBe(INITIAL_SCROLL_TOP_PX);

  advanceMs(400);
  expect(scroller.scrollTop, "静默到期后应精确补滚一次（overflow + 8px 留白）").toBe(
    INITIAL_SCROLL_TOP_PX + overflowPx + SCROLL_MARGIN_PX,
  );
  expect(screen.getByTestId(QUOTE_BAR_ID).textContent).toContain("首段文字");
});

it("#1174 竞态回归 3：上一轮吞掉松手事件残留 1 次选区计数时，新一轮 isPrimary 按下会重置计数，单次长按选词不会在 480ms 后抢弹", () => {
  const { firstReply } = setupCoarseBoard();
  const firstNode = findTextNode(firstReply, "首段文字");
  const secondParaNode = findTextNode(firstReply, "次段文字");

  startPrimaryFinger(firstNode.parentElement ?? firstReply, 31);
  act(() => {
    applyRangeSelection(firstNode, 0, firstNode, 4);
  });
  advanceMs(700);
  expect(screen.queryByTestId(QUOTE_BAR_ID)).toBeNull();

  const nextTarget = secondParaNode.parentElement ?? firstReply;
  startPrimaryFinger(nextTarget, 32, 96, 510);
  act(() => {
    applyRangeSelection(secondParaNode, 0, secondParaNode, 4);
  });
  advanceMs(1000);
  expect(screen.queryByTestId(QUOTE_BAR_ID), "新首指应重置残留计数，按住单词未拖动时绝不抢弹").toBeNull();

  act(() => {
    slidePrimaryFinger(nextTarget, 32, 160, 510);
    applyRangeSelection(secondParaNode, 0, secondParaNode, 9);
  });
  advanceMs(200);
  expect(screen.queryByTestId(QUOTE_BAR_ID)).toBeNull();
  advanceMs(500);
  expect(screen.queryByTestId(QUOTE_BAR_ID)).not.toBeNull();
  expect(screen.getByTestId(QUOTE_BAR_ID).textContent).toContain("次段文字：用于测试");
});

it("#1174 竞态回归 4：已有有效选区挂出引用条时手指按下新段落，20ms 后旧选区异步折叠仅收起旧条而不误清 touchHeld，后续长按与拖选全程不抢弹", () => {
  const { firstReply } = setupCoarseBoard();
  mountInitialQuoteBar(firstReply);
  const secondParaNode = findTextNode(firstReply, "次段文字");
  const nextTarget = secondParaNode.parentElement ?? firstReply;

  startPrimaryFinger(nextTarget, 41, 88, 520);
  expect(screen.queryByTestId(QUOTE_BAR_ID)).not.toBeNull();

  advanceMs(20);
  act(() => {
    document.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
  });
  advanceMs(30);
  expect(screen.queryByTestId(QUOTE_BAR_ID), "旧选区折叠后旧引用条应立即收起").toBeNull();

  advanceMs(450);
  act(() => {
    applyRangeSelection(secondParaNode, 0, secondParaNode, 4);
  });
  advanceMs(600);
  expect(screen.queryByTestId(QUOTE_BAR_ID), "新长按选词按住期间引用条不得抢先弹出").toBeNull();

  for (const endOffset of [6, 8, 11, 14]) {
    act(() => {
      slidePrimaryFinger(nextTarget, 41, 88 + endOffset * 6, 520);
      applyRangeSelection(secondParaNode, 0, secondParaNode, endOffset);
    });
    advanceMs(100);
    expect(screen.queryByTestId(QUOTE_BAR_ID), "拖选进行中引用条绝不抢弹").toBeNull();
  }

  advanceMs(500);
  expect(screen.queryByTestId(QUOTE_BAR_ID), "拖选停稳静默到期后挂出新选区引用条").not.toBeNull();
  expect(screen.getByTestId(QUOTE_BAR_ID).textContent).toContain("次段文字：用于测试手指重新按");
});
