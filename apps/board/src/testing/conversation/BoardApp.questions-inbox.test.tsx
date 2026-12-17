// @vitest-environment happy-dom
import type { ConversationEvent } from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import { QueueStream, createMemoryStorage } from "./board-conversation-test-fixture.ts";
import {
  ReconnectableBoardStream,
  XSS_COMMAND_PAYLOAD,
  createFakeSeg5Fetch,
  makeDefaultSeg5Questions,
  makeSeg5BoardSnapshot,
  type FakeSeg5ServerState,
} from "./board-questions-test-fixture.ts";

function setupSeg5Board(state: FakeSeg5ServerState) {
  const storage = createMemoryStorage();
  const credentialStore = createBrowserCredentialStore(storage);
  credentialStore.write("tok-board-device");
  const reconnectStream = new ReconnectableBoardStream();
  const convStream = new QueueStream<ConversationEvent>();
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: createFakeSeg5Fetch(state),
  });
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) =>
      Promise.resolve(convStream.toIterable(args[1].signal)),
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
  reconnectStream.streams[0]?.push(makeSeg5BoardSnapshot());
  return { reconnectStream, storage };
}

async function openSidebarAgent(
  user: ReturnType<typeof userEvent.setup>,
  projectId: string,
  agentId: string,
): Promise<void> {
  const sidebar = screen.getByTestId("sidebar-project-list");
  const toggle = within(sidebar).getByTestId(`project-row-${projectId}`).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await user.click(within(sidebar).getByTestId(`agent-open-${agentId}`));
}

afterEach(() => {
  cleanup();
});

