// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  KEYBOARD_OPEN_CLASS,
  bindDetailVisualViewport,
  formatBoardShellClassName,
  useDetailShellViewport,
  type VisualViewportLike,
} from "./visual-viewport.ts";

const FULL_HEIGHT_PX = 874;
const STALE_KEYBOARD_HEIGHT_PX = 525;
const CANDIDATE_BAR_HEIGHT_PX = 498;
const SCREEN_WIDTH_PX = 402;
const PAST_TWO_FRAMES_MS = 48;
const SETTLE_WINDOW_MS = 3_500;

type ForegroundReturnRoute =
  | "background_visibility"
  | "pageshow"
  | "lockscreen_focus"
  | "alert_from_background"
  | "alert_banner_while_visible";

const ALL_RETURN_ROUTES: readonly ForegroundReturnRoute[] = [
  "background_visibility",
  "pageshow",
  "lockscreen_focus",
  "alert_from_background",
  "alert_banner_while_visible",
];

type NonTypableTarget = "body" | "button" | "checkbox" | "region" | "readonly";

const NON_TYPABLE_TARGETS: readonly NonTypableTarget[] = [
  "body",
  "button",
  "checkbox",
  "region",
  "readonly",
];

interface FakeVisualViewport extends VisualViewportLike {
  height: number;
  offsetTop: number;
  scale: number;
  emit(type: string): void;
}

interface PatchedPhoneEnvironment {
  readonly vv: FakeVisualViewport;
  setInnerHeight(px: number): void;
  setScrollY(px: number): void;
  setVisibility(state: DocumentVisibilityState, notify?: boolean): void;
  triggerReturn(route: ForegroundReturnRoute): void;
}

const teardowns: (() => void)[] = [];

afterEach(() => {
  cleanup();
  while (teardowns.length > 0) teardowns.pop()?.();
  vi.useRealTimers();
});

function defineTemporaryGetter(target: object, key: string, getter: () => unknown): void {
  const prev = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, get: getter });
  teardowns.push(() => {
    if (prev !== undefined) Object.defineProperty(target, key, prev);
    else Reflect.deleteProperty(target, key);
  });
}

function createFakeVv(initialHeight: number): FakeVisualViewport {
  const listeners = new Map<string, Set<() => void>>();
  return {
    height: initialHeight,
    offsetTop: 0,
    scale: 1,
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set<() => void>();
      listeners.set(type, set);
      set.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
  };
}

function dispatchPhoneReturn(
  route: ForegroundReturnRoute,
  setVisibility: (next: DocumentVisibilityState, notify?: boolean) => void,
  swTarget: EventTarget,
): void {
  const postAlert = (): void => {
    swTarget.dispatchEvent(
      new MessageEvent("message", {
        data: {
          type: "orca:navigate-alert",
          url: "/?agent=m1%3Aclaude-1&focus=waiting",
          agentId: "m1:claude-1",
          focus: "waiting",
          questionId: null,
          clickId: "click-alert-1",
        },
      }),
    );
  };
  if (route === "background_visibility") {
    setVisibility("hidden");
    setVisibility("visible");
    return;
  }
  if (route === "pageshow") {
    setVisibility("visible", false);
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    return;
  }
  if (route === "alert_from_background") {
    setVisibility("visible");
    postAlert();
    return;
  }
  setVisibility("visible", false);
  window.dispatchEvent(new Event("focus"));
  if (route === "alert_banner_while_visible") postAlert();
}

