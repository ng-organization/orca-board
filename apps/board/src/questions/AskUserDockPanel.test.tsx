// @vitest-environment happy-dom
import {
  ListQuestionsOutputSchema,
  Segment5BoardEventSchema,
  type ConversationEvent,
  type PendingQuestion,
  type Segment5BoardEvent,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { BoardApp } from "../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../pairing/shell/auth.ts";
import { createBoardApiClient } from "../shared/api/api-client.ts";
import type { TerminalScreenStreamAdapter } from "../terminals/screen/terminal-screen-stream.ts";
import { QueueStream, createMemoryStorage, encodeUtf8Base64 } from "../testing/conversation/board-conversation-test-fixture.ts";
import {
  ReconnectableBoardStream,
  advancePastDockCardSwapGuard,
  createFakeSeg5Fetch,
  resetDockCardSwapGuardClock,
  type FakeSeg5ServerState,
} from "../testing/conversation/board-questions-test-fixture.ts";
import { AskUserDockPanel } from "./AskUserDockPanel.tsx";

function makeU9Snapshot(t1Status: "waiting" | "working" = "waiting", seq = 1): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "snapshot", seq, serverTime: "2026-12-10T10:10:00.000Z", reason: seq === 1 ? "initial" : "resync",
    projects: [{
      kind: "remote_repo", id: "repo:1111111111111111", machineCode: null, name: "orca-board",
      agents: [
        {
          id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
          projectId: "repo:1111111111111111", name: "组内负责人", parentTerminalId: null,
          roleLabel: "负责人", groupLabel: null, provider: "claude_code", status: t1Status,
          waitingKind: t1Status === "waiting" ? "answer" : null,
          statusSince: "2026-12-10T10:00:00.000Z", activity: "Ask refresh strategy", turnSeq: 1,
        },
        {
          id: "m1:t2", terminalId: "m1:t2", machineCode: "m1", machineLabel: null,
          projectId: "repo:1111111111111111", name: "手动助手", parentTerminalId: null,
          roleLabel: null, groupLabel: null, provider: "claude_code", status: "waiting",
          waitingKind: "answer", statusSince: "2026-12-10T10:01:00.000Z", activity: "Manual ask", turnSeq: 1,
        },
      ],
    }],
  });
}

function makeAskQuestions(): PendingQuestion[] {
  return ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-10T10:10:00.000Z", totalCount: 3, groups: [],
    questions: [
      {
        id: "q:ask_t1_two", questionNumber: 1, source: "hook", answerableOnBoard: true, kind: "ask_user",
        agentId: "m1:t1", agentName: "组内负责人", provider: "claude_code", machineCode: "m1", machineLabel: null,
        projectId: "repo:1111111111111111", projectName: "orca-board", isWorkerRole: false, askedAt: "2026-12-10T10:00:00.000Z",
        askUser: {
          items: [
            { question: "工单页默认怎么刷新？", multiSelect: false, allowFreeText: true, options: [{ label: "进页面拉一次", recommended: true, description: "省流量" }, { label: "每 60 秒自动拉" }] },
            { question: "CI 异常亮点的条件？", multiSelect: true, allowFreeText: true, options: [{ label: "主分支失败", recommended: true }, { label: "机器掉线" }] },
          ],
        },
      },
      {
        id: "q:ask_t1_single", questionNumber: 2, source: "hook", answerableOnBoard: true, kind: "ask_user",
        agentId: "m1:t1", agentName: "组内负责人", provider: "claude_code", machineCode: "m1", machineLabel: null,
        projectId: "repo:1111111111111111", projectName: "orca-board", isWorkerRole: false, askedAt: "2026-12-10T10:02:00.000Z",
        askUser: { items: [{ question: "缓存清理策略？", multiSelect: false, allowFreeText: true, options: [{ label: "只清过期索引", recommended: true }, { label: "清空全部" }] }] },
      },
      {
        id: "q:obs_t2_ask", questionNumber: 3, source: "observed", answerableOnBoard: false, kind: "ask_user",
        agentId: "m1:t2", agentName: "手动助手", provider: "claude_code", machineCode: "m1", machineLabel: null,
        projectId: "repo:1111111111111111", projectName: "orca-board", isWorkerRole: false, askedAt: "2026-12-10T10:03:00.000Z",
        observedFallbackScreen: "Select check to skip:\n> 1. None",
        askUser: { items: [{ question: "发布前跳过哪项检查？", multiSelect: false, allowFreeText: true, options: [{ label: "不跳过", recommended: true }, { label: "跳过产物校验" }] }] },
      },
    ],
  }).questions.slice();
}

