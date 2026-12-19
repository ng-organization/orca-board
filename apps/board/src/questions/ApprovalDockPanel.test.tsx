// @vitest-environment happy-dom
import {
  ListQuestionsOutputSchema,
  Segment5BoardEventSchema,
  parseJson,
  type ConversationEvent,
  type PendingQuestion,
  type Segment5BoardEvent,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { BoardApp } from "../BoardApp.tsx";
import { createOwnerSendClient } from "../conversation/composer/owner-send-client.ts";
import type { ConversationStreamAdapter } from "../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../pairing/shell/auth.ts";
import { createBoardApiClient } from "../shared/api/api-client.ts";
import type { TerminalScreenStreamAdapter } from "../terminals/screen/terminal-screen-stream.ts";
import {
  QueueStream,
  createMemoryStorage,
  encodeUtf8Base64,
} from "../testing/conversation/board-conversation-test-fixture.ts";
import {
  ReconnectableBoardStream,
  createFakeSeg5Fetch,
  type FakeSeg5ServerState,
} from "../testing/conversation/board-questions-test-fixture.ts";

interface U8HarnessState extends FakeSeg5ServerState {
  readonly sentMessages: Array<{ readonly agentId: string; readonly text: string }>;
  failQuestionsList: boolean;
}

function makeSnapshot(t1Status: "waiting" | "working" = "waiting", seq = 1): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "snapshot",
    seq,
    serverTime: "2026-12-10T10:10:00.000Z",
    reason: seq === 1 ? "initial" : "resync",
    projects: [
      {
        kind: "remote_repo",
        id: "repo:1111111111111111",
        machineCode: null,
        name: "orca-board",
        agents: [
          {
            id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
            projectId: "repo:1111111111111111", name: "样式工人", parentTerminalId: null,
            roleLabel: "工人", groupLabel: null, provider: "claude_code", status: t1Status,
            waitingKind: t1Status === "waiting" ? "approval" : null,
            statusSince: "2026-12-10T10:00:00.000Z", activity: "Run pnpm test", turnSeq: 1,
          },
          {
            id: "m1:t2", terminalId: "m1:t2", machineCode: "m1", machineLabel: null,
            projectId: "repo:1111111111111111", name: "手动助手", parentTerminalId: null,
            roleLabel: null, groupLabel: null, provider: "agy", status: "waiting",
            waitingKind: "approval", statusSince: "2026-12-10T10:01:00.000Z", activity: "Manual step", turnSeq: 1,
          },
        ],
      },
    ],
  });
}

function makeApprovalQuestions(): PendingQuestion[] {
  return ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-10T10:10:00.000Z",
    totalCount: 2,
    questions: [
      {
        id: "q:hook_t1_01", questionNumber: 1, source: "hook", answerableOnBoard: true,
        kind: "approval", agentId: "m1:t1", agentName: "样式工人", provider: "claude_code",
        machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111",
        projectName: "orca-board", isWorkerRole: false, askedAt: "2026-12-10T10:00:00.000Z",
        approval: { toolName: "Bash", summary: "准备运行测试套件。", command: "pnpm test", inputPreview: null, suggestions: [] },
      },
      {
        id: "q:obs_t2_01", questionNumber: 2, source: "observed", answerableOnBoard: false,
        kind: "approval", agentId: "m1:t2", agentName: "手动助手", provider: "agy",
        machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111",
        projectName: "orca-board", isWorkerRole: false, askedAt: "2026-12-10T10:01:00.000Z",
        approval: {
          toolName: "Bash", summary: null, command: "pnpm run release:dry-run", inputPreview: null,
          suggestions: [{
            index: 0, label: "以后都允许发布演练", destination: "session",
            payload: { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "pnpm run release:dry-run" }], behavior: "allow", destination: "session" },
          }],
        },
      },
    ],
    groups: [],
  }).questions.slice();
}

