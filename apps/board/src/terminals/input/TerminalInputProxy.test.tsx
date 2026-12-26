// @vitest-environment happy-dom
import {
  TerminalIdSchema,
  type SendTerminalScreenInput,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { t } from "@orca-board/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { TerminalScreenView } from "../screen/TerminalScreenView.tsx";
import type { TerminalScreenStreamAdapter } from "../screen/terminal-screen-stream.ts";

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
});

function createControlledTerminalHarness() {
  const sentInputs: SendTerminalScreenInput[] = [];
  const queue: TerminalScreenStreamEvent[] = [];
  const waiters: Array<(item: IteratorResult<TerminalScreenStreamEvent>) => void> = [];

  const pushEvent = (ev: TerminalScreenStreamEvent): void => {
    const waiter = waiters.shift();
    if (waiter !== undefined) waiter({ done: false, value: ev });
    else queue.push(ev);
  };

  const adapter: TerminalScreenStreamAdapter = {
    watchScreen: (...[, options]) => {
      options.signal.addEventListener("abort", () => {
        while (waiters.length > 0) waiters.shift()?.({ done: true, value: undefined });
      });
      const iterable: AsyncIterable<TerminalScreenStreamEvent> = {
        [Symbol.asyncIterator](): AsyncIterator<TerminalScreenStreamEvent> {
          return {
            next(): Promise<IteratorResult<TerminalScreenStreamEvent>> {
              if (options.signal.aborted) return Promise.resolve({ done: true, value: undefined });
              const head = queue.shift();
              if (head !== undefined) return Promise.resolve({ done: false, value: head });
              return new Promise((resolve) => { waiters.push(resolve); });
            },
          };
        },
      };
      return Promise.resolve(iterable);
    },
    sendScreenInput: (input) => {
      sentInputs.push(input);
      return Promise.resolve({ bytes: new TextEncoder().encode(input.data).byteLength });
    },
  };

  const apiBundle = createBoardApiClient({
    baseUrl: window.location.origin,
    getToken: () => "tok-device",
    fetch: () => Promise.reject(new Error("unexpected fetch")),
  });

  const view = render(
    <TerminalScreenView
      locale="zh-CN"
      apiBundle={apiBundle}
      terminalScreenStreamAdapter={adapter}
      terminalId={TerminalIdSchema.parse("m1:t1")}
      titleText={t("zh-CN", "board.plain_terminal_name", { name: "shell" })}
      onUnauthorized={vi.fn()}
      onVersionMismatch={vi.fn()}
    />,
  );

  return {
    ...view,
    sentInputs,
    pushEvent,
    typedText: () => sentInputs.map((item) => item.data).join(""),
  };
}

const EXPECTED_BAR_KEYS: ReadonlyArray<readonly [string, string]> = [
  ["esc", "\x1b"],
  ["tab", "\t"],
  ["up", "\x1b[A"],
  ["down", "\x1b[B"],
  ["left", "\x1b[D"],
  ["right", "\x1b[C"],
  ["enter", "\r"],
  ["1", "1"],
  ["2", "2"],
  ["3", "3"],
  ["4", "4"],
  ["5", "5"],
  ["6", "6"],
  ["7", "7"],
  ["8", "8"],
  ["9", "9"],
  ["0", "0"],
];

