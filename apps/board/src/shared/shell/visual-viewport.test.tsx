// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  KEYBOARD_OPEN_CLASS, bindDetailVisualViewport, clearDetailShellViewportStyle, computeDetailViewportMetrics,
  formatBoardShellClassName, isPinchZoomed, isViewportLockedDetailOpen, syncDetailShellViewport,
  useDetailShellViewport, useDetailVisualViewport, type ViewportWindowLike, type VisualViewportLike,
} from "./visual-viewport.ts";

afterEach(() => { cleanup(); });

class MockEventHub {
  private readonly map = new Map<string, Set<() => void>>();
  add(type: string, fn: () => void): void { const b = this.map.get(type) ?? new Set<() => void>(); this.map.set(type, b); b.add(fn); }
  remove(type: string, fn: () => void): void { this.map.get(type)?.delete(fn); }
  emit(type: string): void { for (const fn of [...(this.map.get(type) ?? [])]) fn(); }
  totalListeners(): number { let c = 0; for (const b of this.map.values()) c += b.size; return c; }
}

interface MockVisualViewport extends VisualViewportLike { height: number; offsetTop: number; scale: number; readonly hub: MockEventHub; }
interface MockViewportWindow extends ViewportWindowLike {
  innerHeight: number; innerWidth: number; scrollX: number; scrollY: number; visualViewport: MockVisualViewport | null;
  readonly hub: MockEventHub; readonly scrollCalls: [number, number][];
  readonly pendingFrameCount: () => number; readonly flushNextFrame: () => boolean; readonly flushAllFrames: () => number;
}

function createMockVisualViewport(height: number, offsetTop = 0, scale = 1): MockVisualViewport {
  const hub = new MockEventHub();
  return { height, offsetTop, scale, hub, addEventListener: (t, fn) => { hub.add(t, fn); }, removeEventListener: (t, fn) => { hub.remove(t, fn); } };
}

function createMockWindow(options: {
  readonly innerHeight?: number; readonly innerWidth?: number; readonly scrollY?: number;
  readonly visualViewport?: MockVisualViewport | null; readonly emitScrollOnScrollTo?: boolean;
}): MockViewportWindow {
  const hub = new MockEventHub(), scrollCalls: [number, number][] = [], frameQueue = new Map<number, () => void>();
  const innerHeight = options.innerHeight ?? 844;
  let nextFrameId = 1;
  const flushNextFrame = (): boolean => {
    const next = frameQueue.entries().next();
    if (next.done === true) return false;
    frameQueue.delete(next.value[0]); next.value[1](); return true;
  };
  const win: MockViewportWindow = {
    innerHeight, innerWidth: options.innerWidth ?? 390, scrollX: 0, scrollY: options.scrollY ?? 0,
    visualViewport: options.visualViewport === undefined ? createMockVisualViewport(innerHeight) : options.visualViewport,
    hub, scrollCalls, pendingFrameCount: () => frameQueue.size, flushNextFrame,
    flushAllFrames: () => { let ran = 0; while (ran < 16 && flushNextFrame()) ran += 1; return ran; },
    requestAnimationFrame: (cb) => { const id = nextFrameId; nextFrameId += 1; frameQueue.set(id, cb); return id; },
    cancelAnimationFrame: (id) => { frameQueue.delete(id); },
    scrollTo: (x, y) => { scrollCalls.push([x, y]); win.scrollX = x; win.scrollY = y; if (options.emitScrollOnScrollTo === true) hub.emit("scroll"); },
    addEventListener: (t, fn) => { hub.add(t, fn); }, removeEventListener: (t, fn) => { hub.remove(t, fn); },
  };
  return win;
}

function ShellProbe(props: { readonly active: boolean }): ReactElement {
  return <div ref={useDetailVisualViewport(props.active)} data-testid="shell-probe" className="board-shell" />;
}
function ShellOfflineProbe(props: { readonly active: boolean; readonly offline: boolean }): ReactElement {
  const { shellRef, isKeyboardOpen } = useDetailShellViewport(props.active);
  const cls = formatBoardShellClassName({ detailOpen: props.active, keyboardOpen: isKeyboardOpen, offline: props.offline });
  return <div ref={shellRef} data-testid="shell-offline-probe" data-keyboard-open={String(isKeyboardOpen)} className={cls}><textarea data-testid="shell-offline-input" /></div>;
}

