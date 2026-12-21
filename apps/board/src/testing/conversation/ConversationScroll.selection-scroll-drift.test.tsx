// @vitest-environment happy-dom
// 回归测试：#870 选区暂停期间内容长高超过 64px 后，往下滚不误判为滚离底部；往上滚超阈值仍保留胶囊且不拉回。
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AT_BOTTOM_SCROLL_TOP_PX,
  GROWTH_PX,
  clearSelection,
  mockPointer,
  mountConversation,
  queryPill,
  selectInReply,
  selectionChanged,
  type Pointer,
  type SelectionPick,
} from "./conversation-scroll-selection-test-fixture.tsx";

const DRIFT_REPLY = "暂停期间流式长高时的选区测试正文。";
const DRIFT_PICK: SelectionPick = {
  label: "正文选区",
  startNode: "暂停期间",
  startText: "暂停期间",
  endNode: "暂停期间",
  endText: "测试正文",
  expected: "暂停期间流式长高时的选区测试正文",
};
const POINTER_MODES: readonly Pointer[] = ["coarse", "fine"];
const STREAM_GROW_STEPS = 3; // 3 * 48px = 144px > 64px 贴底阈值
const SCROLL_DOWN_DELTA_PX = 20;
const SCROLL_UP_STEP_PX = 40;
const NEAR_BOTTOM_BOUNDARY_PX = 64;
const SCROLL_UP_DELTA_PX = 80;

const savedMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  if (savedMatchMedia !== undefined) {
    Object.defineProperty(window, "matchMedia", savedMatchMedia);
  }
});

function setupGrownPausedConversation(pointer: Pointer, growSteps = STREAM_GROW_STEPS) {
  mockPointer(pointer);
  const view = mountConversation({
    initialStatus: "working",
    replyText: DRIFT_REPLY,
    outsideText: "区外文本",
  });
  selectInReply(pointer, DRIFT_PICK);
  for (let i = 0; i < growSteps; i += 1) {
    view.run("stream");
  }
  expect(view.bottomTop()).toBe(AT_BOTTOM_SCROLL_TOP_PX + growSteps * GROWTH_PX);
  expect(view.scroller.scrollTop).toBe(AT_BOTTOM_SCROLL_TOP_PX);
  expect(queryPill()).not.toBeNull();
  return view;
}

it.each(POINTER_MODES)(
  "#870 选字后流式长高超 64px 并往下滚 20px，清空选区后恢复贴底并收起胶囊（%s）",
  (pointer) => {
    const view = setupGrownPausedConversation(pointer);
    view.userScrollTo(AT_BOTTOM_SCROLL_TOP_PX + SCROLL_DOWN_DELTA_PX);
    expect(queryPill()).not.toBeNull();

    selectionChanged(clearSelection);
    view.settle();

    expect(view.scroller.scrollTop).toBe(view.bottomTop());
    expect(queryPill()).toBeNull();
  },
);

it.each(POINTER_MODES)(
  "#870 选字后流式长高超 64px 并往上滚超 64px，清空选区后不拉回底部且胶囊保留（%s）",
  (pointer) => {
    const view = setupGrownPausedConversation(pointer);
    const scrolledUpTop = AT_BOTTOM_SCROLL_TOP_PX - SCROLL_UP_DELTA_PX;
    view.userScrollTo(scrolledUpTop);

    selectionChanged(clearSelection);
    view.settle();

    expect(view.scroller.scrollTop).toBe(scrolledUpTop);
    expect(queryPill()).not.toBeNull();
  },
);

it.each(POINTER_MODES)(
  "#870 选字后流式长高超 64px，滚到新底边后再往上滚超 64px，清空选区后不拉回底部且胶囊保留（%s）",
  (pointer) => {
    const view = setupGrownPausedConversation(pointer);
    view.userScrollTo(view.bottomTop());
    expect(queryPill()).not.toBeNull();

    const scrolledUpTop = view.bottomTop() - SCROLL_UP_DELTA_PX;
    view.userScrollTo(scrolledUpTop);

    selectionChanged(clearSelection);
    view.settle();

    expect(view.scroller.scrollTop).toBe(scrolledUpTop);
    expect(queryPill()).not.toBeNull();
  },
);

it.each(POINTER_MODES)(
  "#870 选字后流式更新夹在多次小幅往上滚之间累计超 64px，清空选区后不拉回底部且胶囊保留（%s）",
  (pointer) => {
    const view = setupGrownPausedConversation(pointer, 1);
    view.userScrollTo(AT_BOTTOM_SCROLL_TOP_PX - SCROLL_UP_STEP_PX);
    expect(queryPill()).not.toBeNull();

    view.run("stream");
    const scrolledUpTop = AT_BOTTOM_SCROLL_TOP_PX - SCROLL_UP_DELTA_PX;
    view.userScrollTo(scrolledUpTop);
    view.run("stream");

    selectionChanged(clearSelection);
    view.settle();

    expect(view.scroller.scrollTop).toBe(scrolledUpTop);
    expect(queryPill()).not.toBeNull();
  },
);

it.each(POINTER_MODES)(
  "#870 选字后流式长高超 64px 并相对水位恰好往上滚 64px，清空选区后仍恢复贴底并收起胶囊（%s）",
  (pointer) => {
    const view = setupGrownPausedConversation(pointer);
    view.userScrollTo(AT_BOTTOM_SCROLL_TOP_PX - NEAR_BOTTOM_BOUNDARY_PX);
    expect(queryPill()).not.toBeNull();

    selectionChanged(clearSelection);
    view.settle();

    expect(view.scroller.scrollTop).toBe(view.bottomTop());
    expect(queryPill()).toBeNull();
  },
);