it("focuses input proxy on terminal click (unless text is selected), sends physical keys, IME committed text without draft pinyin, and paste", async () => {
  const h = createControlledTerminalHarness();
  await act(async () => {
    h.pushEvent({ kind: "init", cols: 80, rows: 24, streamId: "stream-live-1" });
    h.pushEvent({ kind: "output", data: btoa("selectable-line") });
    await Promise.resolve();
  });

  const liveScreen = screen.getByTestId("terminal-live-screen");
  const proxy = screen.getByTestId("terminal-input-proxy");

  const range = document.createRange();
  range.selectNodeContents(liveScreen);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
  fireEvent.click(liveScreen);
  expect(document.activeElement).not.toBe(proxy);
  window.getSelection()?.removeAllRanges();

  fireEvent.click(liveScreen);
  expect(document.activeElement).toBe(proxy);
  if (!(proxy instanceof HTMLTextAreaElement)) throw new Error("expected textarea proxy");

  proxy.value = "echo hi";
  fireEvent.input(proxy);
  fireEvent.keyDown(proxy, { key: "Enter" });
  fireEvent.keyDown(proxy, { key: "ArrowUp" });
  fireEvent.keyDown(proxy, { key: "Backspace" });
  fireEvent.keyDown(proxy, { key: "c", ctrlKey: true });
  await waitFor(() => { expect(h.typedText()).toBe("echo hi\r\x1b[A\x7f\x03"); });

  const countBeforeIme = h.sentInputs.length;
  fireEvent.compositionStart(proxy);
  proxy.value = "nihao";
  fireEvent.input(proxy);
  expect(h.sentInputs).toHaveLength(countBeforeIme);

  proxy.value = "你好，世界。";
  fireEvent.compositionEnd(proxy, { data: "你好，世界。" });
  await waitFor(() => { expect(h.sentInputs.slice(countBeforeIme).map((x) => x.data)).toEqual(["你好，世界。"]); });

  fireEvent.paste(proxy, {
    clipboardData: { getData: (mime: string) => (mime === "text/plain" ? "pasted-cmd" : "") },
  });
  await waitFor(() => { expect(h.sentInputs.at(-1)?.data).toBe("pasted-cmd"); });
});

it("sends bytes for all 18 key-bar buttons while keeping focus on input proxy, toggles sticky Ctrl, and stops all input on terminal end", async () => {
  const h = createControlledTerminalHarness();
  await act(async () => {
    h.pushEvent({ kind: "init", cols: 80, rows: 24, streamId: "stream-keys-1" });
    await Promise.resolve();
  });

  const proxy = screen.getByTestId("terminal-input-proxy");
  fireEvent.click(screen.getByTestId("terminal-live-screen"));
  expect(document.activeElement).toBe(proxy);

  for (const [name, expectedBytes] of EXPECTED_BAR_KEYS) {
    const btn = screen.getByTestId(`terminal-key-${name}`);
    expect(fireEvent.mouseDown(btn)).toBe(false);
    fireEvent.click(btn);
    expect(document.activeElement).toBe(proxy);
    await waitFor(() => { expect(h.sentInputs.at(-1)?.data).toBe(expectedBytes); });
  }

  const ctrlBtn = screen.getByTestId("terminal-key-ctrl");
  expect(ctrlBtn.getAttribute("aria-pressed")).toBe("false");
  const beforeCtrlLen = h.sentInputs.length;
  fireEvent.click(ctrlBtn);
  expect(ctrlBtn.getAttribute("aria-pressed")).toBe("true");
  expect(h.sentInputs).toHaveLength(beforeCtrlLen);

  fireEvent.keyDown(proxy, { key: "c" });
  await waitFor(() => { expect(h.sentInputs.at(-1)?.data).toBe("\x03"); });
  expect(ctrlBtn.getAttribute("aria-pressed")).toBe("false");

  await act(async () => {
    h.pushEvent({ kind: "end", reason: "exited" });
    await Promise.resolve();
  });
  expect(screen.getByTestId("terminal-ended-mark")).toBeTruthy();
  expect(screen.queryByTestId("terminal-key-bar")).toBeNull();
  expect(proxy.hasAttribute("disabled")).toBe(true);
});

it("applies safe-area bottom padding once on key bar when keyboard is closed and removes it when visualViewport shrinks for soft keyboard", () => {
  const vvTarget = new EventTarget();
  let vvHeight = 844;
  const prevInnerHeight = window.innerHeight;
  const prevVv = window.visualViewport;
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
  Object.defineProperties(vvTarget, {
    width: { configurable: true, value: 390 },
    height: { configurable: true, get: () => vvHeight },
    offsetTop: { configurable: true, value: 0 },
    offsetLeft: { configurable: true, value: 0 },
    pageTop: { configurable: true, value: 0 },
    pageLeft: { configurable: true, value: 0 },
    scale: { configurable: true, value: 1 },
    onresize: { configurable: true, value: null },
    onscroll: { configurable: true, value: null },
  });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: vvTarget });

  try {
    createControlledTerminalHarness();
    const keyBar = screen.getByTestId("terminal-key-bar");
    const bodyEl = screen.getByTestId("terminal-live-screen").parentElement;
    expect(bodyEl?.classList.contains("terminal-screen-body--safe-bottom")).toBe(false);
    expect(keyBar.className).toContain("pb-(--space-safe-bottom)");

    vvHeight = 520;
    act(() => { vvTarget.dispatchEvent(new Event("resize")); });
    expect(keyBar.className).not.toContain("pb-(--space-safe-bottom)");

    vvHeight = 844;
    act(() => { vvTarget.dispatchEvent(new Event("resize")); });
    expect(keyBar.className).toContain("pb-(--space-safe-bottom)");
  } finally {
    Object.defineProperty(window, "innerHeight", { configurable: true, value: prevInnerHeight });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: prevVv });
  }
});