function installPhoneViewport(naturalHeightPx = FULL_HEIGHT_PX): PatchedPhoneEnvironment {
  vi.useFakeTimers();
  const vv = createFakeVv(naturalHeightPx);
  const swTarget = new EventTarget();
  let innerHeight = naturalHeightPx;
  let scrollX = 0;
  let scrollY = 0;
  let visibility: DocumentVisibilityState = "visible";

  defineTemporaryGetter(window, "innerHeight", () => innerHeight);
  defineTemporaryGetter(window, "innerWidth", () => SCREEN_WIDTH_PX);
  defineTemporaryGetter(window, "scrollX", () => scrollX);
  defineTemporaryGetter(window, "scrollY", () => scrollY);
  defineTemporaryGetter(window, "scrollTo", () => (x: number, y: number): void => {
    scrollX = x;
    scrollY = y;
  });
  defineTemporaryGetter(window, "visualViewport", () => vv);
  defineTemporaryGetter(document, "visibilityState", () => visibility);
  defineTemporaryGetter(document, "hidden", () => visibility === "hidden");
  defineTemporaryGetter(document.documentElement, "clientHeight", () => innerHeight);
  defineTemporaryGetter(navigator, "serviceWorker", () => swTarget);

  const unstyledSpy = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    if (!this.classList.contains("board-shell--detail-open")) return 0;
    const inlinePx = Number.parseFloat(this.style.height);
    return Number.isFinite(inlinePx) && inlinePx > 0 ? inlinePx : naturalHeightPx;
  });
  teardowns.push(() => { unstyledSpy.mockRestore(); });

  const setVisibility = (next: DocumentVisibilityState, notify = true): void => {
    visibility = next;
    if (notify) document.dispatchEvent(new Event("visibilitychange"));
  };
  return {
    vv,
    setInnerHeight: (px) => { innerHeight = px; },
    setScrollY: (px) => { scrollY = px; },
    setVisibility,
    triggerReturn: (route) => { dispatchPhoneReturn(route, setVisibility, swTarget); },
  };
}

function ConversationShellProbe(props: { readonly offline?: boolean }): ReactElement {
  const { shellRef, isKeyboardOpen } = useDetailShellViewport(true);
  const cls = formatBoardShellClassName({
    detailOpen: true,
    keyboardOpen: isKeyboardOpen,
    offline: props.offline === true,
  });
  return (
    <div ref={shellRef} data-testid="detail-shell" data-keyboard-open={String(isKeyboardOpen)} className={cls}>
      <textarea data-testid="composer-box" />
      <input type="text" data-testid="rename-box" />
      <div contentEditable="true" data-testid="editable-note" />
      <button type="button" data-testid="action-btn" />
      <input type="checkbox" data-testid="check-toggle" />
      <div tabIndex={0} data-testid="focusable-region" />
      <div contentEditable="false" data-testid="readonly-block" />
    </div>
  );
}

function focusNonTypable(kind: NonTypableTarget): void {
  if (kind === "body") {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    return;
  }
  const testIdByKind: Readonly<Record<Exclude<NonTypableTarget, "body">, string>> = {
    button: "action-btn",
    checkbox: "check-toggle",
    region: "focusable-region",
    readonly: "readonly-block",
  };
  screen.getByTestId(testIdByKind[kind]).focus();
}

function openKeyboardInComposer(env: PatchedPhoneEnvironment, visibleHeightPx = STALE_KEYBOARD_HEIGHT_PX): HTMLElement {
  const shell = screen.getByTestId("detail-shell");
  const composer = screen.getByTestId("composer-box");
  act(() => {
    composer.focus();
    composer.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    env.vv.height = visibleHeightPx;
    env.vv.emit("resize");
    vi.advanceTimersByTime(PAST_TWO_FRAMES_MS);
  });
  expect([shell.style.height, shell.classList.contains(KEYBOARD_OPEN_CLASS), shell.dataset["keyboardOpen"]])
    .toEqual([`${String(visibleHeightPx)}px`, true, "true"]);
  return shell;
}

/** 记下外壳每一次改样式之前的样子：回调是事后才跑的，只读当下的高度看不到中途闪的那一下。 */
function watchShellStyle(shell: HTMLElement): () => string[] {
  const records: MutationRecord[] = [];
  const observer = new MutationObserver((batch) => { records.push(...batch); });
  observer.observe(shell, { attributes: true, attributeFilter: ["style"], attributeOldValue: true });
  return () => {
    records.push(...observer.takeRecords());
    observer.disconnect();
    return [...records.map((record) => record.oldValue ?? ""), shell.getAttribute("style") ?? ""];
  };
}

function expectFullScreenShell(shell: HTMLElement, contextLabel: string): void {
  expect(
    [
      shell.style.height,
      shell.style.minHeight,
      shell.style.maxHeight,
      shell.style.top,
      shell.classList.contains(KEYBOARD_OPEN_CLASS),
      shell.dataset["keyboardOpen"],
    ],
    contextLabel,
  ).toEqual(["", "", "", "", false, "false"]);
}

