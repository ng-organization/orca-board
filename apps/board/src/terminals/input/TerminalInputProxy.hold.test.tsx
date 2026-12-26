// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TerminalInputProxy } from "./TerminalInputProxy.tsx";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
});

function renderProxy() {
  const sent: string[] = [];
  const view = render(
    <TerminalInputProxy
      locale="zh-CN"
      disabled={false}
      ctrlActive={false}
      onConsumeCtrl={vi.fn()}
      onSendInput={(data) => {
        sent.push(data);
      }}
    />,
  );
  const proxy = screen.getByTestId("terminal-input-proxy");
  if (!(proxy instanceof HTMLTextAreaElement)) throw new Error("expected textarea proxy");
  proxy.focus();
  return { ...view, proxy, sent };
}

it("holds committed text while pointer stays down past the delay, sends when staying after pointerup, and discards when leaving after pointerup", () => {
  vi.useFakeTimers();

  const staying = renderProxy();
  fireEvent.pointerDown(document);
  fireEvent.compositionStart(staying.proxy);
  staying.proxy.value = "stay";
  fireEvent.compositionEnd(staying.proxy, { data: "stay" });
  act(() => {
    staying.proxy.blur();
  });
  act(() => {
    vi.advanceTimersByTime(1_000);
  });
  expect(staying.sent).toEqual([]);

  fireEvent.pointerUp(document);
  act(() => {
    vi.advanceTimersByTime(400);
  });
  expect(staying.sent).toEqual(["stay"]);
  staying.unmount();

  const leaving = renderProxy();
  fireEvent.pointerDown(document);
  fireEvent.compositionStart(leaving.proxy);
  leaving.proxy.value = "leave";
  fireEvent.compositionEnd(leaving.proxy, { data: "leave" });
  act(() => {
    leaving.proxy.blur();
  });
  act(() => {
    vi.advanceTimersByTime(1_000);
  });
  expect(leaving.sent).toEqual([]);

  fireEvent.pointerUp(document);
  act(() => {
    vi.advanceTimersByTime(100);
  });
  leaving.unmount();
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(leaving.sent).toEqual([]);
});