async function withPatchedGlobalVisualViewport(initialHeight: number, run: (vv: MockVisualViewport) => Promise<void> | void): Promise<void> {
  const originalVv = Reflect.get(window, "visualViewport"), originalInnerHeight = window.innerHeight;
  const vv = createMockVisualViewport(initialHeight, 0);
  Object.defineProperty(window, "innerHeight", { configurable: true, value: initialHeight });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
  try { await run(vv); } finally {
    Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: originalVv });
  }
}

describe("computeDetailViewportMetrics", () => {
  it("keeps shell inactive when visualViewport matches full layout viewport", () => {
    expect(computeDetailViewportMetrics({ layoutHeight: 844, visualHeight: 844, offsetTop: 0, scale: 1 })).toEqual({ active: false, keyboardOpen: false, heightPx: null, offsetTopPx: 0 });
  });
  it("detects keyboard open from height shrink even when iOS scrolls visualViewport offsetTop to bottom", () => {
    expect(computeDetailViewportMetrics({ layoutHeight: 844, visualHeight: 520, offsetTop: 0, scale: 1 })).toEqual({ active: true, keyboardOpen: true, heightPx: 520, offsetTopPx: 0 });
    expect(computeDetailViewportMetrics({ layoutHeight: 844, visualHeight: 520, offsetTop: 64, scale: 1 })).toEqual({ active: true, keyboardOpen: true, heightPx: 520, offsetTopPx: 64 });
    expect(computeDetailViewportMetrics({ layoutHeight: 844, visualHeight: 520, offsetTop: 324, scale: 1 })).toEqual({ active: true, keyboardOpen: true, heightPx: 520, offsetTopPx: 324 });
    expect(computeDetailViewportMetrics({ layoutHeight: 844, visualHeight: 520, offsetTop: 500, scale: 1 })).toEqual({ active: true, keyboardOpen: true, heightPx: 520, offsetTopPx: 324 });
    expect(computeDetailViewportMetrics({ layoutHeight: 844, visualHeight: 810, offsetTop: 12, scale: 1 })).toEqual({ active: true, keyboardOpen: false, heightPx: 810, offsetTopPx: 12 });
  });
  it("stands down when pinch-zoom scale exceeds 1.01 or inputs are non-positive", () => {
    expect(computeDetailViewportMetrics({ layoutHeight: 844, visualHeight: 422, offsetTop: 80, scale: 2 })).toEqual({ active: false, keyboardOpen: false, heightPx: null, offsetTopPx: 0 });
    expect(computeDetailViewportMetrics({ layoutHeight: 0, visualHeight: 520, offsetTop: 0, scale: 1 })).toEqual({ active: false, keyboardOpen: false, heightPx: null, offsetTopPx: 0 });
  });
});

describe("bindDetailVisualViewport & pinch-zoom guard", () => {
  it("follows keyboard open, full-bottom offsetTop shift, and keyboard close while resetting minHeight and scrollY", () => {
    const vv = createMockVisualViewport(844, 0), win = createMockWindow({ innerHeight: 844, scrollY: 120, visualViewport: vv });
    const shell = document.createElement("div");
    const detach = bindDetailVisualViewport(shell, win);
    expect([win.scrollY, shell.style.minHeight, shell.style.height, shell.classList.contains(KEYBOARD_OPEN_CLASS)]).toEqual([0, "", "", false]);
    vv.height = 520; vv.offsetTop = 324; vv.hub.emit("resize"); vv.hub.emit("scroll");
    expect([shell.style.minHeight, shell.style.height, shell.style.maxHeight, shell.style.position, shell.style.top, shell.classList.contains(KEYBOARD_OPEN_CLASS)])
      .toEqual(["0", "520px", "520px", "relative", "324px", true]);
    win.scrollY = 95; vv.height = 844; vv.offsetTop = 0; vv.hub.emit("resize");
    expect([win.scrollY, shell.style.minHeight, shell.style.height, shell.style.maxHeight, shell.style.position, shell.style.top, shell.classList.contains(KEYBOARD_OPEN_CLASS)])
      .toEqual([0, "", "", "", "", "", false]);
    detach();
    expect([vv.hub.totalListeners(), win.hub.totalListeners(), win.pendingFrameCount()]).toEqual([0, 0, 0]);
  });

  it("clears inline styles without calling scrollTo(0, 0) during pinch-zoom resize or scroll", () => {
    const vv = createMockVisualViewport(520, 0, 1), win = createMockWindow({ innerHeight: 844, visualViewport: vv });
    const shell = document.createElement("div");
    const detach = bindDetailVisualViewport(shell, win);
    expect([shell.style.height, shell.classList.contains(KEYBOARD_OPEN_CLASS), isPinchZoomed(win)]).toEqual(["520px", true, false]);
    win.scrollCalls.length = 0; vv.scale = 1.5; vv.height = 422; vv.offsetTop = 80; win.scrollX = 35; win.scrollY = 140;
    expect(isPinchZoomed(win)).toBe(true);
    vv.hub.emit("resize"); vv.hub.emit("scroll"); win.hub.emit("scroll");
    expect([win.scrollCalls.length, win.scrollX, win.scrollY, shell.style.minHeight, shell.style.height, shell.classList.contains(KEYBOARD_OPEN_CLASS)])
      .toEqual([0, 35, 140, "", "", false]);
    vv.scale = 1; vv.height = 844; vv.offsetTop = 0; vv.hub.emit("resize");
    expect([win.scrollCalls, win.scrollX, win.scrollY]).toEqual([[[0, 0]], 0, 0]);
    detach();
  });
});

