// @vitest-environment happy-dom
// 看板正开着某个 AI 的终端画面、旧会话或会话列表时，点它「等你回答」「等你批准」的提醒：
// 一律退出子界面、回到当前对话并停在提醒指定的问题卡上；问题已经答过或找不到则回到当前对话最新处且不报错；
// 终端画面里输入法打了一半还没上屏的字，不会因为切走而送给后台；电脑鼠标操作不退步。
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect, it } from "vitest";
import {
  COPYWRITER_AGENT,
  CURRENT_LATEST_TEXT,
  PUBLISHER_AGENT,
  makeDockQuestion,
  mountAlertReturnScene,
  resetAlertReturnScene,
  type SubSurface,
} from "./alert-return-to-conversation-test-fixture.tsx";

resetAlertReturnScene();

const EARLIER_APPROVAL_ID = "q:earlierperm01";
const ALERTED_ASK_ID = "q:alertedask002";
const EARLIER_ASK_ID = "q:earlierask001";
const ALERTED_APPROVAL_ID = "q:alertedperm02";
const STALE_QUESTION_ID = "q:resolved00001";

const ASK_TITLE = "这批内容今晚发，还是等明早 9:00 再发？";
const APPROVAL_COMMAND = "pnpm run publish:xiaohongshu -- --batch week-topics";

const EARLIER_APPROVAL = makeDockQuestion({
  id: EARLIER_APPROVAL_ID,
  agent: PUBLISHER_AGENT,
  minute: 1,
  kind: "approval",
  title: "检查草稿目录",
  command: "ls -la drafts",
});

const ALERTED_ASK = makeDockQuestion({
  id: ALERTED_ASK_ID,
  agent: PUBLISHER_AGENT,
  minute: 3,
  kind: "ask_user",
  title: ASK_TITLE,
  optionA: "今晚就发",
  optionB: "明早 9:00 发",
});

const EARLIER_ASK = makeDockQuestion({
  id: EARLIER_ASK_ID,
  agent: PUBLISHER_AGENT,
  minute: 1,
  kind: "ask_user",
  title: "封面先用横版还是竖版？",
  optionA: "横版",
  optionB: "竖版",
});

const ALERTED_APPROVAL = makeDockQuestion({
  id: ALERTED_APPROVAL_ID,
  agent: PUBLISHER_AGENT,
  minute: 3,
  kind: "approval",
  title: "发布到小红书",
  command: APPROVAL_COMMAND,
});

const SUB_SURFACES: readonly { readonly label: string; readonly surface: SubSurface }[] = [
  { label: "终端画面", surface: "terminal" },
  { label: "旧会话", surface: "old_session" },
  { label: "会话列表", surface: "session_list" },
];

function expectReturnedToCurrentConversation(): HTMLElement {
  expect(screen.queryByTestId("terminal-screen-view"), "退出了终端画面").toBeNull();
  expect(screen.queryByTestId("sessions-drawer"), "退出了会话列表").toBeNull();
  expect(screen.queryByTestId("back-to-current-session-button"), "退出了旧会话").toBeNull();
  const view = screen.getByTestId("conversation-view");
  expect(view.textContent, "当前对话最新消息可见").toContain(CURRENT_LATEST_TEXT);
  return view;
}

async function waitReturnedToAlertedApproval(): Promise<void> {
  await waitFor(() => {
    const view = expectReturnedToCurrentConversation();
    const dock = within(view).getByTestId(`approval-dock-${ALERTED_APPROVAL_ID}`);
    expect(dock.closest("[hidden]"), "底部批准栏没有被隐藏").toBeNull();
    expect(dock.textContent).toContain(APPROVAL_COMMAND);
  });
}

it.each(SUB_SURFACES)(
  "手机 390×844 触屏（等你回答，$label）：点提醒后退出$label、回到当前对话并停在提醒说的那个问题上",
  async ({ surface }) => {
    const scene = await mountAlertReturnScene({
      device: "iphone_standalone",
      questions: [EARLIER_APPROVAL, ALERTED_ASK],
    });
    await scene.openAgent(PUBLISHER_AGENT);
    await scene.openSurface(surface);

    await scene.tapAlertViaMessage(ALERTED_ASK_ID);

    await waitFor(() => {
      const view = expectReturnedToCurrentConversation();
      const dock = within(view).getByTestId(`ask-user-dock-${ALERTED_ASK_ID}`);
      expect(dock.closest("[hidden]"), "底部问题栏没有被隐藏").toBeNull();
      expect(dock.textContent).toContain(ASK_TITLE);
    });
    expect(screen.queryByTestId(`approval-dock-${EARLIER_APPROVAL_ID}`), "没有停在更早的另一个问题上").toBeNull();
  },
);

it.each(SUB_SURFACES)(
  "手机 390×844 触屏（等你批准，$label）：点提醒后退出$label、回到当前对话并停在要批准的那个问题上",
  async ({ surface }) => {
    const scene = await mountAlertReturnScene({
      device: "iphone_standalone",
      questions: [EARLIER_ASK, ALERTED_APPROVAL],
    });
    await scene.openAgent(PUBLISHER_AGENT);
    await scene.openSurface(surface);

    await scene.tapAlertViaMessage(ALERTED_APPROVAL_ID);

    await waitReturnedToAlertedApproval();
    expect(screen.queryByTestId(`ask-user-dock-${EARLIER_ASK_ID}`), "没有停在更早的另一个问题上").toBeNull();
  },
);