it("不变式 1：焦点不在能打字的地方时，无论走哪条路回到前台、无论旧高度恢复与否或来了新消息，稳下来后外壳永远不会比整屏矮", () => {
  for (const route of ALL_RETURN_ROUTES) {
    for (const target of NON_TYPABLE_TARGETS) {
      const env = installPhoneViewport();
      render(<ConversationShellProbe />);
      const shell = openKeyboardInComposer(env);
      act(() => {
        if (route === "background_visibility" || route === "alert_from_background") env.setVisibility("hidden");
        focusNonTypable(target);
        env.triggerReturn(route);
        vi.advanceTimersByTime(SETTLE_WINDOW_MS);
        shell.appendChild(document.createElement("article"));
        env.setScrollY(48);
        window.dispatchEvent(new Event("scroll"));
        vi.advanceTimersByTime(PAST_TWO_FRAMES_MS);
      });
      expectFullScreenShell(shell, `路径=${route}，焦点=${target}`);
      expect(window.scrollY).toBe(0);
      cleanup();
    }
  }
});

it("不变式 2：焦点仍在能打字的地方且键盘真开着时，回到前台与随后打字期间外壳始终贴着可见高度，且全程不把真外壳临时清空回整屏", () => {
  const typableIds = ["composer-box", "rename-box", "editable-note"] as const;
  for (const route of ALL_RETURN_ROUTES) {
    for (const testId of typableIds) {
      const env = installPhoneViewport();
      render(<ConversationShellProbe />);
      const shell = screen.getByTestId("detail-shell");
      const box = screen.getByTestId(testId);
      act(() => {
        box.focus();
        box.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
        env.setInnerHeight(STALE_KEYBOARD_HEIGHT_PX);
        env.vv.height = STALE_KEYBOARD_HEIGHT_PX;
        env.vv.emit("resize");
        vi.advanceTimersByTime(PAST_TWO_FRAMES_MS);
      });
      const readStyles = watchShellStyle(shell);

      act(() => {
        if (route === "background_visibility" || route === "alert_from_background") env.setVisibility("hidden");
        env.triggerReturn(route);
        vi.advanceTimersByTime(SETTLE_WINDOW_MS);
        box.dispatchEvent(new Event("input", { bubbles: true }));
        vi.advanceTimersByTime(PAST_TWO_FRAMES_MS);
      });
      const seenStyles = readStyles();

      expect([shell.style.height, shell.classList.contains(KEYBOARD_OPEN_CLASS), shell.dataset["keyboardOpen"]], `${route}:${testId}`)
        .toEqual([`${String(STALE_KEYBOARD_HEIGHT_PX)}px`, true, "true"]);
      expect(seenStyles.filter((style) => !style.includes(`height: ${String(STALE_KEYBOARD_HEIGHT_PX)}px`)), `${route}:${testId} 不得闪回空行内高度`)
        .toEqual([]);
      expect(document.querySelectorAll(".board-shell")).toHaveLength(1);
      cleanup();
    }
  }
});

it.each(["background_visibility", "pageshow"] as const)(
  "基准（抓埋错：去掉回到前台那次重量）：经 %s 回来时高度已在后台恢复为整屏且无 resize，外壳当场恢复整屏",
  (route) => {
    const env = installPhoneViewport();
    render(<ConversationShellProbe />);
    const shell = openKeyboardInComposer(env);

    act(() => {
      if (route === "background_visibility") env.setVisibility("hidden");
      focusNonTypable("body");
      env.vv.height = FULL_HEIGHT_PX;
      env.setScrollY(96);
      env.triggerReturn(route);
    });

    expectFullScreenShell(shell, `${route} 当场恢复`);
    expect(window.scrollY).toBe(0);
  },
);

