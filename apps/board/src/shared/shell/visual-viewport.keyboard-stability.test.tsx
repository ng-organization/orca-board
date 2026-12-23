// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  KEYBOARD_OPEN_CLASS,
  bindDetailVisualViewport,
  syncDetailShellViewport,
  type VisualViewportLike,
} from "./visual-viewport.ts";

class EventHub {
  private readonly listeners = new Map<string, Set<() => void>>();

  add(type: string, fn: () => void): void {
    const bucket = this.listeners.get(type) ?? new Set<() => void>();
    this.listeners.set(type, bucket);
    bucket.add(fn);
  }

  remove(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type: string): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
}

interface MockVisualViewport extends VisualViewportLike {
  height: number;
  offsetTop: number;
  scale: number;
  readonly hub: EventHub;
}

function createMockVisualViewport(height: number, offsetTop = 0, scale = 1): MockVisualViewport {
  const hub = new EventHub();
  return {
    height,
    offsetTop,
    scale,
    hub,
    addEventListener: (type, fn) => { hub.add(type, fn); },
    removeEventListener: (type, fn) => { hub.remove(type, fn); },
  };
}

interface WindowPatch {
  readonly vv: MockVisualViewport;
  readonly scrollCalls: [number, number][];
  readonly setInnerHeight: (px: number) => void;
  readonly setScroll: (x: number, y: number) => void;
  readonly restore: () => void;
}

function patchWindowViewport(initialHeight: number): WindowPatch {
  const origInnerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
  const origVisualViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");
  const origScrollX = Object.getOwnPropertyDescriptor(window, "scrollX");
  const origScrollY = Object.getOwnPropertyDescriptor(window, "scrollY");
  const origScrollTo = Object.getOwnPropertyDescriptor(window, "scrollTo");
  const vv = createMockVisualViewport(initialHeight, 0, 1);
  const scrollCalls: [number, number][] = [];
  let innerHeight = initialHeight;
  let scrollX = 0;
  let scrollY = 0;

  Object.defineProperty(window, "innerHeight", { configurable: true, get: () => innerHeight });
  Object.defineProperty(window, "visualViewport", { configurable: true, get: () => vv });
  Object.defineProperty(window, "scrollX", { configurable: true, get: () => scrollX });
  Object.defineProperty(window, "scrollY", { configurable: true, get: () => scrollY });
  Object.defineProperty(window, "scrollTo", {
    configurable: true,
    value: (x: number, y: number): void => {
      scrollCalls.push([x, y]);
      scrollX = x;
      scrollY = y;
    },
  });

  const restoreProp = (key: string, desc: PropertyDescriptor | undefined): void => {
    if (desc !== undefined) Object.defineProperty(window, key, desc);
    else Reflect.deleteProperty(window, key);
  };
  return {
    vv,
    scrollCalls,
    setInnerHeight: (px) => { innerHeight = px; },
    setScroll: (x, y) => { scrollX = x; scrollY = y; },
    restore: () => {
      restoreProp("innerHeight", origInnerHeight);
      restoreProp("visualViewport", origVisualViewport);
      restoreProp("scrollX", origScrollX);
      restoreProp("scrollY", origScrollY);
      restoreProp("scrollTo", origScrollTo);
    },
  };
}

