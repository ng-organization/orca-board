// @vitest-environment happy-dom
import { act, cleanup } from "@testing-library/react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { VisualViewportLike } from "../shared/shell/visual-viewport.ts";
import {
  SERVER_START, advance, card, cardButton, mountAskpass,
  passwordInput, serverTimeAfter, startDeviceClock, type AskpassRequest,
} from "../testing/questions/askpass-approval-test-fixture.tsx";

const NARROW_W_PX = 390;
const NARROW_H_PX = 844;
const ASKPASS_SHRUNK_H_PX = 508;
const ASKPASS_SHIFT_TOP_PX = 24;

type AskpassWake = "visibilitychange" | "pageshow" | "lockscreen_focus" | "alert_tap";
const ALL_ASKPASS_WAKES: readonly AskpassWake[] = [
  "visibilitychange", "pageshow", "lockscreen_focus", "alert_tap",
];

class AskpassMockVv extends EventTarget implements VisualViewportLike {
  height = NARROW_H_PX;
  offsetTop = 0;
  scale = 1;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function makeSudoRequest(): AskpassRequest {
  return {
    requestId: "req-askpass-resume",
    program: "sudo",
    argv: ["installer", "-target", "/"],
    cwd: "/srv/demo",
    reason: "验证手机回到前台后密码卡不悬空",
    terminalLabel: "claude-主控",
    prompt: "Password:",
    attempt: 1,
    requestedAt: SERVER_START,
    expiresAt: serverTimeAfter(55_000),
  };
}

function patchAskpassWindowGlobals(): {
  readonly vv: AskpassMockVv;
  readonly swTarget: EventTarget;
  readonly setVis: (state: DocumentVisibilityState) => void;
} {
  const vv = new AskpassMockVv();
  const swTarget = new EventTarget();
  let vis: DocumentVisibilityState = "visible";
  const originals = {
    innerWidth: Object.getOwnPropertyDescriptor(window, "innerWidth"),
    innerHeight: Object.getOwnPropertyDescriptor(window, "innerHeight"),
    visualViewport: Object.getOwnPropertyDescriptor(window, "visualViewport"),
    clientHeight: Object.getOwnPropertyDescriptor(document.documentElement, "clientHeight"),
    visibilityState: Object.getOwnPropertyDescriptor(document, "visibilityState"),
    hidden: Object.getOwnPropertyDescriptor(document, "hidden"),
    serviceWorker: Object.getOwnPropertyDescriptor(navigator, "serviceWorker"),
  };
  Object.defineProperties(window, {
    innerWidth: { configurable: true, value: NARROW_W_PX },
    innerHeight: { configurable: true, value: NARROW_H_PX },
    visualViewport: { configurable: true, value: vv },
  });
  Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, value: NARROW_H_PX });
  Object.defineProperties(document, {
    visibilityState: { configurable: true, get: () => vis },
    hidden: { configurable: true, get: () => vis === "hidden" },
  });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: swTarget });
  onTestFinished(() => {
    const put = (obj: object, prop: string, d: PropertyDescriptor | undefined): void => {
      if (d !== undefined) Object.defineProperty(obj, prop, d);
      else Reflect.deleteProperty(obj, prop);
    };
    put(window, "innerWidth", originals.innerWidth);
    put(window, "innerHeight", originals.innerHeight);
    put(window, "visualViewport", originals.visualViewport);
    put(document.documentElement, "clientHeight", originals.clientHeight);
    put(document, "visibilityState", originals.visibilityState);
    put(document, "hidden", originals.hidden);
    put(navigator, "serviceWorker", originals.serviceWorker);
  });
  return { vv, swTarget, setVis: (state) => { vis = state; } };
}