describe("syncDetailShellViewport fallback & computed minHeight override", () => {
  it("degrades safely when visualViewport is unavailable and avoids scroll re-entrancy loops", () => {
    const win = createMockWindow({ innerHeight: 844, scrollY: 75, visualViewport: null, emitScrollOnScrollTo: true });
    const shell = document.createElement("div");
    shell.style.minHeight = "0"; shell.style.height = "500px"; shell.classList.add(KEYBOARD_OPEN_CLASS);
    const state = syncDetailShellViewport(shell, win);
    expect([state.active, win.scrollY, shell.style.minHeight, shell.style.height, shell.classList.contains(KEYBOARD_OPEN_CLASS)]).toEqual([false, 0, "", "", false]);
    const detach = bindDetailVisualViewport(shell, win);
    win.scrollY = 40; win.hub.emit("scroll"); expect(win.scrollY).toBe(0);
    detach(); expect(win.hub.totalListeners()).toBe(0);
    shell.style.minHeight = "0"; shell.style.height = "480px"; clearDetailShellViewportStyle(shell);
    expect([shell.style.minHeight, shell.style.height]).toEqual(["", ""]);
  });

  it("overrides stylesheet .board-shell min-height during keyboard shrink and restores on close", () => {
    const styleEl = document.createElement("style"); styleEl.textContent = ".board-shell { min-height: 100dvh; }";
    const shell = document.createElement("div"); shell.className = "board-shell";
    document.head.appendChild(styleEl); document.body.appendChild(shell);
    const vv = createMockVisualViewport(520, 0), win = createMockWindow({ innerHeight: 844, visualViewport: vv });
    try {
      syncDetailShellViewport(shell, win);
      expect(["0", "0px"]).toContain(window.getComputedStyle(shell).minHeight);
      expect(window.getComputedStyle(shell).height).toBe("520px");
      vv.height = 844; syncDetailShellViewport(shell, win);
      expect([shell.style.minHeight, window.getComputedStyle(shell).minHeight]).toEqual(["", "100dvh"]);
    } finally { shell.remove(); styleEl.remove(); }
  });
});