function mountShellWithTextarea(unstyledHeightPx: number): {
  readonly shell: HTMLDivElement;
  readonly textarea: HTMLTextAreaElement;
  readonly unmount: () => void;
} {
  const origDocClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, "clientHeight");
  const styleEl = document.createElement("style");
  styleEl.textContent = ".board-shell--detail-open { min-height: 0; height: 100vh; max-height: 100vh; }";
  document.head.appendChild(styleEl);

  const shell = document.createElement("div");
  shell.className = "board-shell board-shell--detail-open";
  const textarea = document.createElement("textarea");
  shell.appendChild(textarea);
  document.body.appendChild(shell);

  const currentHeight = (): number => {
    const parsed = Number.parseFloat(shell.style.height);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : unstyledHeightPx;
  };
  Object.defineProperty(shell, "offsetHeight", { configurable: true, get: currentHeight });
  Object.defineProperty(shell, "clientHeight", { configurable: true, get: currentHeight });
  Object.defineProperty(shell, "getBoundingClientRect", {
    configurable: true,
    value: () => {
      const h = currentHeight();
      const rawTop = Number.parseFloat(shell.style.top);
      const top = Number.isFinite(rawTop) ? rawTop : 0;
      return { x: 0, y: top, top, left: 0, width: 390, height: h, right: 390, bottom: top + h, toJSON: () => ({}) };
    },
  });
  Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, get: () => unstyledHeightPx });

  return {
    shell,
    textarea,
    unmount: () => {
      shell.remove();
      styleEl.remove();
      if (origDocClientHeight !== undefined) Object.defineProperty(document.documentElement, "clientHeight", origDocClientHeight);
      else Reflect.deleteProperty(document.documentElement, "clientHeight");
    },
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe("#672 visualViewport 键盘稳定性（无新事件重排与聚焦同步）", () => {
  it("#672 验收第 1(a) 条：键盘开着且 offsetTop 从 324 回落为 0 但不再发 visualViewport 事件时，window scroll 后外壳偏移同步归零", () => {
    const win = patchWindowViewport(844);
    const dom = mountShellWithTextarea(844);
    const detach = bindDetailVisualViewport(dom.shell, window);
    cleanups.push(detach, dom.unmount, win.restore);

    win.vv.height = 520;
    win.vv.offsetTop = 324;
    win.vv.hub.emit("resize");
    win.vv.hub.emit("scroll");
    expect(dom.shell.style.height).toBe("520px");
    expect(dom.shell.style.top).toBe("324px");
    expect(dom.shell.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(true);

    // 不再派发 visualViewport 事件，仅静默更新 offsetTop 并触发 window scroll
    win.vv.offsetTop = 0;
    win.setScroll(0, 24);
    window.dispatchEvent(new Event("scroll"));

    expect(["", "0px"]).toContain(dom.shell.style.top);
    expect(dom.shell.style.height).toBe("520px");
    expect(dom.shell.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(true);
    expect(window.scrollY).toBe(0);
  });

  it("#672 验收第 1(c) 条：聚焦输入框时若 visualViewport.height 已缩至 520 但未再收到 visualViewport 事件，外壳同步收缩到可见视口内", () => {
    const win = patchWindowViewport(844);
    const dom = mountShellWithTextarea(844);
    const detach = bindDetailVisualViewport(dom.shell, window);
    cleanups.push(detach, dom.unmount, win.restore);

    // 静默缩小 visualViewport，不派发 resize/scroll 事件
    win.vv.height = 520;
    win.vv.offsetTop = 0;

    dom.textarea.focus();
    dom.textarea.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));

    expect(dom.shell.style.height).toBe("520px");
    expect(dom.shell.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(true);
  });
});

describe("#672 visualViewport 独立窗口 100vh 与收起/双指放大退让", () => {
  it("#672 验收第 2 条：独立窗口 CSS 100vh（844px）高于 visualViewport（520px）且 innerHeight 与之相等时，不误清空行内高度回退整屏", () => {
    const win = patchWindowViewport(844);
    const dom = mountShellWithTextarea(844);
    const detach = bindDetailVisualViewport(dom.shell, window);
    cleanups.push(detach, dom.unmount, win.restore);

    // 模拟 standalone 下 innerHeight 同步缩至 520，与 visualViewport.height 相等，但 CSS 100vh 仍为 844px
    win.setInnerHeight(520);
    win.vv.height = 520;
    win.vv.offsetTop = 0;
    win.vv.hub.emit("resize");

    expect(dom.shell.style.height).toBe("520px");
    expect(dom.shell.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(true);

    // 键盘收起后回到 844px，应正常恢复并移除 keyboard-open
    win.setInnerHeight(844);
    win.vv.height = 844;
    win.vv.offsetTop = 0;
    win.vv.hub.emit("resize");

    expect(dom.shell.style.height).toBe("");
    expect(dom.shell.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(false);
  });

  it("#672 验收第 3 条：键盘收起恢复原样，双指放大（scale > 1.01）时在 scroll / focusin 期间照旧退让且不强行 scrollTo(0, 0)", () => {
    const win = patchWindowViewport(844);
    const dom = mountShellWithTextarea(844);
    const detach = bindDetailVisualViewport(dom.shell, window);
    cleanups.push(detach, dom.unmount, win.restore);

    win.vv.height = 520;
    win.vv.offsetTop = 324;
    win.vv.hub.emit("resize");
    expect(dom.shell.style.height).toBe("520px");
    expect(dom.shell.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(true);

    win.scrollCalls.length = 0;
    win.vv.scale = 1.5;
    win.vv.height = 422;
    win.vv.offsetTop = 80;
    win.setScroll(20, 110);
    win.vv.hub.emit("resize");
    window.dispatchEvent(new Event("scroll"));
    dom.textarea.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));

    expect(win.scrollCalls).toEqual([]);
    expect(window.scrollX).toBe(20);
    expect(window.scrollY).toBe(110);
    expect(dom.shell.style.height).toBe("");
    expect(dom.shell.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(false);

    win.vv.scale = 1;
    win.vv.height = 844;
    win.vv.offsetTop = 0;
    win.vv.hub.emit("resize");
    expect(window.scrollY).toBe(0);
    expect(dom.shell.style.height).toBe("");
    expect(dom.shell.classList.contains(KEYBOARD_OPEN_CLASS)).toBe(false);
  });
});

describe("#1194 重量没键盘时的高度，不碰真外壳", () => {
  function openKeyboardThenStaleInnerHeight(): { readonly shell: HTMLDivElement; readonly textarea: HTMLTextAreaElement } {
    const win = patchWindowViewport(844);
    const dom = mountShellWithTextarea(844);
    cleanups.push(bindDetailVisualViewport(dom.shell, window), dom.unmount, win.restore);
    win.setInnerHeight(520);
    win.vv.height = 520;
    win.vv.hub.emit("resize");
    expect(dom.shell.style.height).toBe("520px");
    // iOS 停稳后 innerHeight 悄悄变回原值，不发事件：下一次 input 会重量
    win.setInnerHeight(844);
    return dom;
  }

  it("打字触发重量时，真外壳的行内样式和子节点一次都没变过，量具用完就拿掉", () => {
    const { shell, textarea } = openKeyboardThenStaleInnerHeight();
    const observer = new MutationObserver(() => undefined);
    observer.observe(shell, { attributes: true, childList: true, subtree: true });
    cleanups.push(() => { observer.disconnect(); });
    const append = vi.spyOn(document.body, "append");
    cleanups.push(() => { append.mockRestore(); });

    textarea.dispatchEvent(new Event("input", { bubbles: true }));

    const probe = append.mock.calls[0]?.[0];
    if (!(probe instanceof HTMLElement)) throw new Error("前提：这次 input 真的重量了一次");
    expect(probe.classList.contains("board-shell--detail-open")).toBe(true);
    expect([probe.style.height, probe.style.minHeight, probe.style.maxHeight]).toEqual(["", "", ""]);
    expect([probe.getAttribute("aria-hidden"), probe.style.position, probe.style.visibility]).toEqual(["true", "fixed", "hidden"]);
    expect(observer.takeRecords()).toEqual([]);
    expect([...document.querySelectorAll(".board-shell")]).toEqual([shell]);
    expect(shell.style.height).toBe("520px");
  });

  it("量的时候出错，量具也要拿掉", () => {
    const { shell } = openKeyboardThenStaleInnerHeight();
    const offsetHeight = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => { throw new Error("measure failed"); });
    cleanups.push(() => { offsetHeight.mockRestore(); });
    expect(() => syncDetailShellViewport(shell, window)).toThrow("measure failed");
    expect([...document.querySelectorAll(".board-shell")]).toEqual([shell]);
  });
});