function createU8Fetch(state: U8HarnessState): typeof globalThis.fetch {
  const seg5Fetch = createFakeSeg5Fetch(state);
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(req.url).pathname);
    if (req.method === "GET" && path === "/api/questions" && state.failQuestionsList) {
      return new Response(
        JSON.stringify({ defined: false, status: 500, code: "INTERNAL_SERVER_ERROR", message: "boom" }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    }
    const msgMatch = /^\/api\/agents\/([^/]+)\/messages$/u.exec(path);
    if (req.method === "POST" && msgMatch !== null) {
      const agentId = msgMatch[1] ?? "";
      const body = parseJson(await req.text(), z.looseObject({ text: z.string() }));
      state.sentMessages.push({ agentId, text: body.text });
      return new Response(
        JSON.stringify({ messageId: "msg:001122334455", agentId, deliveryState: "delivered", sentAt: "2026-12-10T10:11:00.000Z", imageCount: 0 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return seg5Fetch(req);
  };
}

function renderU8Board(state: U8HarnessState) {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-board-device");
  const reconnectStream = new ReconnectableBoardStream();
  const convStream = new QueueStream<ConversationEvent>();
  const screenStream = new QueueStream<TerminalScreenStreamEvent>();
  const base = { baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: createU8Fetch(state) };
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  const screenAdapter: TerminalScreenStreamAdapter = {
    watchScreen: (...args) => Promise.resolve(screenStream.toIterable(args[1].signal)),
  };
  render(
    <BoardApp
      apiBundle={createBoardApiClient(base)}
      ownerSendClient={createOwnerSendClient(base)}
      eventStreamAdapter={reconnectStream.createAdapter()}
      conversationStreamAdapter={convAdapter}
      terminalScreenStreamAdapter={screenAdapter}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      now={() => Date.parse("2026-12-10T10:10:00.000Z")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  reconnectStream.streams[0]?.push(makeSnapshot());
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
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

it("unlocks composer immediately after deny even while agent status is still waiting/approval and resets placeholder on send", async () => {
  const user = userEvent.setup();
  const state: U8HarnessState = {
    questions: makeApprovalQuestions(), listCalls: 0, answerCalls: [], sentMessages: [], failQuestionsList: false,
  };
  const { reconnectStream } = renderU8Board(state);

  await openProjectAndAgent(user, "m1:t1");
  await screen.findByTestId("approval-dock-q:hook_t1_01");
  expect(screen.queryByTestId("composer-textarea")).toBeNull();
  expect(screen.queryByTestId("composer-lock-banner")).toBeNull();

  await user.click(screen.getByTestId("question-deny-q:hook_t1_01"));
  const textarea = await screen.findByTestId("composer-textarea");
  expect(textarea.hasAttribute("disabled")).toBe(false);
  expect(screen.queryByTestId("composer-lock-banner")).toBeNull();
  expect(textarea.getAttribute("placeholder")).toBe("告诉它该怎么做…");
  expect(screen.getByTestId("approval-decision-q:hook_t1_01").textContent).toContain("已拒绝：");
  expect(screen.getByTestId("approval-decision-q:hook_t1_01").textContent).toContain("pnpm test");

  await user.type(textarea, "改跑单测文件");
  await user.click(screen.getByTestId("composer-send-button"));
  await waitFor(() => {
    expect(state.sentMessages).toEqual([{ agentId: "m1:t1", text: "改跑单测文件" }]);
  });
  expect(screen.getByTestId("composer-lock-banner")).toBeTruthy();
  expect(screen.queryByTestId("composer-textarea")).toBeNull();

  reconnectStream.streams[0]?.push(makeSnapshot("working", 2));
  expect((await screen.findByTestId("composer-textarea")).getAttribute("placeholder")).toBe("给 样式工人 发话…");
});

it("resets post-deny placeholder when switching to another AI and opens terminal screen from manual AI approval dock", async () => {
  const user = userEvent.setup();
  const state: U8HarnessState = {
    questions: makeApprovalQuestions(), listCalls: 0, answerCalls: [], sentMessages: [], failQuestionsList: false,
  };
  const { reconnectStream, screenStream } = renderU8Board(state);

  await openProjectAndAgent(user, "m1:t1");
  await user.click(await screen.findByTestId("question-deny-q:hook_t1_01"));
  expect((await screen.findByTestId("composer-textarea")).getAttribute("placeholder")).toBe("告诉它该怎么做…");

  await openProjectAndAgent(user, "m1:t2");
  const manualDock = await screen.findByTestId("approval-dock-q:obs_t2_01");
  expect(within(manualDock).getByText("这个 AI 不是用 orca run 起的，请回终端答")).toBeTruthy();
  expect(within(manualDock).getByText("pnpm run release:dry-run")).toBeTruthy();
  expect(within(manualDock).getByText(/以后都允许发布演练/u)).toBeTruthy();
  expect(within(manualDock).queryByTestId("question-allow-once-q:obs_t2_01")).toBeNull();
  expect(within(manualDock).queryByTestId("question-deny-q:obs_t2_01")).toBeNull();

  await user.click(within(manualDock).getByTestId("approval-view-terminal-button"));
  screenStream.push({ kind: "init", cols: 80, rows: 24 });
  screenStream.push({ kind: "output", data: encodeUtf8Base64("MANUAL_LIVE_OUTPUT\r\n") });
  await waitFor(() => {
    expect(screen.getByTestId("terminal-live-screen").textContent).toContain("MANUAL_LIVE_OUTPUT");
  });

  await openProjectAndAgent(user, "m1:t1");
  expect(await screen.findByTestId("composer-lock-banner")).toBeTruthy();
  expect(screen.queryByTestId("composer-textarea")).toBeNull();
  reconnectStream.streams[0]?.push(makeSnapshot("working", 2));
  const backTextarea = await screen.findByTestId("composer-textarea");
  expect(backTextarea.getAttribute("placeholder")).not.toBe("告诉它该怎么做…");
  expect(screen.getByTestId("approval-decision-q:hook_t1_01").textContent).toContain("已拒绝：");
});

it("lets owner dismiss questions-error-banner via 知道了 button", async () => {
  const user = userEvent.setup();
  const state: U8HarnessState = {
    questions: [], listCalls: 0, answerCalls: [], sentMessages: [], failQuestionsList: true,
  };
  renderU8Board(state);

  await openProjectAndAgent(user, "m1:t1");
  await screen.findByTestId("questions-error-banner");
  await user.click(screen.getByTestId("questions-error-dismiss"));
  expect(screen.queryByTestId("questions-error-banner")).toBeNull();
});

it("#764: renders clickable allow/deny buttons + terminal fallback button for answerable observed approval and displays mismatch reason on failure", async () => {
  const user = userEvent.setup();
  const questions = makeApprovalQuestions().map((q) =>
    q.id === "q:obs_t2_01" ? { ...q, answerableOnBoard: true } : q,
  );
  const state: U8HarnessState = {
    questions,
    listCalls: 0,
    answerCalls: [],
    sentMessages: [],
    failQuestionsList: false,
    nextAnswerError: {
      status: 409,
      code: "OBSERVED_SCREEN_MISMATCH",
      data: {
        params: { questionId: "q:obs_t2_01", reason: "command_mismatch" },
        retryable: false,
        aiHint: "answer_in_terminal",
      },
    },
  };
  renderU8Board(state);

  await openProjectAndAgent(user, "m1:t2");
  const manualDock = await screen.findByTestId("approval-dock-q:obs_t2_01");
  expect(within(manualDock).queryByText("这个 AI 不是用 orca run 起的，请回终端答")).toBeNull();
  const allowBtn = within(manualDock).getByTestId("question-allow-once-q:obs_t2_01");
  expect(within(manualDock).getByTestId("question-deny-q:obs_t2_01")).toBeTruthy();
  expect(within(manualDock).getByTestId("approval-view-terminal-button")).toBeTruthy();

  await user.click(allowBtn);
  const alertBanner = await screen.findByRole("alert");
  expect(alertBanner.textContent).toContain("终端画面上的待批准命令与当前卡片不一致");
  expect(screen.getByTestId("approval-dock-q:obs_t2_01")).toBeTruthy();
  expect(within(manualDock).getByTestId("approval-view-terminal-button")).toBeTruthy();
});

