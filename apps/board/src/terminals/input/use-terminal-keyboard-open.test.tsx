// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { readWindowViewportState } from "../../shared/shell/visual-viewport-store.ts";
import type { VisualViewportLike } from "../../shared/shell/visual-viewport.ts";
import { TerminalInputProxy } from "./TerminalInputProxy.tsx";
import { TerminalKeyBar } from "./TerminalKeyBar.tsx";
import { useTerminalKeyboardOpen } from "./use-terminal-keyboard-open.ts";

const FULL_TERMINAL_PX = 812;
const SHRUNK_TERMINAL_PX = 443;

type TerminalWake = "visibilitychange" | "pageshow" | "window_focus" | "alert_message_with_focus";
const ALL_TERMINAL_WAKES: readonly TerminalWake[] = [
  "visibilitychange", "pageshow", "window_focus", "alert_message_with_focus",
];

class TerminalFakeViewport extends EventTarget implements VisualViewportLike {
  height = FULL_TERMINAL_PX;
  offsetTop = 0;
  scale = 1;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function installTerminalGlobals(): {
  readonly vv: TerminalFakeViewport;
  readonly swChannel: EventTarget;
  readonly setVisibility: (next: DocumentVisibilityState) => void;
} {
  const vv = new TerminalFakeViewport();
  const swChannel = new EventTarget();
  let docState: DocumentVisibilityState = "visible";
  const saved: (readonly [object, string, PropertyDescriptor | undefined])[] = [
    [window, "innerHeight", Object.getOwnPropertyDescriptor(window, "innerHeight")],
    [window, "visualViewport", Object.getOwnPropertyDescriptor(window, "visualViewport")],
    [document.documentElement, "clientHeight", Object.getOwnPropertyDescriptor(document.documentElement, "clientHeight")],
    [document, "visibilityState", Object.getOwnPropertyDescriptor(document, "visibilityState")],
    [document, "hidden", Object.getOwnPropertyDescriptor(document, "hidden")],
    [navigator, "serviceWorker", Object.getOwnPropertyDescriptor(navigator, "serviceWorker")],
  ];
  Object.defineProperties(window, {
    innerHeight: { configurable: true, get: () => FULL_TERMINAL_PX },
    visualViewport: { configurable: true, get: () => vv },
  });
  Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, get: () => FULL_TERMINAL_PX });
  Object.defineProperties(document, {
    visibilityState: { configurable: true, get: () => docState },
    hidden: { configurable: true, get: () => docState === "hidden" },
  });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, get: () => swChannel });
  onTestFinished(() => {
    for (const [obj, key, desc] of saved) {
      if (desc !== undefined) Object.defineProperty(obj, key, desc);
      else Reflect.deleteProperty(obj, key);
    }
  });
  return { vv, swChannel, setVisibility: (next) => { docState = next; } };
}

function mountTerminalScene(): {
  readonly vv: TerminalFakeViewport;
  readonly proxy: HTMLElement;
  readonly wake: (kind: TerminalWake) => void;
} {
  vi.useFakeTimers();
  const { vv, swChannel, setVisibility } = installTerminalGlobals();
  render(<TerminalViewportProbe />);
  const proxy = screen.getByTestId("terminal-input-proxy");
  act(() => {
    proxy.focus();
    proxy.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    vv.height = SHRUNK_TERMINAL_PX;
    vv.dispatchEvent(new Event("resize"));
    vi.advanceTimersByTime(48);
  });
  expect([readKeyboardFlag(), keyBarHasSafeBottom()]).toEqual(["true", false]);

  const actions: Readonly<Record<TerminalWake, () => void>> = {
    visibilitychange: () => {
      setVisibility("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      setVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    },
    pageshow: () => {
      setVisibility("visible");
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    },
    window_focus: () => {
      setVisibility("visible");
      window.dispatchEvent(new Event("focus"));
    },
    alert_message_with_focus: () => {
      setVisibility("visible");
      window.dispatchEvent(new Event("focus"));
      swChannel.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "orca:navigate-alert", agentId: "m1:codex-2", focus: "new_reply", questionId: null },
        }),
      );
    },
  };
  return { vv, proxy, wake: (kind) => { actions[kind](); } };
}

function TerminalViewportProbe(): ReactElement {
  const keyboardOpen = useTerminalKeyboardOpen();
  return (
    <section data-testid="terminal-probe" data-keyboard-open={String(keyboardOpen)}>
      <TerminalInputProxy
        locale="zh-CN"
        disabled={false}
        ctrlActive={false}
        onConsumeCtrl={() => undefined}
        onSendInput={() => undefined}
      />
      <button type="button" data-testid="terminal-header-btn" />
      <TerminalKeyBar
        locale="zh-CN"
        ctrlActive={false}
        safeBottom={!keyboardOpen}
        onToggleCtrl={() => undefined}
        onPressKey={() => undefined}
        onRefocusInput={() => undefined}
      />
    </section>
  );
}

