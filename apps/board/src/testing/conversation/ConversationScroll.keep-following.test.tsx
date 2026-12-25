// @vitest-environment happy-dom
// 验收测试：人在底部、或往上翻过又划回底部时，页面变高变矮（收起内容、键盘收起、内容悄悄长高）之后照旧跟到底。
// 只碰外部可见行为：滚动区 scrollTop 与「有新消息」胶囊。
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearSelection,
  mockPointer,
  mountConversation,
  queryPill,
  selectInReply,
  selectionChanged,
  type ConversationScrollView,
} from "./conversation-scroll-selection-test-fixture.tsx";

const KEYBOARD_UP_HEIGHT_PX = 300;
const KEYBOARD_DOWN_HEIGHT_PX = 400;
const REPLY_GROW_PX = 150;
const COLLAPSED_PX = 100;
const LONG_COLLAPSED_PX = 500;
const TALL_HEIGHT_PX = 600;
const SILENT_GROW_PX = 200;
const REPLY_PICK = {
  label: "正文", startNode: "结论", startText: "结论", endNode: "结论", endText: "后文", expected: "结论和后文",
};

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
const originalResizeObserver = globalThis.ResizeObserver;
const resizeCallbacks: (() => void)[] = [];

class StubResizeObserver {
  constructor(cb: ResizeObserverCallback) {
    resizeCallbacks.push(() => {
      cb([], this);
    });
  }
  observe(): void { /* registered */ }
  unobserve(): void { /* noop */ }
  disconnect(): void { /* noop */ }
}

beforeEach(() => {
  vi.useFakeTimers();
  resizeCallbacks.length = 0;
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: StubResizeObserver });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: originalResizeObserver });
  if (originalMatchMedia !== undefined) {
    Object.defineProperty(window, "matchMedia", originalMatchMedia);
  }
});

function mount(): ConversationScrollView {
  mockPointer("coarse");
  return mountConversation({ initialStatus: "working", replyText: "结论和后文 mixed English。", outsideText: "消息区外" });
}

function resizeAndNotify(view: ConversationScrollView, px: number): void {
  view.resizeViewport(px);
  view.settle();
  act(() => {
    for (const cb of resizeCallbacks) cb();
  });
  view.settle();
}

async function collapse(view: ConversationScrollView, px: number): Promise<void> {
  view.shrinkContent(px);
  await Promise.resolve();
  view.settle();
}

/** 来一条长回复后离底部还差多少、有没有冒「有新消息」。 */
function appendReply(view: ConversationScrollView): { readonly fromBottomPx: number; readonly pill: boolean } {
  view.run("append", REPLY_GROW_PX);
  return { fromBottomPx: view.bottomTop() - view.scroller.scrollTop, pill: queryPill() !== null };
}

const FOLLOWED = { fromBottomPx: 0, pill: false };

it("键盘弹着时往上翻、收起键盘、再划回底部，来新回复照旧跟到底", () => {
  const view = mount();
  resizeAndNotify(view, KEYBOARD_UP_HEIGHT_PX);
  view.userScrollTo(view.bottomTop() - 200);
  resizeAndNotify(view, KEYBOARD_DOWN_HEIGHT_PX);
  view.userScrollTo(view.bottomTop());
  expect(appendReply(view)).toEqual(FOLLOWED);
});

it.each([0, 20])(
  "往上翻、收起一段内容、再划回离底 %s px 处，来新回复照旧跟到底",
  async (fromBottomPx) => {
    const view = mount();
    view.userScrollTo(0);
    await collapse(view, COLLAPSED_PX);
    view.userScrollTo(view.bottomTop() - fromBottomPx);
    expect(appendReply(view)).toEqual(FOLLOWED);
  },
);

it("收起一大段内容后，每次划回底部，来新回复都跟到底", async () => {
  const view = mount();
  for (let i = 0; i < 5; i += 1) view.run("append", REPLY_GROW_PX);
  view.userScrollTo(100);
  await collapse(view, LONG_COLLAPSED_PX);
  for (let i = 0; i < 2; i += 1) {
    view.userScrollTo(view.bottomTop());
    expect(appendReply(view)).toEqual(FOLLOWED);
  }
});

it("往上翻、收起一段内容、再划回底部后键盘弹起，页面仍贴在底部", async () => {
  const view = mount();
  view.userScrollTo(0);
  await collapse(view, COLLAPSED_PX);
  view.userScrollTo(view.bottomTop());
  resizeAndNotify(view, KEYBOARD_UP_HEIGHT_PX);
  expect(view.scroller.scrollTop).toBe(view.bottomTop());
});

it("键盘弹着时只往上挪 80 px，收起键盘被直接压到底部（布局回调先于 scroll），来新回复照旧跟到底", () => {
  const view = mount();
  resizeAndNotify(view, KEYBOARD_UP_HEIGHT_PX);
  view.userScrollTo(view.bottomTop());
  view.userScrollTo(view.bottomTop() - 80);
  view.resizeViewport(KEYBOARD_DOWN_HEIGHT_PX);
  act(() => {
    for (const cb of resizeCallbacks) cb();
  });
  view.settle();
  expect(appendReply(view)).toEqual(FOLLOWED);
});

// 不管中间页面怎么变，人划回最底部以后，来新回复都要跟到底。
const PAGE_CHANGES: Readonly<Record<string, (view: ConversationScrollView) => Promise<void> | void>> = {
  "键盘弹起": (view) => { resizeAndNotify(view, KEYBOARD_UP_HEIGHT_PX); },
  "键盘收起": (view) => { resizeAndNotify(view, KEYBOARD_DOWN_HEIGHT_PX); },
  "收起内容": (view) => collapse(view, COLLAPSED_PX),
  "来长回复": (view) => { view.run("append", REPLY_GROW_PX); },
};
const CHANGE_PAIRS = Object.keys(PAGE_CHANGES).flatMap((first) =>
  Object.keys(PAGE_CHANGES).map((second) => ({ first, second })),
);

it.each(CHANGE_PAIRS)(
  "往上翻很远后先$first、再$second，划回底部来新回复照旧跟到底",
  async ({ first, second }) => {
    const view = mount();
    for (let i = 0; i < 6; i += 1) view.run("append", REPLY_GROW_PX);
    resizeAndNotify(view, KEYBOARD_UP_HEIGHT_PX);
    view.userScrollTo(view.bottomTop() - 400);
    await PAGE_CHANGES[first]?.(view);
    await PAGE_CHANGES[second]?.(view);
    view.userScrollTo(view.bottomTop());
    expect(appendReply(view)).toEqual(FOLLOWED);
  },
);

it("选字时可视区长高、同一帧内容悄悄长高，没往上翻过的取消选字后照旧跟到底", async () => {
  const view = mount();
  selectInReply("coarse", REPLY_PICK);
  view.run("append");
  view.resizeViewport(TALL_HEIGHT_PX);
  view.growSilently(SILENT_GROW_PX);
  await Promise.resolve();
  view.settle();
  act(() => {
    for (const cb of resizeCallbacks) cb();
  });
  selectionChanged(clearSelection);
  view.settle();
  expect(view.scroller.scrollTop).toBe(view.bottomTop());
  expect(queryPill()).toBeNull();
});

it("可视区长高、内容悄悄长高后新回复赶在下一帧前到，没往上翻过的照旧跟到底", async () => {
  const view = mount();
  view.resizeViewport(TALL_HEIGHT_PX);
  view.growSilently(SILENT_GROW_PX);
  await Promise.resolve();
  expect(appendReply(view)).toEqual(FOLLOWED);
});
