// @vitest-environment happy-dom
import {
  TerminalIdSchema,
  type ResizeTerminalScreenInput,
  type TerminalScreenStreamEvent,
  type WatchTerminalScreenInput,
} from "@orca-board/contract";
import { t } from "@orca-board/i18n";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import type { TerminalScreenStreamAdapter } from "./terminal-screen-stream.ts";
import { TerminalScreenView } from "./TerminalScreenView.tsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  vi.restoreAllMocks();
});

function createPendingStream(signal: AbortSignal) {
  const queue: TerminalScreenStreamEvent[] = [];
  const waiters: Array<(item: IteratorResult<TerminalScreenStreamEvent>) => void> = [];
  signal.addEventListener("abort", () => {
    while (waiters.length > 0) {
      waiters.shift()?.({ done: true, value: undefined });
    }
  });
  return {
    push(ev: TerminalScreenStreamEvent): void {
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter({ done: false, value: ev });
      else queue.push(ev);
    },
    iterable: {
      [Symbol.asyncIterator](): AsyncIterator<TerminalScreenStreamEvent> {
        return {
          next(): Promise<IteratorResult<TerminalScreenStreamEvent>> {
            if (signal.aborted) return Promise.resolve({ done: true, value: undefined });
            const head = queue.shift();
            if (head !== undefined) return Promise.resolve({ done: false, value: head });
            return new Promise((resolve) => { waiters.push(resolve); });
          },
        };
      },
    } satisfies AsyncIterable<TerminalScreenStreamEvent>,
  };
}

function makeUnusedApiBundle() {
  return createBoardApiClient({
    baseUrl: window.location.origin,
    getToken: () => "tok-owner",
    fetch: () => Promise.reject(new Error("unexpected network fetch")),
  });
}

function renderShellScreenView(adapter: TerminalScreenStreamAdapter) {
  return render(
    <TerminalScreenView
      locale="en"
      apiBundle={makeUnusedApiBundle()}
      terminalScreenStreamAdapter={adapter}
      terminalId={TerminalIdSchema.parse("m1:t1")}
      titleText={t("en", "board.plain_terminal_name", { name: "shell" })}
      onUnauthorized={vi.fn()}
      onVersionMismatch={vi.fn()}
    />,
  );
}

function installFakeResizeObserver(): {
  readonly fire: () => void;
  readonly restore: () => void;
} {
  const listeners: Array<() => void> = [];
  const OriginalResizeObserver = globalThis.ResizeObserver;
  class FakeResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      listeners.push(() => { cb([], this); });
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  globalThis.ResizeObserver = FakeResizeObserver;
  return {
    fire(): void {
      for (const fn of listeners) fn();
    },
    restore(): void {
      globalThis.ResizeObserver = OriginalResizeObserver;
    },
  };
}

interface MockBodyBox {
  offsetWidth: number;
  offsetHeight: number;
  clientWidth: number;
  clientHeight: number;
}

function installPrototypeTerminalLayout(box: MockBodyBox): () => void {
  const descriptors = {
    offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
    offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
    clientWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth"),
    clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
    getBoundingClientRect: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "getBoundingClientRect"),
  };
  const defineBodyGetter = (
    prop: keyof MockBodyBox,
    orig: PropertyDescriptor | undefined,
  ): void => {
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get(this: HTMLElement): number {
        if (this.classList.contains("terminal-screen-body")) return box[prop];
        return typeof orig?.get === "function" ? Number(orig.get.call(this)) : 0;
      },
    });
  };
  defineBodyGetter("offsetWidth", descriptors.offsetWidth);
  defineBodyGetter("offsetHeight", descriptors.offsetHeight);
  defineBodyGetter("clientWidth", descriptors.clientWidth);
  defineBodyGetter("clientHeight", descriptors.clientHeight);
  Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
    configurable: true,
    value: function mockRect(this: HTMLElement): DOMRect {
      if (this.getAttribute("data-terminal-measure-probe") === "true") return new DOMRect(0, 0, 720, 16.8);
      return new DOMRect(0, 0, 0, 0);
    },
  });
  return (): void => {
    for (const [key, desc] of Object.entries(descriptors)) {
      if (desc !== undefined) Object.defineProperty(HTMLElement.prototype, key, desc);
      else Reflect.deleteProperty(HTMLElement.prototype, key);
    }
  };
}

