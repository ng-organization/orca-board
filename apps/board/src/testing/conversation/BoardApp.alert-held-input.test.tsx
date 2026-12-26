// @vitest-environment happy-dom
import { act, createEvent, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  COPYWRITER_AGENT,
  OLD_BROKEN_BLOCK_ID,
  OLD_SESSION_ID,
  PUBLISHER_AGENT,
  mountAlertReturnScene,
  resetAlertReturnScene,
  type ReturnSceneHandle,
  type UnreadableConversations,
} from "./alert-return-to-conversation-test-fixture.tsx";

const DRAFT = "nihao";
const PAST_HELD_DELAY_MS = 400;

resetAlertReturnScene();
afterEach(() => {
  vi.useRealTimers();
});

type TerminalView =
  | "menu"
  | "unreadable"
  | "unreadable_then_menu"
  | "unreadable_old_session"
  | "all_unreadable_old_session"
  | "empty_then_menu"
  | "loading_then_menu"
  | "old_session_broken_block";

const UNREADABLE_BY_VIEW: Record<TerminalView, UnreadableConversations> = {
  menu: "none",
  unreadable: "all",
  unreadable_then_menu: "all",
  unreadable_old_session: "old_session",
  all_unreadable_old_session: "all",
  empty_then_menu: "current_empty",
  loading_then_menu: "current_loading",
  old_session_broken_block: "current_and_old_block",
};

const OPENED_FROM_MENU: ReadonlySet<TerminalView> = new Set([
  "menu",
  "unreadable_then_menu",
  "empty_then_menu",
  "loading_then_menu",
]);
const VIEWING_OLD_SESSION: ReadonlySet<TerminalView> = new Set([
  "unreadable_old_session",
  "all_unreadable_old_session",
  "old_session_broken_block",
]);

interface HalfTypedScene {
  readonly proxy: HTMLTextAreaElement;
  readonly received: () => readonly string[];
}

async function typeHalfInTerminal(
  device: ReturnSceneHandle["device"],
  agent: typeof PUBLISHER_AGENT,
  view: TerminalView = "menu",
): Promise<HalfTypedScene> {
  const scene = await mountAlertReturnScene({ device, questions: [], unreadable: UNREADABLE_BY_VIEW[view] });
  await scene.openAgent(agent);
  if (OPENED_FROM_MENU.has(view)) await scene.openSurface("terminal");
  if (VIEWING_OLD_SESSION.has(view)) {
    await scene.press(await screen.findByTestId("conversation-menu-trigger"));
    await scene.press(await screen.findByTestId("conversation-menu-sessions"));
    await scene.press(await screen.findByTestId(`session-item-${OLD_SESSION_ID}`));
    await screen.findByTestId("conversation-subpage-back");
  }
  if (view === "old_session_broken_block") {
    const brokenBlock = await screen.findByTestId(`block-unreadable-${OLD_BROKEN_BLOCK_ID}`);
    await scene.press(within(brokenBlock).getByRole("button"));
  }
  await screen.findByTestId("terminal-input-proxy");
  const proxy = screen.getByTestId("terminal-input-proxy");
  if (!(proxy instanceof HTMLTextAreaElement)) throw new Error("expected textarea terminal-input-proxy");
  vi.useFakeTimers();
  act(() => {
    proxy.focus();
  });
  fireEvent.compositionStart(proxy);
  proxy.value = DRAFT;
  fireEvent.input(proxy);
  return { proxy, received: () => scene.sentScreenInputs.map((item) => item.data) };
}

function finishComposition(proxy: HTMLTextAreaElement): void {
  act(() => {
    proxy.blur();
  });
  const ended = createEvent.compositionEnd(proxy);
  Object.defineProperty(ended, "data", { value: DRAFT });
  fireEvent(proxy, ended);
}

function tapSystemAlert(agentId: string, focus: "waiting" | "error" | "new_reply"): void {
  navigator.serviceWorker.dispatchEvent(
    new MessageEvent("message", { data: { type: "orca:navigate-alert", agentId, focus, questionId: null } }),
  );
}