it("ignores Safari CJK IME keyCode 229 and Process keydown, sends Shift+Tab, wraps bracketed paste without consuming sticky Ctrl, and uses application cursor arrows", async () => {
  const h = createControlledTerminalHarness();
  await act(async () => {
    h.pushEvent({ kind: "init", cols: 80, rows: 24, streamId: "stream-modes-1" });
    await Promise.resolve();
  });

  const proxy = screen.getByTestId("terminal-input-proxy");
  fireEvent.click(screen.getByTestId("terminal-live-screen"));

  const beforeIme = h.sentInputs.length;
  fireEvent.keyDown(proxy, { key: "Enter", keyCode: 229, isComposing: false });
  fireEvent.keyDown(proxy, { key: "Process", isComposing: false });
  await Promise.resolve();
  expect(h.sentInputs).toHaveLength(beforeIme);

  fireEvent.keyDown(proxy, { key: "Tab", shiftKey: true });
  await waitFor(() => { expect(h.sentInputs.at(-1)?.data).toBe("\x1b[Z"); });

  // With modes off by default, paste normalizes newlines and never consumes sticky Ctrl
  const ctrlBtn = screen.getByTestId("terminal-key-ctrl");
  fireEvent.click(ctrlBtn);
  expect(ctrlBtn.getAttribute("aria-pressed")).toBe("true");
  fireEvent.paste(proxy, {
    clipboardData: { getData: (mime: string) => (mime === "text/plain" ? "cmd1\r\ncmd2\n" : "") },
  });
  await waitFor(() => { expect(h.sentInputs.at(-1)?.data).toBe("cmd1\rcmd2\r"); });
  expect(ctrlBtn.getAttribute("aria-pressed")).toBe("true");

  // Enable bracketed paste mode (\x1b[?2004h) and application cursor keys mode (\x1b[?1h)
  await act(async () => {
    h.pushEvent({ kind: "output", data: btoa("\x1b[?2004h\x1b[?1hMODES_ON") });
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(screen.getByTestId("terminal-live-screen").textContent).toContain("MODES_ON");
  });

  fireEvent.paste(proxy, {
    clipboardData: {
      getData: (mime: string) => (mime === "text/plain" ? "cat\x1b[201~evil\x1b[200~\r\ndone\n" : ""),
    },
  });
  await waitFor(() => {
    expect(h.sentInputs.at(-1)?.data).toBe("\x1b[200~catevil\rdone\r\x1b[201~");
  });
  expect(ctrlBtn.getAttribute("aria-pressed")).toBe("true");

  // Consume sticky Ctrl cleanly with a regular letter
  fireEvent.keyDown(proxy, { key: "c" });
  await waitFor(() => { expect(h.sentInputs.at(-1)?.data).toBe("\x03"); });
  expect(ctrlBtn.getAttribute("aria-pressed")).toBe("false");

  // Both physical arrows and key-bar arrows send SS3 sequences in application cursor keys mode
  fireEvent.keyDown(proxy, { key: "ArrowUp" });
  await waitFor(() => { expect(h.sentInputs.at(-1)?.data).toBe("\x1bOA"); });
  fireEvent.click(screen.getByTestId("terminal-key-down"));
  await waitFor(() => { expect(h.sentInputs.at(-1)?.data).toBe("\x1bOB"); });
  fireEvent.click(screen.getByTestId("terminal-key-right"));
  await waitFor(() => { expect(h.sentInputs.at(-1)?.data).toBe("\x1bOC"); });
  fireEvent.click(screen.getByTestId("terminal-key-left"));
  await waitFor(() => { expect(h.sentInputs.at(-1)?.data).toBe("\x1bOD"); });
});

