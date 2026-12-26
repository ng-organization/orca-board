// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { TerminalInputProxy } from "./TerminalInputProxy.tsx";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
});

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function renderProxy(options?: { readonly disabled?: boolean; readonly terminalKey?: string }) {
  const sent: string[] = [];
  const onConsumeCtrl = vi.fn();
  const flushHeldRef = createRef<(() => void) | null>();
  const key = options?.terminalKey ?? "t1";
  const view = render(
    <TerminalInputProxy
      key={key}
      flushHeldRef={flushHeldRef}
      locale="zh-CN"
      disabled={options?.disabled ?? false}
      ctrlActive={false}
      onConsumeCtrl={onConsumeCtrl}
      onSendInput={(data) => {
        sent.push(data);
      }}
    />,
  );
  const proxy = screen.getByTestId("terminal-input-proxy");
  if (!(proxy instanceof HTMLTextAreaElement)) throw new Error("expected textarea proxy");
  proxy.focus();
  return { ...view, proxy, sent, flushHeldRef, onConsumeCtrl };
}

it("discards held composition when unmounted shortly after compositionend and blur", async () => {
  vi.useFakeTimers();
  const h = renderProxy();
  fireEvent.compositionStart(h.proxy);
  h.proxy.value = "nihao";
  fireEvent.input(h.proxy);
  fireEvent.compositionEnd(h.proxy, { data: "nihao" });
  fireEvent.blur(h.proxy);
  await flushMicrotasks();
  expect(h.sent).toEqual([]);
  expect(h.proxy.value).toBe("");

  vi.advanceTimersByTime(100);
  h.unmount();
  vi.advanceTimersByTime(500);
  await flushMicrotasks();
  expect(h.sent).toEqual([]);
});

it("discards held composition when terminalId key changes", async () => {
  vi.useFakeTimers();
  const sentT1: string[] = [];
  const sentT2: string[] = [];
  const onConsumeCtrl = vi.fn();

  const view = render(
    <TerminalInputProxy
      key="t1"
      locale="zh-CN"
      disabled={false}
      ctrlActive={false}
      onConsumeCtrl={onConsumeCtrl}
      onSendInput={(data) => { sentT1.push(data); }}
    />,
  );
  const proxy1 = screen.getByTestId("terminal-input-proxy");
  if (!(proxy1 instanceof HTMLTextAreaElement)) throw new Error("expected textarea proxy");
  proxy1.focus();

  fireEvent.compositionStart(proxy1);
  proxy1.value = "draft";
  fireEvent.input(proxy1);
  fireEvent.compositionEnd(proxy1, { data: "draft" });
  fireEvent.blur(proxy1);
  await flushMicrotasks();
  vi.advanceTimersByTime(100);

  view.rerender(
    <TerminalInputProxy
      key="t2"
      locale="zh-CN"
      disabled={false}
      ctrlActive={false}
      onConsumeCtrl={onConsumeCtrl}
      onSendInput={(data) => { sentT2.push(data); }}
    />,
  );
  vi.advanceTimersByTime(500);
  await flushMicrotasks();

  expect(sentT1).toEqual([]);
  expect(sentT2).toEqual([]);
});

it("discards held composition when blur precedes compositionend and component unmounts", async () => {
  vi.useFakeTimers();
  const h = renderProxy();
  fireEvent.compositionStart(h.proxy);
  h.proxy.value = "nihao";
  fireEvent.input(h.proxy);
  fireEvent.blur(h.proxy);
  fireEvent.compositionEnd(h.proxy, { data: "nihao" });
  await flushMicrotasks();
  expect(h.sent).toEqual([]);

  vi.advanceTimersByTime(100);
  h.unmount();
  vi.advanceTimersByTime(500);
  await flushMicrotasks();
  expect(h.sent).toEqual([]);
});

it("sends held composition once after delay when staying after compositionend and blur", async () => {
  vi.useFakeTimers();
  const h = renderProxy();
  fireEvent.compositionStart(h.proxy);
  h.proxy.value = "hello";
  fireEvent.input(h.proxy);
  fireEvent.compositionEnd(h.proxy, { data: "hello" });
  fireEvent.blur(h.proxy);
  await flushMicrotasks();
  expect(h.sent).toEqual([]);

  act(() => {
    vi.advanceTimersByTime(400);
  });
  await flushMicrotasks();
  expect(h.sent).toEqual(["hello"]);

  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(h.sent).toEqual(["hello"]);
});

it("sends held composition once after delay when blur precedes compositionend and user stays", async () => {
  vi.useFakeTimers();
  const h = renderProxy();
  fireEvent.compositionStart(h.proxy);
  h.proxy.value = "hello";
  fireEvent.input(h.proxy);
  fireEvent.blur(h.proxy);
  fireEvent.compositionEnd(h.proxy, { data: "hello" });
  await flushMicrotasks();
  expect(h.sent).toEqual([]);

  act(() => {
    vi.advanceTimersByTime(400);
  });
  await flushMicrotasks();
  expect(h.sent).toEqual(["hello"]);
});

