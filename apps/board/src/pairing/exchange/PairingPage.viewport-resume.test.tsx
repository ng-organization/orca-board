// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { VisualViewportLike } from "../../shared/shell/visual-viewport.ts";
import { PairingPage } from "./PairingPage.tsx";
import { detectPairingDeviceEnvironment } from "./device-environment.ts";

const PAIRING_FULL_PX = 844;
const PAIRING_SHRUNK_PX = 520;
const KEYBOARD_PUSH_Y = 180;

type PairingResume = "visibilitychange" | "pageshow" | "window_focus" | "alert_return";
const PAIRING_RESUMES: readonly PairingResume[] = [
  "visibilitychange", "pageshow", "window_focus", "alert_return",
];

const STANDALONE_IPHONE = detectPairingDeviceEnvironment({
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) Mobile/15E148 Safari/604.1",
  platform: "iPhone",
  maxTouchPoints: 5,
  navigatorStandalone: true,
  displayModeStandalone: true,
});

class PairingFakeVv extends EventTarget implements VisualViewportLike {
  height = PAIRING_FULL_PX;
  offsetTop = 0;
  scale = 1;
}

interface PairingScrollScene {
  readonly vv: PairingFakeVv;
  readonly shortCodeBox: HTMLElement;
  readonly scrollCalls: [number, number][];
  setScrollY(y: number): void;
  resume(kind: PairingResume): void;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function installPairingGlobals(): {
  readonly vv: PairingFakeVv;
  readonly swReceiver: EventTarget;
  readonly scrollCalls: [number, number][];
  readonly setScrollY: (y: number) => void;
  readonly setDocVis: (state: DocumentVisibilityState) => void;
} {
  const vv = new PairingFakeVv();
  const swReceiver = new EventTarget();
  const scrollCalls: [number, number][] = [];
  let currentY = KEYBOARD_PUSH_Y;
  let docVis: DocumentVisibilityState = "visible";

  const backups = [
    [window, "innerHeight", Object.getOwnPropertyDescriptor(window, "innerHeight")],
    [window, "scrollY", Object.getOwnPropertyDescriptor(window, "scrollY")],
    [window, "scrollTo", Object.getOwnPropertyDescriptor(window, "scrollTo")],
    [window, "visualViewport", Object.getOwnPropertyDescriptor(window, "visualViewport")],
    [document.documentElement, "scrollHeight", Object.getOwnPropertyDescriptor(document.documentElement, "scrollHeight")],
    [document, "visibilityState", Object.getOwnPropertyDescriptor(document, "visibilityState")],
    [document, "hidden", Object.getOwnPropertyDescriptor(document, "hidden")],
    [navigator, "serviceWorker", Object.getOwnPropertyDescriptor(navigator, "serviceWorker")],
  ] as const;

  Object.defineProperties(window, {
    innerHeight: { configurable: true, value: PAIRING_FULL_PX },
    scrollY: { configurable: true, get: () => currentY },
    scrollTo: { configurable: true, value: (x: number, y: number): void => { scrollCalls.push([x, y]); currentY = y; } },
    visualViewport: { configurable: true, value: vv },
  });
  Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, value: PAIRING_FULL_PX });
  Object.defineProperties(document, {
    visibilityState: { configurable: true, get: () => docVis },
    hidden: { configurable: true, get: () => docVis === "hidden" },
  });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: swReceiver });

  onTestFinished(() => {
    for (const [host, field, snapshot] of backups) {
      if (snapshot !== undefined) Object.defineProperty(host, field, snapshot);
      else Reflect.deleteProperty(host, field);
    }
  });
  return {
    vv, swReceiver, scrollCalls,
    setScrollY: (y) => { currentY = y; },
    setDocVis: (state) => { docVis = state; },
  };
}