describe("natural shell height stability without oscillation", () => {
  it("keeps 520px lock across repeated syncs/mutations/rAF when innerHeight===clientHeight===vv.height=520 < 844, and unlocks on close or rotation", async () => {
    const origClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, "clientHeight");
    let naturalHeight = 844, docClientHeight = 520;
    const shell = document.createElement("div"); shell.className = "board-shell board-shell--detail-open"; document.body.appendChild(shell);
    const readBox = (): number => { const p = Number.parseFloat(shell.style.height); return Number.isFinite(p) && p > 0 ? p : naturalHeight; };
    Object.defineProperty(shell, "offsetHeight", { configurable: true, get: readBox });
    Object.defineProperty(shell, "clientHeight", { configurable: true, get: readBox });
    Object.defineProperty(shell, "getBoundingClientRect", {
      configurable: true, value: () => ({ x: 0, y: 0, top: 0, left: 0, width: 390, height: readBox(), right: 390, bottom: readBox(), toJSON: () => ({}) }),
    });
    // 同类名、没有行内高度的元素跟真外壳吃同一套高度规则
    const unstyledHeight = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(function (this: HTMLElement) { return this.classList.contains("board-shell--detail-open") ? naturalHeight : 0; });
    Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, get: () => docClientHeight });
    const vv = createMockVisualViewport(520, 0), win = createMockWindow({ innerHeight: 520, innerWidth: 390, visualViewport: vv });
    const detach = bindDetailVisualViewport(shell, win);
    try {
      const snap = (): string => `${shell.style.height}:${String(shell.classList.contains(KEYBOARD_OPEN_CLASS))}`;
      const history = [snap()];
      syncDetailShellViewport(shell, win); history.push(snap());
      vv.hub.emit("resize"); history.push(snap());
      win.flushNextFrame(); history.push(snap());
      win.flushNextFrame(); history.push(snap());
      const node = document.createElement("span"); shell.appendChild(node); await Promise.resolve(); history.push(snap());
      node.remove(); await Promise.resolve(); history.push(snap());
      win.hub.emit("resize"); history.push(snap());
      expect(history).toEqual(Array.from({ length: 8 }, () => "520px:true"));
      vv.height = 844; vv.hub.emit("resize"); win.flushAllFrames(); expect(snap()).toBe(":false");
      vv.height = 520; vv.hub.emit("resize"); win.flushAllFrames(); expect(snap()).toBe("520px:true");
      naturalHeight = 390; docClientHeight = 390; win.innerHeight = 390; win.innerWidth = 844; vv.height = 390;
      win.hub.emit("orientationchange"); expect(snap()).toBe(":false");
    } finally {
      detach(); shell.remove(); unstyledHeight.mockRestore();
      if (origClientHeight !== undefined) Object.defineProperty(document.documentElement, "clientHeight", origClientHeight);
      else Reflect.deleteProperty(document.documentElement, "clientHeight");
    }
  });
});

describe("settle rAF frames & scoped MutationObserver", () => {
  it("runs 2 settle frames on focusin/visualViewport, stops scheduling when detached mid-frame, and cancels frames on pinch-zoom", () => {
    const vv = createMockVisualViewport(844, 0), win = createMockWindow({ innerHeight: 844, visualViewport: vv });
    const shell = document.createElement("div"), input = document.createElement("textarea");
    shell.appendChild(input);
    const detach = bindDetailVisualViewport(shell, win);
    input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(win.pendingFrameCount()).toBe(1);
    vv.height = 560; win.flushNextFrame(); expect([shell.style.height, win.pendingFrameCount()]).toEqual(["560px", 1]);
    vv.height = 520; vv.offsetTop = 48; win.flushNextFrame(); expect([shell.style.height, shell.style.top, win.pendingFrameCount()]).toEqual(["520px", "48px", 0]);
    vv.hub.emit("resize"); expect([win.flushAllFrames(), win.pendingFrameCount()]).toEqual([2, 0]);
    input.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); expect(win.pendingFrameCount()).toBe(1);
    vv.scale = 1.5; vv.height = 422; vv.hub.emit("resize");
    expect([win.pendingFrameCount(), shell.style.height, win.flushNextFrame()]).toEqual([0, "", false]);
    detach();

    const vv2 = createMockVisualViewport(520, 0), win2 = createMockWindow({ innerHeight: 844, visualViewport: vv2 });
    const shell2 = document.createElement("div");
    let detachOnFrame = false, detach2: () => void = () => undefined;
    detach2 = bindDetailVisualViewport(shell2, win2, { onStateChange: () => { if (detachOnFrame) detach2(); } });
    vv2.hub.emit("resize"); expect(win2.pendingFrameCount()).toBe(1);
    detachOnFrame = true; win2.flushNextFrame();
    expect([win2.pendingFrameCount(), shell2.style.height]).toEqual([0, ""]);
  });

  it("ignores descendant class mutations while still syncing on subtree childList and shellEl class mutations", async () => {
    const vv = createMockVisualViewport(844, 0), win = createMockWindow({ innerHeight: 844, visualViewport: vv });
    const shell = document.createElement("div"), dot = document.createElement("span"), hint = document.createElement("p");
    shell.className = "board-shell board-shell--detail-open"; dot.className = "status-dot";
    shell.append(dot, hint); document.body.appendChild(shell);
    let syncCount = 0, layoutReads = 0;
    Object.defineProperty(shell, "getBoundingClientRect", {
      configurable: true, value: () => { layoutReads += 1; return { x: 0, y: 0, top: 0, left: 0, width: 390, height: 844, right: 390, bottom: 844, toJSON: () => ({}) }; },
    });
    const detach = bindDetailVisualViewport(shell, win, { onStateChange: () => { syncCount += 1; } });
    try {
      syncCount = 0; layoutReads = 0; vv.height = 520; vv.offsetTop = 100;
      dot.className = "status-dot status-dot--working"; hint.classList.add("pulse");
      await Promise.resolve(); await Promise.resolve();
      expect([syncCount, layoutReads, shell.style.height]).toEqual([0, 0, ""]);
      hint.remove(); await Promise.resolve();
      expect([syncCount, shell.style.height, shell.style.top, shell.classList.contains(KEYBOARD_OPEN_CLASS)]).toEqual([1, "520px", "100px", true]);
      vv.offsetTop = 0; shell.className = "board-shell board-shell--detail-open board-shell--offline"; await Promise.resolve();
      expect([syncCount, shell.style.top, shell.classList.contains(KEYBOARD_OPEN_CLASS), shell.classList.contains("board-shell--offline")]).toEqual([2, "", true, true]);
    } finally { detach(); shell.remove(); }
  });
});