function renderU9Board(state: FakeSeg5ServerState, initialLocale: "zh-CN" | "en" = "zh-CN") {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-board-device");
  const reconnectStream = new ReconnectableBoardStream();
  const convStream = new QueueStream<ConversationEvent>();
  const screenStream = new QueueStream<TerminalScreenStreamEvent>();
  const base = { baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: createFakeSeg5Fetch(state) };
  const convAdapter: ConversationStreamAdapter = { subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) };
  const screenAdapter: TerminalScreenStreamAdapter = { watchScreen: (...args) => Promise.resolve(screenStream.toIterable(args[1].signal)) };
  render(
    <BoardApp
      apiBundle={createBoardApiClient(base)}
      eventStreamAdapter={reconnectStream.createAdapter()} conversationStreamAdapter={convAdapter}
      terminalScreenStreamAdapter={screenAdapter} credentialStore={credentialStore}
      initialLocale={initialLocale} now={() => Date.parse("2026-12-10T10:10:00.000Z")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  reconnectStream.streams[0]?.push(makeU9Snapshot());
  return { reconnectStream, screenStream };
}

async function openProjectAndAgent(user: ReturnType<typeof userEvent.setup>, agentId: string): Promise<void> {
  const sidebar = await screen.findByTestId("sidebar-project-list");
  const toggle = (await within(sidebar).findByTestId("project-row-repo:1111111111111111")).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await user.click(within(sidebar).getByTestId(`agent-open-${agentId}`));
}

afterEach(() => {
  cleanup();
  resetDockCardSwapGuardClock();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

it("navigates two-step ask_user dock, preserves drafts on Previous, advances to queued single-select free-text question, and restores composer", async () => {
  const user = userEvent.setup();
  const state: FakeSeg5ServerState = { questions: makeAskQuestions(), listCalls: 0, answerCalls: [] };
  const { reconnectStream } = renderU9Board(state);

  await openProjectAndAgent(user, "m1:t1");
  const firstDock = await screen.findByTestId("ask-user-dock-q:ask_t1_two");
  expect(screen.queryByTestId("composer-textarea")).toBeNull();
  expect(screen.queryByTestId("composer-lock-banner")).toBeNull();
  expect(screen.queryByTestId("conversation-questions")).toBeNull();
  expect(within(firstDock).getByText("第 1 题 / 共 2 题")).toBeTruthy();
  expect(within(firstDock).getByText("推荐")).toBeTruthy();
  expect(within(firstDock).getByText("省流量")).toBeTruthy();

  const nextBtn = within(firstDock).getByTestId("question-next-ask-q:ask_t1_two");
  expect(nextBtn.hasAttribute("disabled")).toBe(true);
  await user.click(within(firstDock).getByText("每 60 秒自动拉"));
  expect(nextBtn.hasAttribute("disabled")).toBe(false);
  await user.click(nextBtn);

  expect(within(firstDock).getByText("第 2 题 / 共 2 题")).toBeTruthy();
  expect(within(firstDock).getByText("可多选")).toBeTruthy();
  await user.click(within(firstDock).getByTestId("question-prev-ask-q:ask_t1_two"));
  expect(within(firstDock).getByTestId("ask-option-q:ask_t1_two-0-1").getAttribute("data-selected")).toBe("true");
  await user.click(within(firstDock).getByTestId("question-next-ask-q:ask_t1_two"));

  await user.click(within(firstDock).getByText("主分支失败"));
  await user.click(within(firstDock).getByText("机器掉线"));
  await user.click(within(firstDock).getByText("主分支失败"));
  await user.type(within(firstDock).getByTestId("ask-freetext-q:ask_t1_two-1"), "发布超时");
  await user.click(within(firstDock).getByTestId("question-submit-ask-q:ask_t1_two"));

  const secondDock = await screen.findByTestId("ask-user-dock-q:ask_t1_single");
  expect(within(secondDock).queryByText("第 1 题 / 共 1 题")).toBeNull();
  await advancePastDockCardSwapGuard();
  await user.click(within(secondDock).getByText("只清过期索引"));
  await user.type(within(secondDock).getByTestId("ask-freetext-q:ask_t1_single-0"), "只保留三天");
  expect(within(secondDock).getByTestId("ask-option-q:ask_t1_single-0-0").getAttribute("data-selected")).toBe("false");
  await user.click(within(secondDock).getByTestId("question-submit-ask-q:ask_t1_single"));

  await waitFor(() => {
    expect(state.answerCalls).toEqual([
      {
        questionId: "q:ask_t1_two",
        body: { answer: { kind: "ask_user", answers: [{ question: "工单页默认怎么刷新？", selectedLabels: ["每 60 秒自动拉"] }, { question: "CI 异常亮点的条件？", selectedLabels: ["机器掉线"], freeText: "发布超时" }] } },
      },
      {
        questionId: "q:ask_t1_single",
        body: { answer: { kind: "ask_user", answers: [{ question: "缓存清理策略？", selectedLabels: [], freeText: "只保留三天" }] } },
      },
    ]);
  });
  expect(await screen.findByTestId("composer-lock-banner")).toBeTruthy();
  reconnectStream.streams[0]?.push(makeU9Snapshot("working", 2));
  await screen.findByTestId("composer-textarea");
});

it("renders read-only options, terminal notice, and opens read-only terminal screen for manual AI ask_user", async () => {
  const user = userEvent.setup();
  const state: FakeSeg5ServerState = { questions: makeAskQuestions(), listCalls: 0, answerCalls: [] };
  const { screenStream } = renderU9Board(state, "en");

  await openProjectAndAgent(user, "m1:t2");
  const manualDock = await screen.findByTestId("ask-user-dock-q:obs_t2_ask");
  expect(within(manualDock).queryByText("Question 1 of 1")).toBeNull();
  expect(within(manualDock).getByText("Recommended")).toBeTruthy();
  expect(within(manualDock).getByTestId("question-fallback-screen").textContent).toContain("Select check to skip");
  const notice = within(manualDock).getByTestId("question-observed-notice-q:obs_t2_ask").textContent;
  expect(notice, "提问卡叫人去终端回答").toMatch(/answer.*terminal/iu);
  expect(notice, "提问卡不是批准卡").not.toMatch(/approve|deny/iu);
  expect(within(manualDock).queryByRole("textbox")).toBeNull();
  expect(within(manualDock).queryByTestId("question-submit-ask-q:obs_t2_ask")).toBeNull();

  await user.click(within(manualDock).getByTestId("ask-view-terminal-button"));
  screenStream.push({ kind: "init", cols: 80, rows: 24 });
  screenStream.push({ kind: "output", data: encodeUtf8Base64("MANUAL_ASK_SCREEN\r\n") });
  await waitFor(() => { expect(screen.getByTestId("terminal-live-screen").textContent).toContain("MANUAL_ASK_SCREEN"); });
  expect(state.answerCalls).toEqual([]);
});

function makeMultiManualAskQuestions(): PendingQuestion[] {
  return ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-10T10:10:00.000Z", totalCount: 1, groups: [],
    questions: [{
      id: "q:obs_t2_multi", questionNumber: 1, source: "observed", answerableOnBoard: false,
      kind: "ask_user", agentId: "m1:t2", agentName: "手动助手", provider: "claude_code",
      machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111", projectName: "orca-board",
      isWorkerRole: false, askedAt: "2026-12-10T10:00:00.000Z", observedFallbackScreen: "Select strategy:\n> 1. Safe",
      askUser: {
        items: [
          { question: "默认策略选哪个？", multiSelect: false, allowFreeText: true, options: [{ label: "保守策略", recommended: true, description: "先验证" }, { label: "激进策略" }] },
          { question: "要提醒哪些渠道？", multiSelect: true, allowFreeText: false, options: [{ label: "飞书告警", recommended: true }, { label: "邮件日报" }] },
        ],
      },
    }],
  }).questions.slice();
}

it("renders all questions and options read-only in a scrollable region for multi-item manual AI ask_user without next/submit buttons", async () => {
  const user = userEvent.setup();
  const state: FakeSeg5ServerState = { questions: makeMultiManualAskQuestions(), listCalls: 0, answerCalls: [] };
  const { screenStream } = renderU9Board(state, "zh-CN");

  await openProjectAndAgent(user, "m1:t2");
  const manualDock = await screen.findByTestId("ask-user-dock-q:obs_t2_multi");
  for (const text of ["第 1 题 / 共 2 题", "第 2 题 / 共 2 题", "可多选", "默认策略选哪个？", "保守策略", "先验证", "激进策略", "要提醒哪些渠道？", "飞书告警", "邮件日报"]) {
    expect(within(manualDock).getByText(text)).toBeTruthy();
  }
  expect(within(manualDock).getAllByText("推荐")).toHaveLength(2);
  expect(within(manualDock).queryByRole("textbox")).toBeNull();
  expect(within(manualDock).queryByRole("radio")).toBeNull();
  expect(within(manualDock).queryByRole("checkbox")).toBeNull();
  expect(within(manualDock).queryByRole("button", { name: /^(?:提交(?:回答)?|下一题|上一题)$/u })).toBeNull();
  const notice = within(manualDock).getByTestId("question-observed-notice-q:obs_t2_multi").textContent;
  expect(notice, "提问卡叫人去终端回答").toMatch(/终端.*回答/u);
  expect(notice, "提问卡不是批准卡").not.toMatch(/批准|拒绝/u);

  await user.click(within(manualDock).getByTestId("ask-view-terminal-button"));
  screenStream.push({ kind: "init", cols: 80, rows: 24 });
  screenStream.push({ kind: "output", data: encodeUtf8Base64("MANUAL_MULTI_ASK\r\n") });
  await waitFor(() => { expect(screen.getByTestId("terminal-live-screen").textContent).toContain("MANUAL_MULTI_ASK"); });
  expect(state.answerCalls).toEqual([]);
});

it("#654 U18: keeps long-option list shrinkable (min-h-0) and scrolls focused Other input into view on visualViewport resize", () => {
  const vvTarget = new EventTarget();
  const prevVv = window.visualViewport;
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: Object.assign(vvTarget, { width: 390, height: 520, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1, onresize: null, onscroll: null }),
  });
  try {
    const longQuestion = ListQuestionsOutputSchema.parse({
      serverTime: "2026-12-10T10:10:00.000Z", totalCount: 1, groups: [],
      questions: [{
        id: "q:long_opts", questionNumber: 1, source: "hook", answerableOnBoard: true, kind: "ask_user",
        agentId: "m1:t1", agentName: "组内负责人", provider: "claude_code", machineCode: "m1", machineLabel: null,
        projectId: "repo:1111111111111111", projectName: "orca-board", isWorkerRole: false, askedAt: "2026-12-10T10:00:00.000Z",
        askUser: {
          items: [{
            question: "选择部署方案？", multiSelect: false, allowFreeText: true,
            options: [0, 1, 2, 3, 4, 5].map((i) => ({ label: `方案 ${String(i + 1)}`, description: `详细说明条目 ${String(i + 1)}` })),
          }],
        },
      }],
    }).questions[0];
    if (longQuestion?.askUser === undefined) throw new Error("missing long question");

    render(
      <AskUserDockPanel
        locale="zh-CN" question={longQuestion} detail={longQuestion.askUser} isSubmitting={false}
        quotes={[]} onRemoveQuote={() => undefined} onSubmitAnswer={() => undefined} onOpenTerminal={() => undefined}
      />,
    );
    const otherInput = screen.getByTestId("ask-freetext-q:long_opts-0");
    const otherRow = otherInput.closest("label");
    const listContainer = otherRow?.parentElement ?? null;
    if (!(otherRow instanceof HTMLElement) || !(listContainer instanceof HTMLElement)) throw new Error("missing option row or list");
    expect(listContainer.className).toContain("min-h-0");
    expect(listContainer.className).toContain("overflow-y-auto");

    let containerHeight = 360;
    Object.defineProperty(listContainer, "clientHeight", { configurable: true, get: () => containerHeight });
    Object.defineProperty(listContainer, "scrollHeight", { configurable: true, value: 360 });
    listContainer.scrollTop = 0;
    listContainer.getBoundingClientRect = () => new DOMRect(0, 260, 358, containerHeight);
    otherRow.getBoundingClientRect = () => new DOMRect(0, 440 - listContainer.scrollTop, 358, 40);

    otherInput.focus();
    expect(listContainer.scrollTop).toBe(0);

    containerHeight = 120;
    act(() => { vvTarget.dispatchEvent(new Event("resize")); });
    expect(listContainer.scrollTop).toBe(100);
  } finally {
    Object.defineProperty(window, "visualViewport", { configurable: true, value: prevVv });
  }
});