function bootPairingScrollScene(): PairingScrollScene {
  vi.useFakeTimers();
  const { vv, swReceiver, scrollCalls, setScrollY, setDocVis } = installPairingGlobals();
  render(
    <PairingPage
      locale="zh-CN"
      deviceEnvironment={STANDALONE_IPHONE}
      customDeviceName={null}
      onChangeDeviceName={() => undefined}
      isSubmitting={false}
      onSubmitShortCode={() => undefined}
      onInvalidShortCode={() => undefined}
    />,
  );
  const shortCodeBox = screen.getAllByRole("textbox")[0];
  if (!(shortCodeBox instanceof HTMLElement)) throw new Error("short code input missing");
  vv.height = PAIRING_SHRUNK_PX;

  return {
    vv, shortCodeBox, scrollCalls, setScrollY,
    resume(kind) {
      if (kind === "visibilitychange") {
        setDocVis("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
        setDocVis("visible");
        document.dispatchEvent(new Event("visibilitychange"));
        return;
      }
      setDocVis("visible");
      if (kind === "pageshow") {
        window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
        return;
      }
      window.dispatchEvent(new Event("focus"));
      if (kind === "alert_return") {
        swReceiver.dispatchEvent(
          new MessageEvent("message", {
            data: { type: "orca:navigate-alert", agentId: "m1:claude-9", focus: "waiting", questionId: null },
          }),
        );
      }
    },
  };
}

it("不变式：配对页内容未超屏、未双指放大且焦点不在输入框时，无论经哪条路回到前台、无论旧高度恢复与否，被软键盘顶上去的滚动偏移最终都归零", () => {
  for (const kind of PAIRING_RESUMES) {
    for (const target of ["body", "submit"] as const) {
      const scene = bootPairingScrollScene();
      act(() => {
        scene.shortCodeBox.focus();
        if (target === "body") scene.shortCodeBox.blur();
        else screen.getByRole("button", { name: /配对|连接|提交/u }).focus();
        scene.resume(kind);
        vi.advanceTimersByTime(3_500);
      });
      expect(window.scrollY, `${kind}:${target}`).toBe(0);
      cleanup();
    }
  }
});

it.each(["visibilitychange", "pageshow"] as const)(
  "基准（抓埋错：去掉回到前台那次重量）：后台高度已回落 844 且无 resize，经 %s 回来当场把 scrollY 归零",
  (kind) => {
    const scene = bootPairingScrollScene();
    scene.vv.height = PAIRING_FULL_PX;
    act(() => { scene.resume(kind); });
    expect(window.scrollY).toBe(0);
  },
);

it.each(PAIRING_RESUMES)(
  "延迟恢复（%s）：回来后无 resize，高度在前两帧仍为 520、隔 550ms 才变为 844、系统这时又把页面顶上去，配对页最后仍把 scrollY 归零",
  (kind) => {
    const scene = bootPairingScrollScene();
    act(() => {
      scene.resume(kind);
      vi.advanceTimersByTime(48);
      vi.advanceTimersByTime(550);
      scene.vv.height = PAIRING_FULL_PX;
      scene.setScrollY(KEYBOARD_PUSH_Y);
      vi.advanceTimersByTime(3_000);
    });
    expect(window.scrollY).toBe(0);
  },
);

it("键盘真开着且焦点仍在输入框、或正在双指放大时回到前台，不强行调 scrollTo(0, 0)", () => {
  const scene = bootPairingScrollScene();
  act(() => {
    scene.shortCodeBox.focus();
    scene.scrollCalls.length = 0;
    scene.resume("visibilitychange");
    scene.resume("window_focus");
    vi.advanceTimersByTime(3_500);
  });
  expect([window.scrollY, scene.scrollCalls]).toEqual([KEYBOARD_PUSH_Y, []]);

  act(() => {
    scene.shortCodeBox.blur();
    scene.vv.scale = 1.5;
    scene.vv.height = PAIRING_FULL_PX;
    scene.setScrollY(KEYBOARD_PUSH_Y);
    scene.resume("visibilitychange");
    vi.advanceTimersByTime(3_500);
  });
  expect([window.scrollY, scene.scrollCalls]).toEqual([KEYBOARD_PUSH_Y, []]);
});

it("回到前台时焦点还在短码框、之后才离开，系统一直给旧数：被键盘顶上去的滚动偏移仍归零", () => {
  const scene = bootPairingScrollScene();
  act(() => {
    scene.shortCodeBox.focus();
    scene.resume("visibilitychange");
    vi.advanceTimersByTime(3_500);
    scene.shortCodeBox.blur();
    vi.advanceTimersByTime(3_500);
  });
  expect(window.scrollY).toBe(0);
});
