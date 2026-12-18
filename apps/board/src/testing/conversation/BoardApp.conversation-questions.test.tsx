// @vitest-environment happy-dom
import {
  ListQuestionsOutputSchema,
  Segment5BoardEventSchema,
  type ConversationEvent,
  type PendingQuestion,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createMemoryStorage } from "./board-conversation-test-fixture.ts";
import {
  ReconnectableBoardStream,
  createFakeSeg5Fetch,
  type FakeSeg5ServerState,
} from "./board-questions-test-fixture.ts";

function makeTwoAgentsSnapshot(): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "snapshot",
    seq: 1,
    serverTime: "2026-12-07T10:10:00.000Z",
    reason: "initial",
    projects: [
      {
        kind: "remote_repo",
        id: "repo:1111111111111111",
        machineCode: null,
        name: "alpha-web",
        agents: [
          {
            id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
            projectId: "repo:1111111111111111", name: "claude-alpha", parentTerminalId: null,
            roleLabel: null, groupLabel: null, provider: "claude_code", status: "waiting",
            waitingKind: "approval", statusSince: "2026-12-07T10:00:00.000Z", activity: "Run alpha", turnSeq: 1,
          },
          {
            id: "m1:t2", terminalId: "m1:t2", machineCode: "m1", machineLabel: null,
            projectId: "repo:1111111111111111", name: "claude-beta", parentTerminalId: null,
            roleLabel: null, groupLabel: null, provider: "claude_code", status: "waiting",
            waitingKind: "approval", statusSince: "2026-12-07T10:01:00.000Z", activity: "Run beta", turnSeq: 1,
          },
        ],
      },
    ],
  });
}

function makeTwoApprovalQuestions(): PendingQuestion[] {
  return ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-07T10:10:00.000Z",
    totalCount: 2,
    questions: [
      {
        id: "q:alpha111111", questionNumber: 1, source: "hook", answerableOnBoard: true,
        kind: "approval", agentId: "m1:t1", agentName: "claude-alpha", provider: "claude_code",
        machineCode: "m1", machineLabel: "workbox", projectId: "repo:1111111111111111",
        projectName: "alpha-web", isWorkerRole: false, askedAt: "2026-12-07T10:00:00.000Z",
        approval: { toolName: "Bash", summary: "Alpha task", command: "pnpm alpha", inputPreview: null, suggestions: [] },
      },
      {
        id: "q:beta222222", questionNumber: 2, source: "hook", answerableOnBoard: true,
        kind: "approval", agentId: "m1:t2", agentName: "claude-beta", provider: "claude_code",
        machineCode: "m1", machineLabel: "workbox", projectId: "repo:1111111111111111",
        projectName: "alpha-web", isWorkerRole: false, askedAt: "2026-12-07T10:01:00.000Z",
        approval: { toolName: "Bash", summary: "Beta task", command: "pnpm beta", inputPreview: null, suggestions: [] },
      },
    ],
    groups: [],
  }).questions.slice();
}

function setupTwoAgentsBoard(state: FakeSeg5ServerState): void {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-board-device");
  const reconnectStream = new ReconnectableBoardStream();
  const convStream = new QueueStream<ConversationEvent>();
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: createFakeSeg5Fetch(state),
  });
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  render(
    <BoardApp
      apiBundle={apiBundle}
      eventStreamAdapter={reconnectStream.createAdapter()}
      conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      now={() => Date.parse("2026-12-07T10:10:00.000Z")}
      locationHistory={{
        location: { pathname: "/", search: "", hash: "" },
        history: { replaceState: () => undefined },
      }}
    />,
  );
  reconnectStream.streams[0]?.push(makeTwoAgentsSnapshot());
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

it("scopes failure feedback per AI, keeps it when another AI succeeds, and hides success feedback in conversation", async () => {
  const user = userEvent.setup();
  const state: FakeSeg5ServerState = {
    questions: makeTwoApprovalQuestions(),
    listCalls: 0,
    answerCalls: [],
  };
  setupTwoAgentsBoard(state);

  const projectList = await screen.findByTestId("sidebar-project-list");
  const toggle = (await within(projectList).findByTestId("project-row-repo:1111111111111111")).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await user.click(within(projectList).getByTestId("agent-open-m1:t1"));
  await screen.findByTestId("question-allow-once-q:alpha111111");

  state.questions = state.questions.filter((q) => q.id !== "q:alpha111111");
  state.nextAnswerError = {
    status: 409,
    code: "QUESTION_ALREADY_RESOLVED",
    data: { params: { questionId: "q:alpha111111", status: "cancelled" }, retryable: false, aiHint: "refresh_questions" },
  };
  await user.click(screen.getByTestId("question-allow-once-q:alpha111111"));
  await waitFor(() => {
    expect(screen.getByTestId("questions-feedback-banner").textContent).toContain("已被撤回");
  });

  const sidebar = screen.getByTestId("sidebar-project-list");
  await user.click(within(sidebar).getByTestId("agent-open-m1:t2"));
  await screen.findByTestId("question-allow-once-q:beta222222");
  expect(screen.queryByTestId("questions-feedback-banner")).toBeNull();

  await user.click(screen.getByTestId("question-allow-once-q:beta222222"));
  await waitFor(() => {
    expect(screen.queryByTestId("approval-dock-q:beta222222")).toBeNull();
  });
  expect(screen.getByTestId("approval-decision-q:beta222222").textContent).toContain("已批准：");
  expect(screen.getByTestId("approval-decision-q:beta222222").textContent).toContain("pnpm beta");
  expect(screen.queryByTestId("conversation-questions")).toBeNull();
  expect(screen.queryByTestId("questions-feedback-banner")).toBeNull();

  await user.click(within(sidebar).getByTestId("agent-open-m1:t1"));
  await waitFor(() => {
    expect(screen.getByTestId("questions-feedback-banner").textContent).toContain("已被撤回");
  });
  await user.click(screen.getByTestId("questions-feedback-dismiss"));
  expect(screen.queryByTestId("questions-feedback-banner")).toBeNull();
});
