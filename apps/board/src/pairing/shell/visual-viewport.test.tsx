// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  KEYBOARD_OPEN_CLASS, bindDetailVisualViewport, clearDetailShellViewportStyle, computeDetailViewportMetrics,
  formatBoardShellClassName, isPinchZoomed, isViewportLockedDetailOpen, syncDetailShellViewport,
  useDetailShellViewport, useDetailVisualViewport, type ViewportWindowLike, type VisualViewportLike,
} from "./visual-viewport.ts";

afterEach(() => { cleanup(); });

class MockEventHub {
  private readonly map = new Map<string, Set<() => void>>();

  add(type: string, listener: () => void): void {
    const bucket = this.map.get(type) ?? new Set<() => void>();
    this.map.set(type, bucket);
    bucket.add(listener);
  }

  remove(type: string, listener: () => void): void { this.map.get(type)?.delete(listener); }
  emit(type: string): void { for (const fn of [...(this.map.get(type) ?? [])]) fn(); }

  totalListeners(): number {
    let count = 0;
    for (const bucket of this.map.values()) count += bucket.size;
    return count;
  }
}

interface MockVisualViewport extends VisualViewportLike {
  height: number; offsetTop: number; scale: number; readonly hub: MockEventHub;
}

interface MockViewportWindow extends ViewportWindowLike {
  innerHeight: number; scrollX: number; scrollY: number; visualViewport: MockVisualViewport | null;
  readonly hub: MockEventHub; readonly scrollCalls: [number, number][];
}

function createMockVisualViewport(height: number, offsetTop = 0, scale = 1): MockVisualViewport {
  const hub = new MockEventHub();
  return {
    height, offsetTop, scale, hub,
    addEventListener: (type, listener) => { hub.add(type, listener); },
    removeEventListener: (type, listener) => { hub.remove(type, listener); },
  };
}

function createMockWindow(options: {
  readonly innerHeight?: number; readonly scrollY?: number;
  readonly visualViewport?: MockVisualViewport | null; readonly emitScrollOnScrollTo?: boolean;
}): MockViewportWindow {
  const hub = new MockEventHub();
  const scrollCalls: [number, number][] = [];
  const innerHeight = options.innerHeight ?? 844;
  const win: MockViewportWindow = {
    innerHeight, scrollX: 0, scrollY: options.scrollY ?? 0,
    visualViewport: options.visualViewport === undefined ? createMockVisualViewport(innerHeight) : options.visualViewport,
    hub, scrollCalls,
    scrollTo: (x, y) => {
      scrollCalls.push([x, y]); win.scrollX = x; win.scrollY = y;
      if (options.emitScrollOnScrollTo === true) hub.emit("scroll");
    },
    addEventListener: (type, listener) => { hub.add(type, listener); },
    removeEventListener: (type, listener) => { hub.remove(type, listener); },
  };
  return win;
}

function ShellProbe(props: { readonly active: boolean }): ReactElement {
  const ref = useDetailVisualViewport(props.active);
  return <div ref={ref} data-testid="shell-probe" className="board-shell" />;
}

function ShellOfflineProbe(props: { readonly active: boolean; readonly offline: boolean }): ReactElement {
  const { shellRef, isKeyboardOpen } = useDetailShellViewport(props.active);
  const cls = formatBoardShellClassName({ detailOpen: props.active, keyboardOpen: isKeyboardOpen, offline: props.offline });
  return <div ref={shellRef} data-testid="shell-offline-probe" className={cls} />;
}

async function withPatchedGlobalVisualViewport(
  initialHeight: number,
  run: (vv: MockVisualViewport) => Promise<void> | void,
): Promise<void> {
  const originalVv = Reflect.get(window, "visualViewport");
  const originalInnerHeight = window.innerHeight;
  const vv = createMockVisualViewport(initialHeight, 0);
  Object.defineProperty(window, "innerHeight", { configurable: true, value: initialHeight });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
  try {
    await run(vv);
  } finally {
    Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: originalVv });
  }
}

