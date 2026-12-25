// @vitest-environment happy-dom
import { AgentSummarySchema, type AgentSummary } from "@orca-board/contract";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useRef, useState, type ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ConversationMenu } from "../../conversation/header/ConversationMenu.tsx";
import { BoardListDrawer, resolveMobileDrawerFinalFocus } from "./BoardListDrawer.tsx";
import { MobileDrawerContext } from "./MobileDrawerContext.tsx";
import { MobileDrawerTrigger } from "./MobileDrawerTrigger.tsx";

function makeTestAgent(id: string, name: string): AgentSummary {
  return AgentSummarySchema.parse({
    id,
    terminalId: id,
    machineCode: "m1",
    machineLabel: null,
    projectId: "repo:1111111111111111",
    name,
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status: "working",
    waitingKind: null,
    statusSince: "2026-12-07T10:05:00.000Z",
    activity: null,
    turnSeq: 1,
  });
}

function attachDeferredCloseAnimation(drawerEl: HTMLElement): () => Promise<void> {
  let resolveFinished: (() => void) | undefined;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const fakeAnimation = {
    effect: { getTiming: () => ({ duration: 220, iterations: 1 }) },
    finished,
    pending: false,
    playState: "running",
  };
  Object.defineProperty(drawerEl, "getAnimations", {
    configurable: true,
    value: () => [fakeAnimation],
  });
  return async (): Promise<void> => {
    await act(async () => {
      resolveFinished?.();
      await finished;
    });
  };
}

function MobileHeaderAndDrawerHarness(): ReactElement {
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [activeAgent, setActiveAgent] = useState<AgentSummary>(() => makeTestAgent("m1:t1", "first-agent"));

  return (
    <MobileDrawerContext
      value={{
        hasOtherWaitingAgent: false,
        isDisconnected: false,
        onOpenDrawer: () => {
          setDrawerOpen(true);
        },
      }}
    >
      <div key={activeAgent.id} data-testid="conversation-view">
        <header>
          <MobileDrawerTrigger locale="zh-CN" />
          <h2>{activeAgent.name}</h2>
          <ConversationMenu
            locale="zh-CN"
            agent={activeAgent}
            onToggleTerminalMode={() => undefined}
            onToggleSessions={() => undefined}
            onTogglePin={() => undefined}
            canRename
            onOpenRename={() => undefined}
          />
        </header>
        <textarea data-testid="composer-textarea" aria-label="composer" />
      </div>
      <BoardListDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        locale="zh-CN"
        waitingAgentCount={0}
        isDisconnected={false}
        activeEntry={null}
        onOpenConversations={() => undefined}
        onOpenDevices={() => undefined}
        onOpenIssues={() => undefined}
        onOpenCi={() => undefined}
        onOpenQuota={() => undefined}
        onToggleLocale={() => undefined}
      >
        <button
          type="button"
          data-testid="agent-open-m1:t2"
          onClick={() => {
            setDrawerOpen(false);
            setActiveAgent(makeTestAgent("m1:t2", "second-agent"));
          }}
        >
          second-agent
        </button>
      </BoardListDrawer>
    </MobileDrawerContext>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  document.body.innerHTML = "";
});

it("does not close ConversationMenu or steal its focus when drawer exit animation finishes unmounting", async () => {
  const user = userEvent.setup();
  render(<MobileHeaderAndDrawerHarness />);

  await user.click(screen.getByTestId("mobile-drawer-trigger"));
  const drawer = await screen.findByTestId("mobile-drawer-content");
  const finishCloseAnimation = attachDeferredCloseAnimation(drawer);

  await user.click(screen.getByTestId("agent-open-m1:t2"));
  await user.click(screen.getByTestId("conversation-menu-trigger"));
  const menu = await screen.findByRole("menu");
  await waitFor(() => {
    expect(menu.contains(document.activeElement)).toBe(true);
  });

  await finishCloseAnimation();
  await waitFor(() => {
    expect(drawer.isConnected).toBe(false);
  });

  expect(screen.queryByRole("menu")).not.toBeNull();
  expect(menu.contains(document.activeElement)).toBe(true);

  await user.keyboard("{ArrowDown}");
  expect(document.activeElement?.getAttribute("role")).toBe("menuitem");
});