function readKeyboardFlag(): string | undefined {
  return screen.getByTestId("terminal-probe").dataset["keyboardOpen"];
}

function keyBarHasSafeBottom(): boolean {
  return screen.getByTestId("terminal-key-bar").className.includes("pb-(--space-safe-bottom)");
}

it("不变式：焦点不在能打字的地方时，回到前台以后终端页与底栏订阅方永远不当键盘开着，按键栏保留底部安全区", () => {
  for (const signal of ALL_TERMINAL_WAKES) {
    for (const focusSpot of ["body", "button"] as const) {
      const scene = mountTerminalScene();
      act(() => {
        if (focusSpot === "body") scene.proxy.blur();
        else screen.getByTestId("terminal-header-btn").focus();
        scene.wake(signal);
        vi.advanceTimersByTime(3_500);
      });
      expect(
        [
          readKeyboardFlag(),
          readWindowViewportState()?.keyboardOpen ?? false,
          readWindowViewportState()?.heightPx ?? null,
          keyBarHasSafeBottom(),
        ],
        `${signal}:${focusSpot}`,
      ).toEqual(["false", false, null, true]);
      cleanup();
    }
  }
});

it.each(["visibilitychange", "pageshow"] as const)(
  "基准（抓埋错：去掉回到前台那次重量）：后台里高度已恢复 812 且无 resize，经 %s 回来当场恢复安全区",
  (signal) => {
    const scene = mountTerminalScene();
    act(() => {
      scene.proxy.blur();
      scene.vv.height = FULL_TERMINAL_PX;
      scene.wake(signal);
    });
    expect([readKeyboardFlag(), keyBarHasSafeBottom()]).toEqual(["false", true]);
  },
);

it.each(ALL_TERMINAL_WAKES)(
  "延迟恢复（%s）：回来后无 resize，高度在前两帧仍为 443、隔 600ms 才变回 812，最后跟着 812 恢复安全区",
  (signal) => {
    const scene = mountTerminalScene();
    act(() => {
      scene.wake(signal);
      vi.advanceTimersByTime(48);
    });
    expect(readKeyboardFlag()).toBe("true");

    act(() => {
      vi.advanceTimersByTime(600);
      scene.vv.height = FULL_TERMINAL_PX;
      vi.advanceTimersByTime(3_500);
    });
    expect([readKeyboardFlag(), readWindowViewportState()?.keyboardOpen ?? false, keyBarHasSafeBottom()])
      .toEqual(["false", false, true]);
  },
);

it("抓埋错（把一直是旧的高度当真）与真键盘保留：无焦点旧高度 443 不当键盘开；重新聚焦输入代理立即识别键盘；焦点本就在输入代理且高度 443 时回来保持键盘开", () => {
  const scene = mountTerminalScene();
  act(() => {
    scene.proxy.blur();
    scene.wake("visibilitychange");
    vi.advanceTimersByTime(3_500);
  });
  expect([readKeyboardFlag(), keyBarHasSafeBottom()]).toEqual(["false", true]);

  act(() => {
    scene.proxy.focus();
    scene.proxy.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    vi.advanceTimersByTime(48);
  });
  expect([readKeyboardFlag(), keyBarHasSafeBottom()]).toEqual(["true", false]);

  act(() => {
    scene.wake("window_focus");
    vi.advanceTimersByTime(3_500);
  });
  expect([readKeyboardFlag(), keyBarHasSafeBottom()]).toEqual(["true", false]);
});

it("回到前台时还没有页面订阅键盘状态，之后进终端页：旧高度一直不变、没焦点，不当键盘开着", () => {
  vi.useFakeTimers();
  const { vv, setVisibility } = installTerminalGlobals();
  vv.height = SHRUNK_TERMINAL_PX;
  act(() => {
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(3_500);
  });
  render(<TerminalViewportProbe />);
  act(() => { vi.advanceTimersByTime(3_500); });
  expect([readKeyboardFlag(), keyBarHasSafeBottom()]).toEqual(["false", true]);
});

it("回到前台时焦点还在输入代理、之后才离开，系统一直给旧数：不当键盘开着，按键栏保留底部安全区", () => {
  const scene = mountTerminalScene();
  act(() => {
    scene.wake("visibilitychange");
    vi.advanceTimersByTime(3_500);
    scene.proxy.blur();
    vi.advanceTimersByTime(3_500);
  });
  expect([readKeyboardFlag(), keyBarHasSafeBottom()]).toEqual(["false", true]);
});
