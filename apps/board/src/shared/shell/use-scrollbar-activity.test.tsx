// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SCROLLBAR_ACTIVITY_ATTR,
  SCROLLBAR_ACTIVITY_IDLE_MS,
  useScrollbarActivity,
} from "./use-scrollbar-activity.ts";

function ScrollProbe(props: { readonly idleMs?: number }): ReactElement | null {
  useScrollbarActivity(props.idleMs);
  return null;
}

describe("useScrollbarActivity idle lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("marks a scrolled element with data-scrolling='true' and clears it after idle delay", () => {
    render(<ScrollProbe />);
    const box = document.createElement("div");
    document.body.appendChild(box);

    box.dispatchEvent(new Event("scroll", { bubbles: false }));
    expect(box.getAttribute(SCROLLBAR_ACTIVITY_ATTR)).toBe("true");

    vi.advanceTimersByTime(SCROLLBAR_ACTIVITY_IDLE_MS - 1);
    expect(box.getAttribute(SCROLLBAR_ACTIVITY_ATTR)).toBe("true");

    vi.advanceTimersByTime(1);
    expect(box.hasAttribute(SCROLLBAR_ACTIVITY_ATTR)).toBe(false);
  });

  it("resets the idle timer on repeated scrolls and tracks containers independently", () => {
    render(<ScrollProbe />);
    const first = document.createElement("div");
    const second = document.createElement("div");
    document.body.append(first, second);

    first.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(500);
    second.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(200);
    first.dispatchEvent(new Event("scroll"));

    vi.advanceTimersByTime(400);
    expect(first.getAttribute(SCROLLBAR_ACTIVITY_ATTR)).toBe("true");
    expect(second.getAttribute(SCROLLBAR_ACTIVITY_ATTR)).toBe("true");

    vi.advanceTimersByTime(300);
    expect(second.hasAttribute(SCROLLBAR_ACTIVITY_ATTR)).toBe(false);
    expect(first.getAttribute(SCROLLBAR_ACTIVITY_ATTR)).toBe("true");

    vi.advanceTimersByTime(200);
    expect(first.hasAttribute(SCROLLBAR_ACTIVITY_ATTR)).toBe(false);
  });
});

describe("useScrollbarActivity cleanup and document scroll", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("clears listeners, pending timers, and active attributes on unmount", () => {
    const view = render(<ScrollProbe />);
    const box = document.createElement("div");
    document.body.appendChild(box);

    box.dispatchEvent(new Event("scroll"));
    expect(box.getAttribute(SCROLLBAR_ACTIVITY_ATTR)).toBe("true");

    view.unmount();
    expect(box.hasAttribute(SCROLLBAR_ACTIVITY_ATTR)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    box.dispatchEvent(new Event("scroll"));
    expect(box.hasAttribute(SCROLLBAR_ACTIVITY_ATTR)).toBe(false);
  });

  it("handles document scroll events via scrollingElement", () => {
    render(<ScrollProbe />);
    const original = document.scrollingElement;
    const scroller = document.documentElement;
    Object.defineProperty(document, "scrollingElement", { configurable: true, get: () => scroller });
    try {
      document.dispatchEvent(new Event("scroll"));
      expect(scroller.getAttribute(SCROLLBAR_ACTIVITY_ATTR)).toBe("true");
      vi.advanceTimersByTime(SCROLLBAR_ACTIVITY_IDLE_MS);
      expect(scroller.hasAttribute(SCROLLBAR_ACTIVITY_ATTR)).toBe(false);
    } finally {
      Object.defineProperty(document, "scrollingElement", { configurable: true, get: () => original });
    }
  });
});