function createTrackingAdapter() {
  const watchInputs: WatchTerminalScreenInput[] = [];
  const resizeCalls: ResizeTerminalScreenInput[] = [];
  const activeStreams: Array<ReturnType<typeof createPendingStream>> = [];
  const adapter: TerminalScreenStreamAdapter = {
    watchScreen: (input, options) => {
      watchInputs.push(input);
      const created = createPendingStream(options.signal);
      activeStreams.push(created);
      return Promise.resolve(created.iterable);
    },
    resizeScreen: (input) => {
      resizeCalls.push(input);
      return Promise.resolve({ cols: input.cols, rows: input.rows });
    },
  };
  return { adapter, watchInputs, resizeCalls, activeStreams };
}

it("aborts watchScreen on visibilitychange=hidden and re-attaches when visible again", async () => {
  const watchSignals: AbortSignal[] = [];
  const watchInputs: WatchTerminalScreenInput[] = [];
  const adapter: TerminalScreenStreamAdapter = {
    watchScreen: (input, options) => {
      watchInputs.push(input);
      watchSignals.push(options.signal);
      return Promise.resolve(createPendingStream(options.signal).iterable);
    },
  };

  renderShellScreenView(adapter);

  await waitFor(() => { expect(watchInputs).toHaveLength(1); });
  expect(watchSignals[0]?.aborted).toBe(false);

  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
  expect(watchSignals[0]?.aborted).toBe(true);

  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => { expect(watchInputs).toHaveLength(2); });
  expect(watchSignals[1]?.aborted).toBe(false);
});

it("debounces ResizeObserver notifications into resizeScreen without reconnecting SSE", async () => {
  const ro = installFakeResizeObserver();
  const box: MockBodyBox = { offsetWidth: 0, offsetHeight: 0, clientWidth: 374, clientHeight: 600 };
  const restoreLayout = installPrototypeTerminalLayout(box);
  const { adapter, watchInputs, resizeCalls, activeStreams } = createTrackingAdapter();

  try {
    renderShellScreenView(adapter);
    await waitFor(() => { expect(activeStreams).toHaveLength(1); });
    activeStreams[0]?.push({ kind: "init", cols: 51, rows: 35, streamId: "s-live" });

    box.clientWidth = 820;
    ro.fire();
    await waitFor(() => { expect(resizeCalls).toHaveLength(1); });
    expect(resizeCalls[0]?.cols).toBeGreaterThan(51);
    expect(watchInputs).toHaveLength(1);
  } finally {
    restoreLayout();
    ro.restore();
  }
});