describe("computeDetailViewportMetrics", () => {
  it("keeps shell inactive when visualViewport matches full layout viewport", () => {
    expect(computeDetailViewportMetrics({ layoutHeight: 844, visualHeight: 844, offsetTop: 0, scale: 1 }))
      .toEqual({ active: false, keyboardOpen: false, heightPx: null, offsetTopPx: 0 });
  });

  it("detects keyboard open from height shrink even when iOS scrolls visualViewport offsetTop to bottom", () => {
    expect(computeDetailViewportMetrics({ layoutHeight: 844, visualHeight: 520, offsetTop: 0, scale: 1 }))
      .toEqual({ active: true, keyboardOpen: true, heightPx: 520, offsetTopPx: 0 });
    expect(computeDetailViewportMetrics({ layoutHeight: 844, visualHeight: 520, offsetTop: 64, scale: 1 }))
      .toEqual({ active: true, keyboardOpen: true, heightPx: 520, offsetTopPx: 64 });
    expect(computeDetailViewportMetrics({ layoutHeight: 844, visualHeight: 520, offsetTop: 324, scale: 1 }))
      .toEqual({ active: true, keyboardOpen: true, heightPx: 520, offsetTopPx: 324 });
    expect(computeDetailViewportMetrics({ layoutHeight: 844, visualHeight: 520, offsetTop: 500, scale: 1 }))
      .toEqual({ active: true, keyboardOpen: true, heightPx: 520, offsetTopPx: 324 });
    expect(computeDetailViewportMetrics({ layoutHeight: 844, visualHeight: 810, offsetTop: 12, scale: 1 }))
      .toEqual({ active: true, keyboardOpen: false, heightPx: 810, offsetTopPx: 12 });
  });

  it("stands down when pinch-zoom scale exceeds 1.01 or inputs are non-positive", () => {
    expect(computeDetailViewportMetrics({ layoutHeight: 844, visualHeight: 422, offsetTop: 80, scale: 2 }))
      .toEqual({ active: false, keyboardOpen: false, heightPx: null, offsetTopPx: 0 });
    expect(computeDetailViewportMetrics({ layoutHeight: 0, visualHeight: 520, offsetTop: 0, scale: 1 }))
      .toEqual({ active: false, keyboardOpen: false, heightPx: null, offsetTopPx: 0 });
  });
});