it("flushes held composition before key-bar input and never sends it twice", async () => {
  vi.useFakeTimers();
  const h = renderProxy();
  fireEvent.compositionStart(h.proxy);
  h.proxy.value = "hello";
  fireEvent.input(h.proxy);
  fireEvent.compositionEnd(h.proxy, { data: "hello" });
  fireEvent.blur(h.proxy);
  await flushMicrotasks();
  expect(h.sent).toEqual([]);

  h.flushHeldRef.current?.();
  h.sent.push("\r");
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(h.sent).toEqual(["hello", "\r"]);
});

it("flushes held composition before refocus, paste, or next typed input", async () => {
  vi.useFakeTimers();
  const h = renderProxy();
  fireEvent.compositionStart(h.proxy);
  h.proxy.value = "one";
  fireEvent.compositionEnd(h.proxy, { data: "one" });
  act(() => {
    h.proxy.blur();
  });
  await flushMicrotasks();
  act(() => {
    h.proxy.focus();
  });
  expect(h.sent).toEqual(["one"]);

  fireEvent.compositionStart(h.proxy);
  h.proxy.value = "two";
  fireEvent.compositionEnd(h.proxy, { data: "two" });
  fireEvent.blur(h.proxy);
  await flushMicrotasks();
  fireEvent.paste(h.proxy, {
    clipboardData: { getData: (mime: string) => (mime === "text/plain" ? "!" : "") },
  });
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(h.sent).toEqual(["one", "two", "!"]);
});

it("waits until pointerup before starting hold timer", async () => {
  vi.useFakeTimers();
  const h = renderProxy();
  fireEvent.pointerDown(document);
  fireEvent.compositionStart(h.proxy);
  h.proxy.value = "hold";
  fireEvent.compositionEnd(h.proxy, { data: "hold" });
  fireEvent.blur(h.proxy);
  await flushMicrotasks();

  act(() => {
    vi.advanceTimersByTime(800);
  });
  expect(h.sent).toEqual([]);

  fireEvent.pointerUp(document);
  act(() => {
    vi.advanceTimersByTime(400);
  });
  expect(h.sent).toEqual(["hold"]);
});

it("discards held composition when disabled becomes true", async () => {
  vi.useFakeTimers();
  const h = renderProxy({ disabled: false });
  fireEvent.compositionStart(h.proxy);
  h.proxy.value = "nihao";
  fireEvent.input(h.proxy);
  fireEvent.compositionEnd(h.proxy, { data: "nihao" });
  fireEvent.blur(h.proxy);
  await flushMicrotasks();

  h.rerender(
    <TerminalInputProxy
      key="t1"
      flushHeldRef={h.flushHeldRef}
      locale="zh-CN"
      disabled={true}
      ctrlActive={false}
      onConsumeCtrl={h.onConsumeCtrl}
      onSendInput={(data) => {
        h.sent.push(data);
      }}
    />,
  );
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(h.sent).toEqual([]);
  expect(h.proxy.value).toBe("");
});

it("sends committed text immediately when focus stays and preserves order before Enter", async () => {
  const h = renderProxy();
  fireEvent.compositionStart(h.proxy);
  h.proxy.value = "你好";
  fireEvent.compositionEnd(h.proxy, { data: "你好" });
  fireEvent.keyDown(h.proxy, { key: "Enter" });
  await flushMicrotasks();

  expect(h.sent).toEqual(["你好", "\r"]);
  expect(h.proxy.value).toBe("");
});

it("sends the same text typed again after a blur that came before compositionend", async () => {
  vi.useFakeTimers();
  const h = renderProxy();
  fireEvent.compositionStart(h.proxy);
  h.proxy.value = "y";
  fireEvent.input(h.proxy);
  act(() => {
    h.proxy.blur();
  });
  fireEvent.compositionEnd(h.proxy, { data: "y" });
  await flushMicrotasks();
  act(() => {
    vi.advanceTimersByTime(400);
  });
  expect(h.sent).toEqual(["y"]);

  act(() => {
    h.proxy.focus();
  });
  h.proxy.value = "y";
  fireEvent.input(h.proxy);
  expect(h.sent).toEqual(["y", "y"]);
});

it("sends held composition after the window loses focus while the pointer was still down", () => {
  vi.useFakeTimers();
  const h = renderProxy();
  fireEvent.pointerDown(document);
  fireEvent.compositionStart(h.proxy);
  h.proxy.value = "hold";
  fireEvent.compositionEnd(h.proxy, { data: "hold" });
  act(() => {
    h.proxy.blur();
  });
  act(() => {
    vi.advanceTimersByTime(800);
  });
  expect(h.sent).toEqual([]);

  fireEvent.blur(window);
  act(() => {
    vi.advanceTimersByTime(400);
  });
  expect(h.sent).toEqual(["hold"]);
});
