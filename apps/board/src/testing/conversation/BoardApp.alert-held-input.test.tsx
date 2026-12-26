// @vitest-environment happy-dom
// 终端画面里打到一半的字，遇上点提醒：真的离开这个终端，切得再慢也不送进去；
// 点的是正开着的这个 AI 自己的「有新回复」「出错」，画面没离开终端，字照旧送到、只送一次。
import { act, createEvent, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  COPYWRITER_AGENT,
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

/** 终端画面是怎么来的：从菜单打开、对话读不出来整页退成、退成以后又从菜单打开、看着一段读不出来的旧会话。 */
type TerminalView = "menu" | "unreadable" | "unreadable_then_menu" | "unreadable_old_session";

const UNREADABLE_BY_VIEW: Record<TerminalView, UnreadableConversations> = {
  menu: "none",
  unreadable: "all",
  unreadable_then_menu: "all",
  unreadable_old_session: "old_session",
};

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
  if (view === "menu" || view === "unreadable_then_menu") await scene.openSurface("terminal");
  if (view === "unreadable_old_session") {
    await scene.press(await screen.findByTestId("conversation-menu-trigger"));
    await scene.press(await screen.findByTestId("conversation-menu-sessions"));
    await scene.press(await screen.findByTestId(`session-item-${OLD_SESSION_ID}`));
    await screen.findByTestId("conversation-subpage-back");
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

/** 先失焦、输入法再报拼完：字从这一刻起扣着。 */
function finishComposition(proxy: HTMLTextAreaElement): void {
  act(() => {
    proxy.blur();
  });
  const ended = createEvent.compositionEnd(proxy);
  // happy-dom drops `data` from the event init.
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

/** act 没收尾之前 React 不换画面，用它把切走拖到扣字的时限以后。 */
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

it("正开着这个 AI 的终端，还没拼完就点它自己的「有新回复」提醒：拼到一半的字还在，拼完照旧送到", async () => {
  const { proxy, received } = await typeHalfInTerminal("iphone_standalone", PUBLISHER_AGENT);

  act(() => {
    tapSystemAlert(PUBLISHER_AGENT.id, "new_reply");
  });
  expect(proxy.value).toBe(DRAFT);
  finishComposition(proxy);
  await waitPastHeldDelay();

  expect(received()).toEqual([DRAFT]);
});

it.each([
  { label: "它自己在等你", agent: PUBLISHER_AGENT, focus: "waiting", view: "menu" },
  { label: "它自己在等你，正看着读不出来的旧会话", agent: PUBLISHER_AGENT, focus: "waiting", view: "unreadable_old_session" },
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
    // 真 WebKit 里，拼到一半清空输入框以后，上屏的字是 isComposing=false 的 insertText。
    proxy.value = DRAFT;
    fireEvent(proxy, new InputEvent("input", { bubbles: true, inputType: "insertText", data: DRAFT }));
    finishComposition(proxy);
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