describe("bindDetailVisualViewport", () => {
  it("follows keyboard open, full-bottom offsetTop shift, and keyboard close while resetting minHeight and scrollY", () => {
    const vv = createMockVisualViewport(844, 0);
    const win = createMockWindow({ innerHeight: 844, scrollY: 120, visualViewport: vv });
    const shell = document.createElement("div");

    const detach = bindDetailVisualViewport(shell, win);
    expect(win.scrollY).toBe(0);
    expect(shell.style.minHeight).toBe("");
    expect(shell.style.height).toBe("");
    expect(shell.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(false);

    vv.height = 520;
    vv.offsetTop = 324;
    vv.hub.emit("resize");
    vv.hub.emit("scroll");
    expect(shell.style.minHeight).toBe("0");
    expect(shell.style.height).toBe("520px");
    expect(shell.style.maxHeight).toBe("520px");
    expect(shell.style.position).toBe("relative");
    expect(shell.style.top).toBe("324px");
    expect(shell.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(true);

    win.scrollY = 95;
    vv.height = 844;
    vv.offsetTop = 0;
    vv.hub.emit("resize");
    expect(win.scrollY).toBe(0);
    expect(shell.style.minHeight).toBe("");
    expect(shell.style.height).toBe("");
    expect(shell.style.maxHeight).toBe("");
    expect(shell.style.position).toBe("");
    expect(shell.style.top).toBe("");
    expect(shell.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(false);

    detach();
    expect(vv.hub.totalListeners()).toBe(0);
    expect(win.hub.totalListeners()).toBe(0);
  });
});

describe("bindDetailVisualViewport pinch-zoom guard", () => {
  it("clears inline styles without calling scrollTo(0, 0) during pinch-zoom resize or scroll", () => {
    const vv = createMockVisualViewport(520, 0, 1);
    const win = createMockWindow({ innerHeight: 844, visualViewport: vv });
    const shell = document.createElement("div");

    const detach = bindDetailVisualViewport(shell, win);
    expect(shell.style.height).toBe("520px");
    expect(shell.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(true);
    expect(isPinchZoomed(win)).toBe(false);

    win.scrollCalls.length = 0;
    vv.scale = 1.5;
    vv.height = 422;
    vv.offsetTop = 80;
    win.scrollX = 35;
    win.scrollY = 140;
    expect(isPinchZoomed(win)).toBe(true);

    vv.hub.emit("resize");
    vv.hub.emit("scroll");
    win.hub.emit("scroll");
    expect(win.scrollCalls).toEqual([]);
    expect(win.scrollX).toBe(35);
    expect(win.scrollY).toBe(140);
    expect(shell.style.minHeight).toBe("");
    expect(shell.style.height).toBe("");
    expect(shell.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(false);

    vv.scale = 1;
    vv.height = 844;
    vv.offsetTop = 0;
    vv.hub.emit("resize");
    expect(win.scrollCalls).toEqual([[0, 0]]);
    expect(win.scrollX).toBe(0);
    expect(win.scrollY).toBe(0);

    detach();
  });
});

describe("syncDetailShellViewport fallback & computed minHeight override", () => {
  it("degrades safely when visualViewport is unavailable and avoids scroll re-entrancy loops", () => {
    const win = createMockWindow({ innerHeight: 844, scrollY: 75, visualViewport: null, emitScrollOnScrollTo: true });
    const shell = document.createElement("div");
    shell.style.minHeight = "0";
    shell.style.height = "500px";
    shell.classList.add(KEYBOARD_OPEN_CLASS);

    const state = syncDetailShellViewport(shell, win);
    expect(state.active).toBe(false);
    expect(win.scrollY).toBe(0);
    expect(shell.style.minHeight).toBe("");
    expect(shell.style.height).toBe("");
    expect(shell.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(false);

    const detach = bindDetailVisualViewport(shell, win);
    win.scrollY = 40;
    win.hub.emit("scroll");
    expect(win.scrollY).toBe(0);
    detach();
    expect(win.hub.totalListeners()).toBe(0);

    shell.style.minHeight = "0";
    shell.style.height = "480px";
    clearDetailShellViewportStyle(shell);
    expect(shell.style.minHeight).toBe("");
    expect(shell.style.height).toBe("");
  });

  it("overrides stylesheet .board-shell min-height during keyboard shrink and restores on close", () => {
    const styleEl = document.createElement("style");
    styleEl.textContent = ".board-shell { min-height: 100dvh; }";
    document.head.appendChild(styleEl);
    const shell = document.createElement("div");
    shell.className = "board-shell";
    document.body.appendChild(shell);
    const vv = createMockVisualViewport(520, 0);
    const win = createMockWindow({ innerHeight: 844, visualViewport: vv });

    try {
      syncDetailShellViewport(shell, win);
      expect(["0", "0px"]).toContain(window.getComputedStyle(shell).minHeight);
      expect(window.getComputedStyle(shell).height).toBe("520px");

      vv.height = 844;
      syncDetailShellViewport(shell, win);
      expect(shell.style.minHeight).toBe("");
      expect(window.getComputedStyle(shell).minHeight).toBe("100dvh");
    } finally {
      shell.remove();
      styleEl.remove();
    }
  });
});

describe("useDetailVisualViewport", () => {
  it("syncs with window.visualViewport while active and cleans up styles and listeners on deactivation or unmount", async () => {
    await withPatchedGlobalVisualViewport(844, (vv) => {
      const view = render(<ShellProbe active />);
      const probe = screen.getByTestId("shell-probe");

      act(() => { vv.height = 520; vv.offsetTop = 20; vv.hub.emit("resize"); });
      expect(probe.style.minHeight).toBe("0");
      expect(probe.style.height).toBe("520px");
      expect(probe.style.top).toBe("20px");
      expect(probe.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(true);

      view.rerender(<ShellProbe active={false} />);
      expect(probe.style.minHeight).toBe("");
      expect(probe.style.height).toBe("");
      expect(probe.style.top).toBe("");
      expect(probe.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(false);
      expect(vv.hub.totalListeners()).toBe(0);

      view.rerender(<ShellProbe active />);
      expect(probe.style.minHeight).toBe("0");
      expect(probe.style.height).toBe("520px");
      expect(vv.hub.totalListeners()).toBe(2);

      view.unmount();
      expect(vv.hub.totalListeners()).toBe(0);
    });
  });
});

describe("useDetailShellViewport offline className & DOM mutation sync", () => {
  it("preserves board-shell--keyboard-open across offline/online className toggles and child DOM mutations", async () => {
    await withPatchedGlobalVisualViewport(844, async (vv) => {
      const view = render(<ShellOfflineProbe active offline={false} />);
      const probe = screen.getByTestId("shell-offline-probe");
      const hint = document.createElement("p");
      probe.appendChild(hint);

      act(() => { vv.height = 520; vv.offsetTop = 324; vv.hub.emit("resize"); });
      expect(probe.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(true);
      expect(probe.style.top).toBe("324px");

      view.rerender(<ShellOfflineProbe active offline />);
      expect(probe.classList.contains("board-shell--offline")).toBe(true);
      expect(probe.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(true);

      view.rerender(<ShellOfflineProbe active offline={false} />);
      expect(probe.classList.contains("board-shell--offline")).toBe(false);
      expect(probe.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(true);

      vv.offsetTop = 0;
      hint.remove();
      await Promise.resolve();
      expect(["", "0px"]).toContain(probe.style.top);
      expect(probe.style.height).toBe("520px");
      expect(probe.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(true);
      view.unmount();
    });
  });
});

describe("isViewportLockedDetailOpen", () => {
  it("locks detail viewport only when workspace is ready and detail stage is rendered", () => {
    expect(isViewportLockedDetailOpen({ isAuthenticated: false, isWorkspaceReady: true, isWideViewport: false, hasSelection: true, isDevicesOpen: false })).toBe(false);
    expect(isViewportLockedDetailOpen({ isAuthenticated: true, isWorkspaceReady: false, isWideViewport: false, hasSelection: true, isDevicesOpen: false })).toBe(false);
    expect(isViewportLockedDetailOpen({ isAuthenticated: true, isWorkspaceReady: true, isWideViewport: false, hasSelection: true, isDevicesOpen: false })).toBe(true);
    expect(isViewportLockedDetailOpen({ isAuthenticated: true, isWorkspaceReady: true, isWideViewport: false, hasSelection: true, isDevicesOpen: true })).toBe(false);
    expect(isViewportLockedDetailOpen({ isAuthenticated: true, isWorkspaceReady: false, isWideViewport: true, hasSelection: false, isDevicesOpen: true })).toBe(false);
    expect(isViewportLockedDetailOpen({ isAuthenticated: true, isWorkspaceReady: false, isWideViewport: true, hasSelection: true, isDevicesOpen: false })).toBe(false);
    expect(isViewportLockedDetailOpen({ isAuthenticated: true, isWorkspaceReady: true, isWideViewport: true, hasSelection: false, isDevicesOpen: true })).toBe(true);
    expect(isViewportLockedDetailOpen({ isAuthenticated: true, isWorkspaceReady: true, isWideViewport: true, hasSelection: true, isDevicesOpen: false })).toBe(true);
    expect(isViewportLockedDetailOpen({ isAuthenticated: true, isWorkspaceReady: true, isWideViewport: true, hasSelection: false, isDevicesOpen: false })).toBe(false);
  });
});
