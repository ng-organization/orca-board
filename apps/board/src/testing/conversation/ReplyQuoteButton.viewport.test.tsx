// @vitest-environment happy-dom
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { readViewportBounds } from "../../conversation/messages/quote-selection-dom.ts";
import { getQuoteButton } from "../../conversation/messages/quote-selection-test-fixture.tsx";
import { replyBlock, replyElement } from "../../conversation/messages/reply-markdown-test-fixture.tsx";
import {
  changeSelection,
  mountReplies,
  placeSelection,
  selectSpan,
  setupQuoteTests,
  stubPhoneWindow,
  wait,
} from "./reply-quote-touch-test-fixture.tsx";

const REPLY_TEXT = "**结论。**后文紧跟着写；全角标点「按住」、（别挡），行吗？中英混排 Safari 拖到这里。";

const originalVisualViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");

setupQuoteTests();

afterEach(() => {
  if (originalVisualViewport === undefined) Reflect.deleteProperty(window, "visualViewport");
  else Object.defineProperty(window, "visualViewport", originalVisualViewport);
});

interface StubbedViewport {
  readonly update: (next: { offsetLeft?: number; offsetTop?: number; width?: number; height?: number }) => void;
  readonly emit: (type: "resize" | "scroll") => void;
}

function stubVisualViewport(initial: {
  offsetLeft: number;
  offsetTop: number;
  width: number;
  height: number;
}): StubbedViewport {
  const state = { ...initial };
  const listeners: Record<"resize" | "scroll", Set<() => void>> = {
    resize: new Set(),
    scroll: new Set(),
  };
  const vv = {
    get offsetLeft() { return state.offsetLeft; },
    get offsetTop() { return state.offsetTop; },
    get width() { return state.width; },
    get height() { return state.height; },
    addEventListener: (type: string, cb: () => void) => {
      if (type === "resize" || type === "scroll") listeners[type].add(cb);
    },
    removeEventListener: (type: string, cb: () => void) => {
      if (type === "resize" || type === "scroll") listeners[type].delete(cb);
    },
  };
  Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
  return {
    update: (next) => { Object.assign(state, next); },
    emit: (type) => {
      act(() => {
        for (const cb of listeners[type]) cb();
      });
    },
  };
}

it("readViewportBounds reflects visualViewport offset and clamps dimensions to window", () => {
  stubPhoneWindow();
  stubVisualViewport({ offsetLeft: 60, offsetTop: 120, width: 200, height: 400 });
  expect(readViewportBounds()).toEqual({ left: 60, top: 120, width: 200, height: 400 });

  stubVisualViewport({ offsetLeft: 0, offsetTop: 0, width: 500, height: 1000 });
  expect(readViewportBounds()).toEqual({ left: 0, top: 0, width: 390, height: 844 });

  Object.defineProperty(window, "visualViewport", { configurable: true, value: null });
  expect(readViewportBounds()).toEqual({ left: 0, top: 0, width: 390, height: 844 });
});

it("floating quote button repositions when visualViewport shrinks for keyboard and shifts on zoom", () => {
  stubPhoneWindow();
  const vv = stubVisualViewport({ offsetLeft: 0, offsetTop: 0, width: 390, height: 844 });
  const { scroller } = mountReplies("fine", [replyBlock("r-1", REPLY_TEXT)]);
  const reply = replyElement("r-1");
  placeSelection(scroller, { bottom: 520 });
  changeSelection(() => { selectSpan(reply, "结论。"); }, 200);

  let pill = getQuoteButton();
  expect([pill.style.top, pill.style.left]).toEqual(["528px", "174px"]);

  vv.update({ offsetTop: 10, height: 500 });
  vv.emit("resize");
  pill = getQuoteButton();
  expect([pill.style.top, pill.style.left]).toEqual(["458px", "174px"]);

  vv.update({ offsetLeft: 200, offsetTop: 200, width: 180, height: 300 });
  vv.emit("scroll");
  pill = getQuoteButton();
  expect([pill.style.top, pill.style.left]).toEqual(["448px", "208px"]);
});

it("pressing floating quote button prevents default and keeps selected text intact", () => {
  stubPhoneWindow();
  stubVisualViewport({ offsetLeft: 0, offsetTop: 0, width: 390, height: 844 });
  const { scroller } = mountReplies("fine", [replyBlock("r-1", REPLY_TEXT)]);
  const reply = replyElement("r-1");
  placeSelection(scroller, { bottom: 200 });
  changeSelection(() => { selectSpan(reply, "结论。", "后文紧跟着写"); }, 200);
  wait(0);

  const button = getQuoteButton();
  const pointerDown = new Event("pointerdown", { bubbles: true, cancelable: true });
  const mouseDown = new Event("mousedown", { bubbles: true, cancelable: true });
  act(() => {
    button.dispatchEvent(pointerDown);
    button.dispatchEvent(mouseDown);
  });

  expect(pointerDown.defaultPrevented).toBe(true);
  expect(mouseDown.defaultPrevented).toBe(true);
  expect(document.getSelection()?.isCollapsed).toBe(false);
  expect(document.getSelection()?.toString()).toBe("结论。后文紧跟着写");
});

it("pressing docked quote bar and button prevents default and keeps selected text intact", () => {
  stubPhoneWindow();
  const { scroller } = mountReplies("coarse", [replyBlock("r-1", REPLY_TEXT)]);
  const reply = replyElement("r-1");
  placeSelection(scroller, { bottom: 200 });
  changeSelection(() => { selectSpan(reply, "结论。", "后文紧跟着写"); }, 200);

  const bar = screen.getByTestId("reply-quote-bar");
  const button = screen.getByTestId("reply-quote-button");
  const barMouseDown = new Event("mousedown", { bubbles: true, cancelable: true });
  const btnPointerDown = new Event("pointerdown", { bubbles: true, cancelable: true });
  act(() => {
    bar.dispatchEvent(barMouseDown);
    fireEvent(button, btnPointerDown);
  });

  expect(barMouseDown.defaultPrevented).toBe(true);
  expect(btnPointerDown.defaultPrevented).toBe(true);
  expect(document.getSelection()?.isCollapsed).toBe(false);
  expect(document.getSelection()?.toString()).toBe("结论。后文紧跟着写");
});