describe("useDetailVisualViewport & useDetailShellViewport", () => {
  it("syncs with window.visualViewport while active and cleans up styles and listeners on deactivation or unmount", async () => {
    await withPatchedGlobalVisualViewport(844, (vv) => {
      const view = render(<ShellProbe active />);
      const probe = screen.getByTestId("shell-probe");
      act(() => { vv.height = 520; vv.offsetTop = 20; vv.hub.emit("resize"); });
      expect([probe.style.minHeight, probe.style.height, probe.style.top, probe.classList.contains(KEYBOARD_OPEN_CLASS)]).toEqual(["0", "520px", "20px", true]);
      view.rerender(<ShellProbe active={false} />);
      expect([probe.style.minHeight, probe.style.height, probe.style.top, probe.classList.contains(KEYBOARD_OPEN_CLASS), vv.hub.totalListeners()]).toEqual(["", "", "", false, 0]);
      view.rerender(<ShellProbe active />);
      expect([probe.style.minHeight, probe.style.height, vv.hub.totalListeners()]).toEqual(["0", "520px", 2]);
      view.unmount(); expect(vv.hub.totalListeners()).toBe(0);
    });
  });

  it("keeps isKeyboardOpen and DOM board-shell--keyboard-open aligned across silent changes, reverse events, offline toggles, and child mutations", async () => {
    await withPatchedGlobalVisualViewport(844, async (vv) => {
      const view = render(<ShellOfflineProbe active offline={false} />);
      const probe = screen.getByTestId("shell-offline-probe"), input = screen.getByTestId("shell-offline-input");
      const hint = document.createElement("p"); probe.appendChild(hint);
      const readState = (): [string | null, boolean] => [probe.getAttribute("data-keyboard-open"), probe.classList.contains(KEYBOARD_OPEN_CLASS)];
      expect(readState()).toEqual(["false", false]);
      act(() => { vv.height = 520; vv.offsetTop = 324; vv.hub.emit("resize"); });
      expect([readState(), probe.style.top]).toEqual([["true", true], "324px"]);
      view.rerender(<ShellOfflineProbe active offline />);
      expect([readState(), probe.classList.contains("board-shell--offline")]).toEqual([["true", true], true]);
      view.rerender(<ShellOfflineProbe active offline={false} />);
      expect([readState(), probe.classList.contains("board-shell--offline")]).toEqual([["true", true], false]);
      vv.offsetTop = 0; await act(async () => { hint.remove(); await Promise.resolve(); });
      expect([readState(), probe.style.height]).toEqual([["true", true], "520px"]);
      expect(["", "0px"]).toContain(probe.style.top);
      act(() => { vv.height = 844; vv.hub.emit("resize"); });
      expect(readState()).toEqual(["false", false]);
      vv.height = 520; await act(async () => { view.rerender(<ShellOfflineProbe active offline />); await Promise.resolve(); });
      expect(readState()).toEqual(["true", true]);
      act(() => { vv.height = 844; vv.hub.emit("resize"); });
      expect(readState()).toEqual(["false", false]);
      vv.height = 520; act(() => { input.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); });
      expect(readState()).toEqual(["true", true]);
      vv.height = 844; act(() => { window.dispatchEvent(new Event("scroll")); });
      expect(readState()).toEqual(["false", false]);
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