it("renders inline conversation questions, prevents approve-all, renders XSS payloads as text, and answers batch ask_user", async () => {
  const user = userEvent.setup();
  const state: FakeSeg5ServerState = {
    questions: makeDefaultSeg5Questions(),
    listCalls: 0,
    answerCalls: [],
  };
  const { storage } = setupSeg5Board(state);

  await user.click(within(await screen.findByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t1"));
  const approvalCard = await screen.findByTestId("question-card-q:approval111111");

  expect(screen.queryByText(/全部批准|Approve all/iu)).toBeNull();

  const commandEl = within(approvalCard).getByTestId("question-command-text");
  expect(commandEl.textContent).toBe(XSS_COMMAND_PAYLOAD);
  expect(commandEl.querySelector("script")).toBeNull();
  expect(commandEl.querySelector("img")).toBeNull();

  expect(screen.getByTestId("question-worker-note-q:approval111111").textContent).toContain("本次会话");
  expect(screen.queryByTestId("question-login-notice-q:login_machine_m2")).toBeNull();

  const askSubmit = screen.getByTestId("question-submit-ask-q:askuser222222");
  expect(askSubmit.hasAttribute("disabled")).toBe(true);

  await user.click(screen.getByTestId("ask-option-q:askuser222222-0-0"));
  expect(askSubmit.hasAttribute("disabled")).toBe(true);

  await user.click(screen.getByTestId("ask-option-q:askuser222222-1-0"));
  await user.type(screen.getByTestId("ask-freetext-q:askuser222222-1"), "FreeBSD");
  expect(askSubmit.hasAttribute("disabled")).toBe(false);

  await user.click(askSubmit);
  await waitFor(() => {
    expect(state.answerCalls).toHaveLength(1);
  });
  expect(state.answerCalls[0]).toEqual({
    questionId: "q:askuser222222",
    body: {
      answer: {
        kind: "ask_user",
        answers: [
          { question: "Choose output format", selectedLabels: ["JSON"] },
          { question: "Choose platforms", selectedLabels: ["Linux"], freeText: "FreeBSD" },
        ],
      },
    },
  });
  expect(storage.getItem("orca-board.questions")).toBeNull();

  await openSidebarAgent(user, "repo:2222222222222222", "m1:t2");
  expect((await screen.findByTestId("question-observed-notice-q:obs_m1_t2")).textContent).toContain("回到对应终端");
  expect(screen.getByTestId("question-fallback-screen").textContent).toBe("Prompt: Allow?");
  expect(screen.queryByTestId("question-allow-once-q:obs_m1_t2")).toBeNull();
  expect(screen.queryByTestId("question-login-notice-q:login_machine_m2")).toBeNull();

  await openSidebarAgent(user, "local:m2:3333333333333333", "m2:t3");
  expect((await screen.findByTestId("question-login-notice-q:login_machine_m2")).textContent).toContain("gpu-box");
  expect(within(screen.getByTestId("question-card-q:login_machine_m2")).queryAllByRole("button")).toEqual([]);

  await user.click(screen.getByTestId("locale-toggle"));
  expect(screen.getByText("Log in on machine")).toBeTruthy();
  expect(screen.getByTestId("question-login-notice-q:login_machine_m2").textContent).toContain("gpu-box");

  await user.click(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t2"));
  expect(screen.getByText("Answer in terminal")).toBeTruthy();
});

it("blocks duplicate clicks on the same question while submission is in flight", async () => {
  const user = userEvent.setup();
  const answerGate = Promise.withResolvers<undefined>();
  const state: FakeSeg5ServerState = {
    questions: makeDefaultSeg5Questions().slice(0, 1),
    listCalls: 0,
    answerCalls: [],
    holdNextAnswer: async () => {
      await answerGate.promise;
    },
  };
  setupSeg5Board(state);

  await user.click(within(await screen.findByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t1"));
  const allowBtn = await screen.findByTestId("question-allow-once-q:approval111111");

  await user.click(allowBtn);
  await user.click(allowBtn);
  expect(allowBtn.hasAttribute("disabled")).toBe(true);
  expect(state.answerCalls).toHaveLength(1);

  answerGate.resolve(undefined);
  await waitFor(() => {
    expect(screen.queryByTestId("question-card-q:approval111111")).toBeNull();
    expect(screen.queryByTestId("conversation-questions")).toBeNull();
  });
  expect(state.answerCalls).toHaveLength(1);
});

it("handles withdrawn 409/404 and 403 board-device errors gracefully and refreshes list", async () => {
  const user = userEvent.setup();
  const state: FakeSeg5ServerState = {
    questions: makeDefaultSeg5Questions().slice(0, 2),
    listCalls: 0,
    answerCalls: [],
    nextAnswerError: {
      status: 403,
      code: "BOARD_DEVICE_CREDENTIAL_REQUIRED",
      data: { params: { procedure: "questions.answer" }, retryable: false, aiHint: "use_paired_board_device" },
    },
  };
  setupSeg5Board(state);

  await user.click(within(await screen.findByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t1"));
  await screen.findByTestId("question-allow-once-q:approval111111");

  await user.click(screen.getByTestId("question-allow-once-q:approval111111"));
  await waitFor(() => {
    expect(screen.getByTestId("questions-feedback-banner").textContent).toContain("orca open");
  });

  state.questions = state.questions.slice(1);
  state.nextAnswerError = {
    status: 409,
    code: "QUESTION_ALREADY_RESOLVED",
    data: {
      params: { questionId: "q:approval111111", status: "cancelled" },
      retryable: false,
      aiHint: "refresh_questions",
    },
  };
  await user.click(screen.getByTestId("question-allow-once-q:approval111111"));
  await waitFor(() => {
    expect(screen.getByTestId("questions-feedback-banner").textContent).toContain("已被撤回");
  });
  expect(screen.queryByTestId("question-card-q:approval111111")).toBeNull();
});

it("resyncs pending questions list on incremental SSE reconnect without snapshot and locks composer in conversation", async () => {
  const user = userEvent.setup();
  const initialQuestions = makeDefaultSeg5Questions();
  const state: FakeSeg5ServerState = {
    questions: initialQuestions.slice(0, 1),
    listCalls: 0,
    answerCalls: [],
  };
  const { reconnectStream } = setupSeg5Board(state);

  await waitFor(() => {
    expect(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t1")).toBeTruthy();
  });
  await user.click(within(screen.getByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t1"));
  await screen.findByTestId("composer-lock-banner");
  expect(screen.queryByTestId("composer-go-questions-button")).toBeNull();
  await screen.findByTestId("question-card-q:approval111111");

  state.questions = initialQuestions.slice(1, 2);
  reconnectStream.streams[0]?.close();

  await waitFor(() => {
    expect(reconnectStream.subscribeCount).toBeGreaterThanOrEqual(2);
  });
  expect(reconnectStream.calls[1]).toEqual({
    input: { afterSeq: 1 },
    lastEventId: "1",
  });

  await waitFor(() => {
    expect(screen.queryByTestId("question-card-q:approval111111")).toBeNull();
    expect(screen.getByTestId("question-card-q:askuser222222")).toBeTruthy();
  });
});

it("submits approval with suggestion or denial reason while keeping question content out of storage", async () => {
  const user = userEvent.setup();
  const base = makeDefaultSeg5Questions().slice(0, 1);
  const first = base[0];
  if (first === undefined) throw new Error("missing fixture");
  const second = { ...first, id: "q:approval999999" as const, questionNumber: 9 };
  const state: FakeSeg5ServerState = {
    questions: [first, second],
    listCalls: 0,
    answerCalls: [],
  };
  const { storage } = setupSeg5Board(state);

  await user.click(within(await screen.findByTestId("sidebar-project-list")).getByTestId("agent-open-m1:t1"));

  await user.click(await screen.findByTestId("question-allow-suggestion-q:approval111111-0"));
  await waitFor(() => {
    expect(state.answerCalls).toHaveLength(1);
  });
  expect(state.answerCalls[0]).toEqual({
    questionId: "q:approval111111",
    body: {
      answer: { kind: "approval", decision: "allow", selectedSuggestionIndexes: [0] },
    },
  });

  await user.type(screen.getByTestId("question-deny-reason-q:approval999999"), "Use safe dir");
  await user.click(screen.getByTestId("question-deny-q:approval999999"));
  await waitFor(() => {
    expect(state.answerCalls).toHaveLength(2);
  });
  expect(state.answerCalls[1]).toEqual({
    questionId: "q:approval999999",
    body: {
      answer: { kind: "approval", decision: "deny", message: "Use safe dir" },
    },
  });
  expect(storage.getItem("orca-board.owner-token")).toBe("tok-board-device");
  expect(window.location.hash).toBe("");
  expect(window.location.search).toBe("");
});