it("ignores ResizeObserver callbacks with unchanged outer box so remote resizes stay intact, then resizes when outer box changes", async () => {
  vi.useFakeTimers();
  const ro = installFakeResizeObserver();
  const box: MockBodyBox = { offsetWidth: 1008, offsetHeight: 600, clientWidth: 1008, clientHeight: 600 };
  const restoreLayout = installPrototypeTerminalLayout(box);
  const { adapter, watchInputs, resizeCalls, activeStreams } = createTrackingAdapter();

  try {
    const view = renderShellScreenView(adapter);
    await act(async () => { await Promise.resolve(); });
    expect(watchInputs).toEqual([{ terminalId: "m1:t1", cols: 139, rows: 35 }]);

    await act(async () => {
      activeStreams[0]?.push({ kind: "init", cols: 139, rows: 35, streamId: "s-live" });
      await Promise.resolve();
    });

    await act(async () => {
      activeStreams[0]?.push({ kind: "resize", cols: 140, rows: 45 });
      box.clientWidth = 993;
      ro.fire();
      await vi.advanceTimersByTimeAsync(200);
    });

    expect(resizeCalls).toHaveLength(0);
    expect(view.container.querySelector(".terminal-dimensions")).toBeNull();
    const liveScreenEl = view.getByTestId("terminal-live-screen");
    expect(liveScreenEl.style.width).toBe("140ch");
    expect(liveScreenEl.querySelectorAll(".terminal-live-row")).toHaveLength(45);

    await act(async () => {
      box.offsetWidth = 1224;
      box.clientWidth = 1224;
      box.offsetHeight = 760;
      box.clientHeight = 760;
      ro.fire();
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(resizeCalls).toEqual([{ terminalId: "m1:t1", streamId: "s-live", cols: 169, rows: 45 }]);
  } finally {
    restoreLayout();
    ro.restore();
    vi.useRealTimers();
  }
});

it("refreshes outer box and grid baseline when reopening from visibilitychange=hidden to visible", async () => {
  vi.useFakeTimers();
  const ro = installFakeResizeObserver();
  const box: MockBodyBox = { offsetWidth: 1008, offsetHeight: 600, clientWidth: 1008, clientHeight: 600 };
  const restoreLayout = installPrototypeTerminalLayout(box);
  const { adapter, watchInputs, resizeCalls, activeStreams } = createTrackingAdapter();

  try {
    renderShellScreenView(adapter);
    await act(async () => { await Promise.resolve(); });
    expect(watchInputs[0]).toEqual({ terminalId: "m1:t1", cols: 139, rows: 35 });

    await act(async () => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
      box.offsetWidth = 720;
      box.clientWidth = 720;
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });

    expect(watchInputs[1]).toEqual({ terminalId: "m1:t1", cols: 99, rows: 35 });

    await act(async () => {
      activeStreams[1]?.push({ kind: "init", cols: 99, rows: 35, streamId: "s-reopened" });
      activeStreams[1]?.push({ kind: "resize", cols: 120, rows: 40 });
      ro.fire();
      await vi.advanceTimersByTimeAsync(200);
    });

    expect(resizeCalls).toHaveLength(0);
  } finally {
    restoreLayout();
    ro.restore();
    vi.useRealTimers();
  }
});

it("aborts active stream on pagehide and re-attaches with measured cols/rows on pageshow", async () => {
  const box: MockBodyBox = { offsetWidth: 1008, offsetHeight: 600, clientWidth: 1008, clientHeight: 600 };
  const restoreLayout = installPrototypeTerminalLayout(box);
  const watchSignals: AbortSignal[] = [];
  const watchInputs: WatchTerminalScreenInput[] = [];
  const adapter: TerminalScreenStreamAdapter = {
    watchScreen: (input, options) => {
      watchInputs.push(input);
      watchSignals.push(options.signal);
      return Promise.resolve(createPendingStream(options.signal).iterable);
    },
  };

  try {
    renderShellScreenView(adapter);
    await waitFor(() => { expect(watchInputs).toHaveLength(1); });
    expect(watchInputs[0]).toEqual({ terminalId: "m1:t1", cols: 139, rows: 35 });
    expect(watchSignals[0]?.aborted).toBe(false);

    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(watchSignals[0]?.aborted).toBe(true);

    box.offsetWidth = 864;
    box.clientWidth = 864;
    box.offsetHeight = 520;
    box.clientHeight = 520;
    act(() => { window.dispatchEvent(new Event("pageshow")); });

    await waitFor(() => { expect(watchInputs).toHaveLength(2); });
    expect(watchInputs[1]).toEqual({ terminalId: "m1:t1", cols: 119, rows: 30 });
    expect(watchSignals[1]?.aborted).toBe(false);
  } finally {
    restoreLayout();
  }
});