it.each(ALL_RETURN_ROUTES)(
  "延迟恢复（%s）：前两帧仍是旧高度 525、隔几百毫秒到一两秒才静默变回 874 且全程无 resize，页面最后跟着 874 走",
  (route) => {
    for (const delayMs of [350, 1_200] as const) {
      const env = installPhoneViewport();
      render(<ConversationShellProbe />);
      const shell = openKeyboardInComposer(env);

      act(() => {
        if (route === "background_visibility" || route === "alert_from_background") env.setVisibility("hidden");
        // 保留焦点在发话框但系统在回前台过渡后静默收起软键盘：单靠焦点判断过不了，必须持续重量到稳下来。
        env.triggerReturn(route);
        vi.advanceTimersByTime(PAST_TWO_FRAMES_MS);
      });
      expect(shell.style.height, `${route} 刚过两帧时系统仍给旧数`).toBe(`${String(STALE_KEYBOARD_HEIGHT_PX)}px`);

      act(() => {
        vi.advanceTimersByTime(delayMs);
        env.vv.height = FULL_HEIGHT_PX;
        vi.advanceTimersByTime(SETTLE_WINDOW_MS);
      });

      expectFullScreenShell(shell, `${route} 在 ${String(delayMs)}ms 后静默恢复整屏`);
      cleanup();
    }
  },
);

it.each(ALL_RETURN_ROUTES)(
  "延迟变高但键盘仍开着（%s）：焦点在发话框，高度从候选词栏 498 隔 500ms 静默变为 525（无 resize），外壳跟着更新为 525px",
  (route) => {
    const env = installPhoneViewport();
    render(<ConversationShellProbe />);
    const shell = openKeyboardInComposer(env, CANDIDATE_BAR_HEIGHT_PX);

    act(() => {
      if (route === "background_visibility" || route === "alert_from_background") env.setVisibility("hidden");
      env.triggerReturn(route);
      vi.advanceTimersByTime(PAST_TWO_FRAMES_MS);
      vi.advanceTimersByTime(500);
      env.vv.height = STALE_KEYBOARD_HEIGHT_PX;
      vi.advanceTimersByTime(SETTLE_WINDOW_MS);
    });

    expect([shell.style.height, shell.classList.contains(KEYBOARD_OPEN_CLASS), shell.dataset["keyboardOpen"]])
      .toEqual([`${String(STALE_KEYBOARD_HEIGHT_PX)}px`, true, "true"]);
  },
);

it("解绑以后推进假时钟，挂起的前台重测定时器不会再改外壳样式或回调订阅方", () => {
  const env = installPhoneViewport();
  const shell = document.createElement("div");
  shell.className = "board-shell board-shell--detail-open";
  const composer = document.createElement("textarea");
  shell.appendChild(composer);
  document.body.appendChild(shell);
  teardowns.push(() => { shell.remove(); });

  const states: boolean[] = [];
  const detach = bindDetailVisualViewport(shell, window, {
    onStateChange: (s) => { states.push(s.keyboardOpen); },
  });
  composer.focus();
  env.vv.height = STALE_KEYBOARD_HEIGHT_PX;
  env.vv.emit("resize");
  vi.advanceTimersByTime(PAST_TWO_FRAMES_MS);
  env.triggerReturn("background_visibility");
  detach();
  const countAfterDetach = states.length;

  env.vv.height = CANDIDATE_BAR_HEIGHT_PX;
  vi.advanceTimersByTime(SETTLE_WINDOW_MS);
  expect([shell.style.height, states.length]).toEqual(["", countAfterDetach]);
});

it("抓埋错（把一直是旧的高度当真）：回到前台后高度一直卡在 525 且没焦点时不压矮；随后再次点进发话框即使无 resize 也立刻贴键盘，收起后恢复整屏", () => {
  const env = installPhoneViewport();
  render(<ConversationShellProbe />);
  const shell = openKeyboardInComposer(env);
  const composer = screen.getByTestId("composer-box");

  act(() => {
    env.setVisibility("hidden");
    composer.blur();
    env.triggerReturn("alert_from_background");
    vi.advanceTimersByTime(SETTLE_WINDOW_MS);
  });
  expectFullScreenShell(shell, "旧高度 525 一直不变且无输入焦点时不压矮页面");

  act(() => {
    composer.focus();
    composer.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    vi.advanceTimersByTime(PAST_TWO_FRAMES_MS);
  });
  expect([shell.style.height, shell.classList.contains(KEYBOARD_OPEN_CLASS), shell.dataset["keyboardOpen"]])
    .toEqual([`${String(STALE_KEYBOARD_HEIGHT_PX)}px`, true, "true"]);

  act(() => {
    composer.blur();
    composer.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    env.vv.height = FULL_HEIGHT_PX;
    env.vv.emit("resize");
    vi.advanceTimersByTime(PAST_TWO_FRAMES_MS);
  });
  expectFullScreenShell(shell, "键盘收起后清空行内高度与偏移，交回样式表处理顶底安全区");
});