function openShrunkAskpassScene(): {
  readonly vv: AskpassMockVv;
  readonly input: HTMLInputElement;
  readonly wake: (kind: AskpassWake) => void;
} {
  startDeviceClock();
  const { vv, swTarget, setVis } = patchAskpassWindowGlobals();
  mountAskpass({ requests: [makeSudoRequest()] });
  const input = passwordInput();
  act(() => {
    input.focus();
    input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    vv.height = ASKPASS_SHRUNK_H_PX;
    vv.offsetTop = ASKPASS_SHIFT_TOP_PX;
    vv.dispatchEvent(new Event("resize"));
  });
  expect(inspectPortalBox()).toEqual([`${String(ASKPASS_SHRUNK_H_PX)}px`, `${String(ASKPASS_SHIFT_TOP_PX)}px`, false]);

  return {
    vv,
    input,
    wake(kind) {
      if (kind === "visibilitychange") {
        setVis("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
        setVis("visible");
        document.dispatchEvent(new Event("visibilitychange"));
        return;
      }
      setVis("visible");
      if (kind === "pageshow") {
        window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
        return;
      }
      window.dispatchEvent(new Event("focus"));
      if (kind === "alert_tap") {
        swTarget.dispatchEvent(
          new MessageEvent("message", {
            data: { type: "orca:navigate-alert", agentId: "m1:agy-3", focus: "waiting", questionId: null },
          }),
        );
      }
    },
  };
}

function inspectPortalBox(): readonly [string, string, boolean] {
  const dlg = card();
  const box = dlg.parentElement;
  if (!(box instanceof HTMLElement)) throw new Error("missing portal container");
  return [box.style.height, box.style.top, dlg.className.includes("pb-(--space-safe-bottom)")];
}

it("不变式：焦点不在密码框等能打字的地方时，回到前台稳下来后审批卡永远不被旧高度悬在半空，贴底并保留底部安全区", async () => {
  for (const wake of ALL_ASKPASS_WAKES) {
    for (const spot of ["body", "details", "reject"] as const) {
      const scene = openShrunkAskpassScene();
      act(() => {
        if (spot === "body") scene.input.blur();
        else if (spot === "details") card().querySelector("dl")?.focus();
        else cardButton("拒绝").focus();
        scene.wake(wake);
      });
      await advance(3_500);
      expect(inspectPortalBox(), `${wake}:${spot}`).toEqual(["", "", true]);
      cleanup();
      vi.useRealTimers();
    }
  }
});

it.each(["visibilitychange", "pageshow"] as const)(
  "基准（抓埋错：去掉回到前台那次重量）：后台高度已回落 844 且无 resize，经 %s 回来当场贴回屏幕底边",
  (wake) => {
    const scene = openShrunkAskpassScene();
    act(() => {
      scene.input.blur();
      scene.vv.height = NARROW_H_PX;
      scene.vv.offsetTop = 0;
      scene.wake(wake);
    });
    expect(inspectPortalBox()).toEqual(["", "", true]);
  },
);

it.each(ALL_ASKPASS_WAKES)(
  "延迟恢复（%s）：回来后无 resize，高度先停在 508 超过两帧、隔 700ms 才变回 844，审批卡最后落回整屏底边",
  async (wake) => {
    const scene = openShrunkAskpassScene();
    act(() => { scene.wake(wake); });
    await advance(48);
    expect(inspectPortalBox()[0]).toBe(`${String(ASKPASS_SHRUNK_H_PX)}px`);

    await advance(700);
    act(() => {
      scene.vv.height = NARROW_H_PX;
      scene.vv.offsetTop = 0;
    });
    await advance(3_000);
    expect(inspectPortalBox()).toEqual(["", "", true]);
  },
);

it("抓埋错（把一直是旧的高度当真）与真键盘贴边：无输入焦点时旧高度 508 不压矮审批卡；点回密码框立即上移避让键盘；焦点仍在密码框回来时继续贴着键盘", async () => {
  const scene = openShrunkAskpassScene();
  act(() => {
    scene.input.blur();
    scene.wake("alert_tap");
  });
  await advance(3_500);
  expect(inspectPortalBox()).toEqual(["", "", true]);

  act(() => {
    scene.input.focus();
    scene.input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  });
  await advance(48);
  expect(inspectPortalBox()).toEqual([`${String(ASKPASS_SHRUNK_H_PX)}px`, `${String(ASKPASS_SHIFT_TOP_PX)}px`, false]);

  act(() => { scene.wake("lockscreen_focus"); });
  await advance(3_500);
  expect(inspectPortalBox()).toEqual([`${String(ASKPASS_SHRUNK_H_PX)}px`, `${String(ASKPASS_SHIFT_TOP_PX)}px`, false]);
});