it("returns focus to mobile-drawer-trigger on Escape, idle conversation switch, and backdrop dismiss", async () => {
  const origFocus: unknown = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "focus")?.value;
  vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function focusWithOptions(
    this: HTMLElement,
    options?: FocusOptions,
  ): void {
    const preventScroll = options?.preventScroll === true;
    if (typeof origFocus === "function") {
      Reflect.apply(origFocus, this, [preventScroll ? { preventScroll: true } : undefined]);
    }
  });

  const user = userEvent.setup();
  render(<MobileHeaderAndDrawerHarness />);

  await user.click(screen.getByTestId("mobile-drawer-trigger"));
  const drawer = await screen.findByTestId("mobile-drawer-content");
  const finishEscapeClose = attachDeferredCloseAnimation(drawer);

  await user.keyboard("{Escape}");
  await finishEscapeClose();
  await waitFor(() => {
    expect(document.activeElement?.getAttribute("data-testid")).toBe("mobile-drawer-trigger");
  });

  await user.click(screen.getByTestId("mobile-drawer-trigger"));
  const drawerForSwitch = await screen.findByTestId("mobile-drawer-content");
  const finishSwitchClose = attachDeferredCloseAnimation(drawerForSwitch);
  await user.click(screen.getByTestId("agent-open-m1:t2"));
  await finishSwitchClose();
  await waitFor(() => {
    expect(document.activeElement?.getAttribute("data-testid")).toBe("mobile-drawer-trigger");
  });

  await user.click(screen.getByTestId("mobile-drawer-trigger"));
  const drawerForBackdrop = await screen.findByTestId("mobile-drawer-content");
  const finishBackdropClose = attachDeferredCloseAnimation(drawerForBackdrop);
  const backdrop = document.querySelector<HTMLElement>('[data-slot="drawer-backdrop"]');
  expect(backdrop).not.toBeNull();
  await user.click(backdrop ?? document.body);
  await finishBackdropClose();
  await waitFor(() => {
    expect(document.activeElement?.getAttribute("data-testid")).toBe("mobile-drawer-trigger");
  });
});

it("does not steal focus from composer textarea focused during drawer exit animation", async () => {
  const user = userEvent.setup();
  render(<MobileHeaderAndDrawerHarness />);

  await user.click(screen.getByTestId("mobile-drawer-trigger"));
  const drawer = await screen.findByTestId("mobile-drawer-content");
  const finishCloseAnimation = attachDeferredCloseAnimation(drawer);

  await user.click(screen.getByTestId("agent-open-m1:t2"));
  await user.click(screen.getByTestId("composer-textarea"));
  expect(document.activeElement?.getAttribute("data-testid")).toBe("composer-textarea");

  await finishCloseAnimation();
  await waitFor(() => {
    expect(drawer.isConnected).toBe(false);
  });
  expect(document.activeElement?.getAttribute("data-testid")).toBe("composer-textarea");
});

it("resolves finalFocus decision across unclaimed, open-overlay, external-focus, and missing-trigger states", () => {
  expect(resolveMobileDrawerFinalFocus(undefined)).toBe(false);
  expect(resolveMobileDrawerFinalFocus(document)).toBe(false);

  const trigger = document.createElement("button");
  trigger.setAttribute("data-testid", "mobile-drawer-trigger");
  const drawerPopup = document.createElement("div");
  drawerPopup.setAttribute("data-testid", "mobile-drawer-content");
  drawerPopup.setAttribute("role", "dialog");
  drawerPopup.setAttribute("data-closed", "");
  const drawerInnerBtn = document.createElement("button");
  drawerPopup.appendChild(drawerInnerBtn);
  const externalBtn = document.createElement("button");
  document.body.append(trigger, drawerPopup, externalBtn);

  drawerInnerBtn.focus();
  expect(resolveMobileDrawerFinalFocus(document)).toBe(trigger);

  drawerInnerBtn.blur();
  expect(resolveMobileDrawerFinalFocus(document)).toBe(trigger);

  const openMenu = document.createElement("div");
  openMenu.setAttribute("role", "menu");
  openMenu.setAttribute("data-open", "");
  document.body.appendChild(openMenu);
  expect(resolveMobileDrawerFinalFocus(document)).toBe(false);

  openMenu.setAttribute("data-closed", "");
  expect(resolveMobileDrawerFinalFocus(document)).toBe(trigger);

  externalBtn.focus();
  expect(resolveMobileDrawerFinalFocus(document)).toBe(false);
});

it("prefers a connected visible preferred target for finalFocus while respecting overlay and focus-claim guards", () => {
  const bottomBar = document.createElement("div");
  bottomBar.className = "board-phone-bar";
  const litNavBtn = document.createElement("button");
  litNavBtn.setAttribute("aria-pressed", "true");
  bottomBar.appendChild(litNavBtn);

  const alertBtn = document.createElement("button");
  alertBtn.setAttribute("data-testid", "page-alert-summary-open");

  const drawerPopup = document.createElement("div");
  drawerPopup.setAttribute("data-testid", "mobile-drawer-content");
  drawerPopup.setAttribute("role", "dialog");
  drawerPopup.setAttribute("data-closed", "");
  const drawerInnerBtn = document.createElement("button");
  drawerPopup.appendChild(drawerInnerBtn);

  const externalBtn = document.createElement("button");
  document.body.append(bottomBar, alertBtn, drawerPopup, externalBtn);

  drawerInnerBtn.focus();
  expect(resolveMobileDrawerFinalFocus(document, alertBtn)).toBe(alertBtn);
  expect(resolveMobileDrawerFinalFocus(document, null)).toBe(litNavBtn);

  // 触发按钮被隐藏或已移出 DOM 时，回退到默认顺序
  alertBtn.hidden = true;
  expect(resolveMobileDrawerFinalFocus(document, alertBtn)).toBe(litNavBtn);
  alertBtn.hidden = false;
  alertBtn.remove();
  expect(resolveMobileDrawerFinalFocus(document, alertBtn)).toBe(litNavBtn);
  document.body.appendChild(alertBtn);

  // 焦点已被别处抢占或外面还有弹层时，不抢回焦点
  externalBtn.focus();
  expect(resolveMobileDrawerFinalFocus(document, alertBtn)).toBe(false);
  drawerInnerBtn.focus();
  const openMenu = document.createElement("div");
  openMenu.setAttribute("role", "menu");
  openMenu.setAttribute("data-open", "");
  document.body.appendChild(openMenu);
  expect(resolveMobileDrawerFinalFocus(document, alertBtn)).toBe(false);
});