type LaterFocusOrder =
  | "回来时焦点还在发话框、之后才离开"
  | "回来时焦点所在的输入框随后随切对话卸掉"
  | "回来时没焦点、之后进过一次发话框又离开"
  | "回来时没焦点、系统发了 resize 但给的还是旧数"
  | "回来以后回列表再进对话页（外壳重新绑定）";

it.each([
  "回来时焦点还在发话框、之后才离开",
  "回来时焦点所在的输入框随后随切对话卸掉",
  "回来时没焦点、之后进过一次发话框又离开",
  "回来时没焦点、系统发了 resize 但给的还是旧数",
  "回来以后回列表再进对话页（外壳重新绑定）",
] as const satisfies readonly LaterFocusOrder[])("系统一直给旧数、焦点不在能打字的地方时不压矮页面：%s", (order) => {
  const env = installPhoneViewport();
  const view = render(<ConversationShellProbe />);
  const shell = openKeyboardInComposer(env);
  const composer = screen.getByTestId("composer-box");
  const oldBox = document.createElement("textarea");
  act(() => {
    env.setVisibility("hidden");
    if (order === "回来时焦点所在的输入框随后随切对话卸掉") {
      shell.appendChild(oldBox);
      oldBox.focus();
    } else if (order !== "回来时焦点还在发话框、之后才离开") {
      composer.blur();
    }
    env.triggerReturn("alert_from_background");
    if (order === "回来时没焦点、系统发了 resize 但给的还是旧数") env.vv.emit("resize");
    vi.advanceTimersByTime(SETTLE_WINDOW_MS);
    if (order === "回来时没焦点、之后进过一次发话框又离开") {
      composer.focus();
      vi.advanceTimersByTime(PAST_TWO_FRAMES_MS);
    }
    if (order === "回来时焦点所在的输入框随后随切对话卸掉") {
      oldBox.remove();
      window.dispatchEvent(new Event("scroll"));
    } else {
      composer.blur();
    }
    vi.advanceTimersByTime(SETTLE_WINDOW_MS);
  });
  if (order === "回来以后回列表再进对话页（外壳重新绑定）") {
    view.unmount();
    render(<ConversationShellProbe />);
    act(() => { vi.advanceTimersByTime(SETTLE_WINDOW_MS); });
  }
  expectFullScreenShell(screen.getByTestId("detail-shell"), order);
  expect(window.scrollY, order).toBe(0);
});

it("回到前台后键盘还开着，焦点从发话框挪到改名框：外壳全程不闪回整屏（#1194）", () => {
  const env = installPhoneViewport();
  render(<ConversationShellProbe />);
  const shell = openKeyboardInComposer(env);
  act(() => {
    env.setVisibility("hidden");
    env.triggerReturn("background_visibility");
    vi.advanceTimersByTime(SETTLE_WINDOW_MS);
  });
  const readStyles = watchShellStyle(shell);
  act(() => {
    screen.getByTestId("rename-box").focus();
    vi.advanceTimersByTime(SETTLE_WINDOW_MS);
  });
  expect(readStyles().filter((style) => !style.includes(`height: ${String(STALE_KEYBOARD_HEIGHT_PX)}px`))).toEqual([]);
});

it("系统的数过了三秒还在变：接着量，直到稳下来（量到最后那个数）", () => {
  const env = installPhoneViewport();
  render(<ConversationShellProbe />);
  const shell = openKeyboardInComposer(env, CANDIDATE_BAR_HEIGHT_PX);
  act(() => {
    env.setVisibility("hidden");
    env.triggerReturn("background_visibility");
    vi.advanceTimersByTime(2_500);
    env.vv.height = CANDIDATE_BAR_HEIGHT_PX + 12;
    vi.advanceTimersByTime(600);
    env.vv.height = STALE_KEYBOARD_HEIGHT_PX;
    vi.advanceTimersByTime(SETTLE_WINDOW_MS);
  });
  expect(shell.style.height).toBe(`${String(STALE_KEYBOARD_HEIGHT_PX)}px`);
});