async function waitPastHeldDelay(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(PAST_HELD_DELAY_MS);
  });
}

async function leaveSlowly(startLeaving: () => void): Promise<void> {
  await act(async () => {
    startLeaving();
    await vi.advanceTimersByTimeAsync(PAST_HELD_DELAY_MS);
    expect(screen.queryByTestId("terminal-input-proxy"), "这时画面还没切走").not.toBeNull();
  });
  await waitPastHeldDelay();
  expect(screen.queryByTestId("terminal-input-proxy"), "最后切走了").toBeNull();
}

it.each([
  { label: "有新回复", focus: "new_reply", view: "menu" },
  { label: "出错", focus: "error", view: "menu" },
  { label: "等你，但对话读不出来、整页就是终端画面", focus: "waiting", view: "unreadable" },
  { label: "等你，对话读不出来、又从菜单打开过终端画面", focus: "waiting", view: "unreadable_then_menu" },
  { label: "等你，当前对话和正看着的旧会话都读不出来", focus: "waiting", view: "all_unreadable_old_session" },
] as const)(
  "正开着这个 AI 的终端，点它自己的提醒（$label）：画面不离开，扣住的字照旧送到、只送一次",
  async ({ focus, view }) => {
    const { proxy, received } = await typeHalfInTerminal("iphone_standalone", PUBLISHER_AGENT, view);
    finishComposition(proxy);

    act(() => {
      tapSystemAlert(PUBLISHER_AGENT.id, focus);
    });
    await waitPastHeldDelay();
    await waitPastHeldDelay();

    expect(screen.getByTestId("terminal-input-proxy"), "还在同一个终端画面").toBe(proxy);
    expect(received()).toEqual([DRAFT]);
  },
);

it.each([
  { label: "有新回复", focus: "new_reply", view: "menu" },
  { label: "等你，当前对话和正看着的旧会话都读不出来", focus: "waiting", view: "all_unreadable_old_session" },
] as const)("正开着这个 AI 的终端，还没拼完就点它自己的提醒（$label）：拼到一半的字还在，拼完照旧送到", async ({ focus, view }) => {
  const { proxy, received } = await typeHalfInTerminal("iphone_standalone", PUBLISHER_AGENT, view);

  act(() => {
    tapSystemAlert(PUBLISHER_AGENT.id, focus);
  });
  expect(proxy.value).toBe(DRAFT);
  finishComposition(proxy);
  await waitPastHeldDelay();

  expect(received()).toEqual([DRAFT]);
});

it.each([
  { label: "它自己在等你", agent: PUBLISHER_AGENT, focus: "waiting", view: "menu" },
  { label: "它自己在等你，正看着读不出来的旧会话", agent: PUBLISHER_AGENT, focus: "waiting", view: "unreadable_old_session" },
  { label: "它自己在等你，对话还是空的", agent: PUBLISHER_AGENT, focus: "waiting", view: "empty_then_menu" },
  { label: "它自己在等你，对话还没读回来", agent: PUBLISHER_AGENT, focus: "waiting", view: "loading_then_menu" },
  { label: "别的 AI 有新回复", agent: COPYWRITER_AGENT, focus: "new_reply", view: "menu" },
] as const)("点系统提醒离开终端（$label），切走拖过时限也不送半截字", async ({ agent, focus, view }) => {
  const { proxy, received } = await typeHalfInTerminal("iphone_standalone", PUBLISHER_AGENT, view);
  finishComposition(proxy);

  await leaveSlowly(() => {
    tapSystemAlert(agent.id, focus);
  });

  expect(received()).toEqual([]);
});

it("点系统提醒离开终端，画面切走之前输入法才报拼完：半截字不许又被捡回来送出去", async () => {
  const { proxy, received } = await typeHalfInTerminal("iphone_standalone", PUBLISHER_AGENT);

  await leaveSlowly(() => {
    tapSystemAlert(COPYWRITER_AGENT.id, "new_reply");
    finishComposition(proxy);
  });

  expect(received()).toEqual([]);
});