it("手机 390×844 触屏（冻结唤醒 Cache Storage 取回）：正开着终端画面时点「等你批准」提醒回前台，照样切回当前对话停在那个问题上", async () => {
  const scene = await mountAlertReturnScene({
    device: "iphone_standalone",
    questions: [EARLIER_ASK, ALERTED_APPROVAL],
    dropPostMessage: true,
  });
  await scene.openAgent(PUBLISHER_AGENT);
  await scene.openSurface("terminal");

  await scene.tapAlertViaPickup(ALERTED_APPROVAL_ID);

  await waitReturnedToAlertedApproval();
  expect(screen.queryByTestId(`ask-user-dock-${EARLIER_ASK_ID}`)).toBeNull();
});

it.each(SUB_SURFACES)(
  "手机 390×844 触屏（问题已答过或找不到，$label）：点旧提醒后退出$label、回到当前对话最新处且页面不出报错",
  async ({ surface }) => {
    const scene = await mountAlertReturnScene({
      device: "iphone_standalone",
      questions: [],
    });
    await scene.openAgent(PUBLISHER_AGENT);
    await scene.openSurface(surface);

    await scene.tapAlertViaMessage(STALE_QUESTION_ID);

    await waitFor(() => {
      expectReturnedToCurrentConversation();
    });
    expect(screen.queryAllByTestId(/^(?:ask-user-dock-|approval-dock-)/u), "没有问题卡片").toEqual([]);
    expect(screen.queryAllByRole("alert"), "页面上不出报错提示").toEqual([]);
  },
);

it("手机 390×844 触屏（终端画面打了一半的字）：输入法拼到一半还没上屏时点提醒切回当前对话，半截字不会发给后台", async () => {
  const scene = await mountAlertReturnScene({
    device: "iphone_standalone",
    questions: [EARLIER_APPROVAL, ALERTED_ASK],
  });
  await scene.openAgent(PUBLISHER_AGENT);
  await scene.openSurface("terminal");

  const liveScreen = screen.getByTestId("terminal-live-screen");
  await scene.press(liveScreen);
  const proxy = screen.getByTestId("terminal-input-proxy");
  if (!(proxy instanceof HTMLTextAreaElement)) throw new Error("expected textarea terminal-input-proxy");

  proxy.value = "ok";
  fireEvent.input(proxy);
  await waitFor(() => {
    expect(scene.sentScreenInputs.map((item) => item.data)).toEqual(["ok"]);
  });

  const baselineCount = scene.sentScreenInputs.length;
  fireEvent.compositionStart(proxy);
  proxy.value = "nihao";
  fireEvent.input(proxy);
  expect(scene.sentScreenInputs).toHaveLength(baselineCount);

  await scene.tapAlertViaMessage(ALERTED_ASK_ID);

  await waitFor(() => {
    const view = expectReturnedToCurrentConversation();
    expect(within(view).getByTestId(`ask-user-dock-${ALERTED_ASK_ID}`).textContent).toContain(ASK_TITLE);
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(scene.sentScreenInputs.slice(baselineCount), "切走后后台没收到终端输入").toEqual([]);
  expect(scene.sentMessages, "切走后后台也没收到发话请求").toEqual([]);
});

it("电脑 1280×800 鼠标：开着同一个 AI 的终端画面时收到「等你批准」提醒，切回当前对话停在那个问题上", async () => {
  const scene = await mountAlertReturnScene({
    device: "desktop",
    questions: [EARLIER_ASK, ALERTED_APPROVAL],
  });
  await scene.openAgent(PUBLISHER_AGENT);
  await scene.openSurface("terminal");

  await scene.tapAlertViaMessage(ALERTED_APPROVAL_ID);

  await waitReturnedToAlertedApproval();
  expect(screen.queryByTestId(`ask-user-dock-${EARLIER_ASK_ID}`)).toBeNull();
});

it("电脑 1280×800 鼠标（不退步）：正看着别的 AI 时收到「等你回答」提醒，左栏和右边对话区都切到那个 AI 并停在那个问题上", async () => {
  const scene = await mountAlertReturnScene({
    device: "desktop",
    questions: [EARLIER_APPROVAL, ALERTED_ASK],
  });
  await scene.openAgent(COPYWRITER_AGENT);

  await scene.tapAlertViaMessage(ALERTED_ASK_ID, PUBLISHER_AGENT);

  await waitFor(() => {
    const view = expectReturnedToCurrentConversation();
    expect(view.textContent).toContain(PUBLISHER_AGENT.name);
    expect(within(view).getByTestId(`ask-user-dock-${ALERTED_ASK_ID}`).textContent).toContain(ASK_TITLE);
  });
  const sidebar = screen.getByTestId("sidebar-project-list");
  expect(within(sidebar).getByTestId(`agent-row-${PUBLISHER_AGENT.id}`).getAttribute("aria-selected")).toBe("true");
  expect(screen.queryByTestId(`approval-dock-${EARLIER_APPROVAL_ID}`)).toBeNull();
});