it("#764: renders clickable options without free-text Other input plus terminal button for answerable observed ask_user and shows mismatch alert", async () => {
  const user = userEvent.setup();
  const questions = makeAskQuestions().map((q) =>
    q.id === "q:obs_t2_ask" ? { ...q, observedFallbackScreen: undefined, answerableOnBoard: true } : q,
  );
  const state: FakeSeg5ServerState = {
    questions,
    listCalls: 0,
    answerCalls: [],
    nextAnswerError: {
      status: 409,
      code: "OBSERVED_SCREEN_MISMATCH",
      data: {
        params: { questionId: "q:obs_t2_ask", reason: "question_mismatch" },
        retryable: false,
        aiHint: "answer_in_terminal",
      },
    },
  };
  renderU9Board(state, "zh-CN");

  await openProjectAndAgent(user, "m1:t2");
  const manualDock = await screen.findByTestId("ask-user-dock-q:obs_t2_ask");
  expect(within(manualDock).queryByTestId("question-observed-notice-q:obs_t2_ask")).toBeNull();
  expect(within(manualDock).queryByRole("textbox")).toBeNull();
  expect(within(manualDock).getByTestId("ask-view-terminal-button")).toBeTruthy();

  const submitBtn = within(manualDock).getByTestId("question-submit-ask-q:obs_t2_ask");
  expect(submitBtn.hasAttribute("disabled")).toBe(true);
  await user.click(within(manualDock).getByText("跳过产物校验"));
  expect(submitBtn.hasAttribute("disabled")).toBe(false);
  await user.click(submitBtn);

  const alertBanner = await screen.findByRole("alert");
  expect(alertBanner.textContent).toContain("终端画面上的问题与当前卡片不一致");
  expect(screen.getByTestId("ask-user-dock-q:obs_t2_ask")).toBeTruthy();
  expect(within(manualDock).getByTestId("ask-view-terminal-button")).toBeTruthy();
});