it("点系统提醒离开终端，画面切走之前输入法把字当普通输入上屏、再报拼完：一个字也不送", async () => {
  const { proxy, received } = await typeHalfInTerminal("iphone_standalone", PUBLISHER_AGENT);

  await leaveSlowly(() => {
    tapSystemAlert(COPYWRITER_AGENT.id, "new_reply");
    proxy.value = DRAFT;
    fireEvent(proxy, new InputEvent("input", { bubbles: true, inputType: "insertText", data: DRAFT }));
    finishComposition(proxy);
  });

  expect(received()).toEqual([]);
});

function endCompositionOnClear(proxy: HTMLTextAreaElement): void {
  const native = Object.getOwnPropertyDescriptor(proxy, "value") ?? Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  if (native === undefined) throw new Error("expected textarea value descriptor");
  Object.defineProperty(proxy, "value", {
    configurable: true,
    get: () => String(native.get?.call(proxy)),
    set: (next: string) => {
      const clearsDraft = next === "" && proxy.value === DRAFT;
      native.set?.call(proxy, next);
      if (clearsDraft) fireEvent.compositionEnd(proxy);
    },
  });
}

it("点系统提醒离开终端，清空输入框当场冒出一次空的拼完，随后字又当普通输入上屏：一个字也不送", async () => {
  const { proxy, received } = await typeHalfInTerminal("iphone_standalone", PUBLISHER_AGENT);
  const compositionEnds = vi.fn();
  proxy.addEventListener("compositionend", compositionEnds);
  endCompositionOnClear(proxy);

  await leaveSlowly(() => {
    tapSystemAlert(COPYWRITER_AGENT.id, "new_reply");
    expect(compositionEnds, "清空当场就报拼完").toHaveBeenCalledTimes(1);
    proxy.value = DRAFT;
    fireEvent(proxy, new InputEvent("input", { bubbles: true, inputType: "insertText", data: DRAFT }));
  });

  expect(received()).toEqual([]);
});

it("点页面顶上别的 AI 的提醒：当场离开终端，半截字不送", async () => {
  const { proxy, received } = await typeHalfInTerminal("desktop", COPYWRITER_AGENT);
  finishComposition(proxy);

  fireEvent.click(screen.getByTestId("page-alert-summary-open"));
  expect(screen.queryByTestId("terminal-input-proxy"), "点下去当场就切走").toBeNull();
  await waitPastHeldDelay();

  expect(received()).toEqual([]);
});

it("在左栏点正开着的这个 AI：画面不离开终端，扣住的字照旧送到", async () => {
  const { proxy, received } = await typeHalfInTerminal("desktop", PUBLISHER_AGENT);
  finishComposition(proxy);

  fireEvent.click(within(screen.getByTestId("sidebar-project-list")).getByTestId(`agent-open-${PUBLISHER_AGENT.id}`));
  await waitPastHeldDelay();

  expect(screen.getByTestId("terminal-input-proxy"), "还在同一个终端画面").toBe(proxy);
  expect(received()).toEqual([DRAFT]);
});

it("看旧会话时从坏掉的那一块打开终端、当前对话读不出来，点它自己的「等你」慢慢切走：原来那个输入框没了，半截字就不送", async () => {
  const { proxy, received } = await typeHalfInTerminal("iphone_standalone", PUBLISHER_AGENT, "old_session_broken_block");
  finishComposition(proxy);

  await act(async () => {
    tapSystemAlert(PUBLISHER_AGENT.id, "waiting");
    await vi.advanceTimersByTimeAsync(PAST_HELD_DELAY_MS);
  });
  await waitPastHeldDelay();

  const stillSameInput = screen.queryByTestId("terminal-input-proxy") === proxy;
  expect(received()).toEqual(stillSameInput ? [DRAFT] : []);
});