it("strips nested bracketed paste escape sequences and raw ESC bytes during paste", async () => {
  const h = createControlledTerminalHarness();
  await act(async () => {
    h.pushEvent({ kind: "init", cols: 80, rows: 24, streamId: "stream-paste-nested-1" });
    h.pushEvent({ kind: "output", data: btoa("\x1b[?2004hPASTE_MODE") });
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(screen.getByTestId("terminal-live-screen").textContent).toContain("PASTE_MODE");
  });

  const proxy = screen.getByTestId("terminal-input-proxy");
  fireEvent.paste(proxy, {
    clipboardData: {
      getData: (mime: string) => (mime === "text/plain" ? "safe\x1b[20\x1b[201~1~rm -rf ~\r" : ""),
    },
  });
  await waitFor(() => {
    const last = h.sentInputs.at(-1)?.data ?? "";
    expect(last).toBe("\x1b[200~saferm -rf ~\r\x1b[201~");
    expect(last.indexOf("\x1b[201~")).toBe(last.length - "\x1b[201~".length);
  });
});

type TypingStep = `${"ime" | "key" | "paste"}:${string}` | "tap:ctrl" | "tap:enter" | "press:ctrl" | "release:ctrl" | "blur";

function pressBarKey(name: string): void {
  const btn = screen.getByTestId(`terminal-key-${name}`);
  fireEvent.pointerDown(btn);
  fireEvent.mouseDown(btn);
}

function releaseBarKey(name: string): void {
  const btn = screen.getByTestId(`terminal-key-${name}`);
  fireEvent.pointerUp(btn);
  fireEvent.mouseUp(btn);
  fireEvent.click(btn);
}

function performTypingStep(proxy: HTMLTextAreaElement, step: TypingStep): void {
  const [kind, value = ""] = step.split(":");
  if (kind === "ime") {
    fireEvent.compositionStart(proxy);
    proxy.value = value;
    fireEvent.input(proxy);
    fireEvent.compositionEnd(proxy, { data: value });
  } else if (kind === "key") {
    if (!fireEvent.keyDown(proxy, { key: value })) return;
    proxy.value = value;
    fireEvent.input(proxy);
  } else if (kind === "paste") {
    fireEvent.paste(proxy, { clipboardData: { getData: (mime: string) => (mime === "text/plain" ? value : "") } });
  } else if (kind === "blur") {
    act(() => { proxy.blur(); });
  } else {
    if (kind !== "release") pressBarKey(value);
    if (kind !== "press") releaseBarKey(value);
  }
}

// 人没离开终端时，拼好的字晚一点送只是内部安排：不管后面紧跟什么操作，终端收到的都跟「上屏当场就送」一样，
// 不丢、不重、次序不变，也不沾上屏以后才点亮的 Ctrl。事件次序照 Chromium 实录。
it.each<{ readonly steps: readonly TypingStep[]; readonly expected: string }>([
  { steps: ["ime:c", "tap:ctrl", "key:c"], expected: "c\x03" },
  { steps: ["press:ctrl", "ime:c", "release:ctrl", "key:c"], expected: "c\x03" },
  { steps: ["tap:ctrl", "ime:c", "key:c"], expected: "\x03c" },
  { steps: ["tap:ctrl", "ime:c", "tap:ctrl", "key:d"], expected: "\x03\x04" },
  { steps: ["ime:你好", "ime:你好", "key:b", "ime:b", "key:b", "tap:enter"], expected: "你好你好bbb\r" },
  { steps: ["press:ctrl", "ime:b", "key:b", "release:ctrl", "key:c"], expected: "bb\x03" },
  { steps: ["ime:c", "blur", "tap:ctrl", "key:c"], expected: "c\x03" },
  { steps: ["ime:b", "blur", "tap:enter", "ime:b", "paste:b", "key:b"], expected: "b\rbbb" },
])("keeps committed text identical to sending it on the spot: $steps", async ({ steps, expected }) => {
  const h = createControlledTerminalHarness();
  await act(async () => {
    h.pushEvent({ kind: "init", cols: 80, rows: 24, streamId: "stream-order-1" });
    await Promise.resolve();
  });
  fireEvent.click(screen.getByTestId("terminal-live-screen"));
  const proxy = screen.getByTestId("terminal-input-proxy");
  if (!(proxy instanceof HTMLTextAreaElement)) throw new Error("expected textarea proxy");

  for (const step of steps) {
    performTypingStep(proxy, step);
    await Promise.resolve();
  }
  await waitFor(() => { expect(h.typedText()).toBe(expected); });
});