function AlertTriggeredDrawerHarness(): ReactElement {
  const [open, setOpen] = useState<boolean>(false);
  const finalFocusElementRef = useRef<HTMLElement | null>(null);
  return (
    <div>
      <button
        type="button"
        data-testid="page-alert-summary-open"
        onClick={(event) => {
          finalFocusElementRef.current = event.currentTarget;
          setOpen(true);
        }}
      >
        3 个 AI 等你
      </button>
      <div className="board-phone-bar">
        <button
          type="button"
          aria-pressed="true"
          data-testid="issues-open-button"
          onClick={() => {
            finalFocusElementRef.current = null;
            setOpen(true);
          }}
        >
          工单
        </button>
      </div>
      <BoardListDrawer
        open={open}
        onOpenChange={setOpen}
        locale="zh-CN"
        waitingAgentCount={3}
        isDisconnected={false}
        activeEntry="issues"
        finalFocusElementRef={finalFocusElementRef}
        onOpenConversations={() => undefined}
        onOpenDevices={() => undefined}
        onOpenIssues={() => undefined}
        onOpenCi={() => undefined}
        onOpenQuota={() => undefined}
        onToggleLocale={() => undefined}
      >
        <button type="button" data-testid="drawer-item">
          item
        </button>
      </BoardListDrawer>
    </div>
  );
}

it("returns focus to the alert button only when opened by it, on both Escape and backdrop dismiss", async () => {
  const origFocus: unknown = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "focus")?.value;
  vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function focusWithOptions(
    this: HTMLElement,
    options?: FocusOptions,
  ): void {
    const preventScroll = options?.preventScroll === true;
    if (typeof origFocus === "function") {
      Reflect.apply(origFocus, this, [preventScroll ? { preventScroll: true } : undefined]);
    }
  });

  const user = userEvent.setup();
  render(<AlertTriggeredDrawerHarness />);
  const alertBtn = screen.getByTestId("page-alert-summary-open");
  const issuesBtn = screen.getByTestId("issues-open-button");

  await user.click(alertBtn);
  await screen.findByTestId("mobile-drawer-content");
  await user.keyboard("{Escape}");
  await waitFor(() => {
    expect(document.activeElement).toBe(alertBtn);
  });

  await user.click(alertBtn);
  await screen.findByTestId("mobile-drawer-content");
  const backdrop = document.querySelector<HTMLElement>('[data-slot="drawer-backdrop"]');
  expect(backdrop).not.toBeNull();
  await user.click(backdrop ?? document.body);
  await waitFor(() => {
    expect(document.activeElement).toBe(alertBtn);
  });

  // 其他入口打开时，焦点归还仍沿用底栏高亮按钮
  await user.click(issuesBtn);
  await screen.findByTestId("mobile-drawer-content");
  await user.keyboard("{Escape}");
  await waitFor(() => {
    expect(document.activeElement).toBe(issuesBtn);
  });
});

it("allows Base UI left-swipe dismissal directly from the scrollable drawer list body", async () => {
  const user = userEvent.setup();
  render(<MobileHeaderAndDrawerHarness />);

  await user.click(screen.getByTestId("mobile-drawer-trigger"));
  const drawer = await screen.findByTestId("mobile-drawer-content");
  expect(drawer.querySelector("[data-base-ui-swipe-ignore]")).toBeNull();

  const listItem = screen.getByTestId("agent-open-m1:t2");
  Object.defineProperty(drawer, "offsetWidth", { configurable: true, value: 300 });
  vi.spyOn(document, "elementFromPoint").mockReturnValue(listItem);

  const fireTouch = (type: "touchstart" | "touchmove" | "touchend", x: number, timeMs: number): void => {
    const pt = new Touch({ identifier: 1, target: listItem, clientX: x, clientY: 320 });
    const ev = new TouchEvent(type, {
      bubbles: true,
      cancelable: true,
      touches: type === "touchend" ? [] : [pt],
      changedTouches: [pt],
    });
    Object.defineProperty(ev, "timeStamp", { configurable: true, value: timeMs });
    listItem.dispatchEvent(ev);
  };

  act(() => {
    fireTouch("touchstart", 220, 1_000);
    fireTouch("touchmove", 180, 1_020);
    fireTouch("touchmove", 24, 1_060);
    fireTouch("touchend", 24, 1_080);
  });

  await waitFor(() => {
    expect(drawer.hasAttribute("data-closed") || !drawer.isConnected).toBe(true);
  });
});
