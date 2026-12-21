// @vitest-environment happy-dom
import {
  TerminalIdSchema,
  type TerminalScreenStreamEvent,
  type WatchTerminalScreenInput,
} from "@orca-board/contract";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useRef, type ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { TerminalScreenStreamAdapter } from "./terminal-screen-stream.ts";
import { useLiveTerminalStream } from "./use-live-terminal-stream.ts";

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(document, "visibilityState");
  vi.restoreAllMocks();
});

function setVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  document.dispatchEvent(new Event("visibilitychange"));
}

function makeIdleIterable(signal: AbortSignal): AsyncIterable<TerminalScreenStreamEvent> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () =>
        signal.aborted
          ? Promise.resolve({ done: true, value: undefined })
          : new Promise((resolve) => {
              signal.addEventListener("abort", () => { resolve({ done: true, value: undefined }); }, { once: true });
            }),
    }),
  };
}

function StreamHarness(props: { readonly adapter: TerminalScreenStreamAdapter }): ReactElement {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  useLiveTerminalStream({
    bodyRef,
    containerRef,
    terminalId: TerminalIdSchema.parse("m1:t1"),
    adapter: props.adapter,
    onUnauthorized: vi.fn(),
    onVersionMismatch: vi.fn(),
  });
  return (
    <div ref={bodyRef}>
      <div ref={containerRef} />
    </div>
  );
}

it("#1024: does not reopen stream on visibilitychange after pagehide until pageshow", async () => {
  const calls: { readonly input: WatchTerminalScreenInput; readonly signal: AbortSignal }[] = [];
  const adapter: TerminalScreenStreamAdapter = {
    watchScreen: (input, options) => {
      calls.push({ input, signal: options.signal });
      return Promise.resolve(makeIdleIterable(options.signal));
    },
  };

  render(<StreamHarness adapter={adapter} />);
  await waitFor(() => { expect(calls).toHaveLength(1); });
  expect(calls[0]?.signal.aborted).toBe(false);

  // Page unload / bfcache entry fires pagehide before visibilitychange.
  // Even if visibilityState still reads "visible" during teardown, the stream must stay closed.
  act(() => {
    window.dispatchEvent(new Event("pagehide"));
    setVisibility("visible");
  });
  expect(calls[0]?.signal.aborted).toBe(true);
  expect(calls).toHaveLength(1);

  // Restoring via pageshow while still hidden waits for visibilitychange=visible.
  act(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    window.dispatchEvent(new Event("pageshow"));
  });
  expect(calls).toHaveLength(1);

  act(() => { setVisibility("visible"); });
  await waitFor(() => { expect(calls).toHaveLength(2); });
  expect(calls[1]?.signal.aborted).toBe(false);

  // Regular pagehide -> pageshow while visible reopens immediately.
  act(() => { window.dispatchEvent(new Event("pagehide")); });
  expect(calls[1]?.signal.aborted).toBe(true);
  act(() => { window.dispatchEvent(new Event("pageshow")); });
  await waitFor(() => { expect(calls).toHaveLength(3); });
  expect(calls[2]?.signal.aborted).toBe(false);
});
