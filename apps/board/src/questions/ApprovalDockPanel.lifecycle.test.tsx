// @vitest-environment happy-dom
import {
  ListQuestionsOutputSchema,
  Segment5BoardEventSchema,
  type ConversationEvent,
  type PendingQuestion,
  type Segment5BoardEvent,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { BoardApp } from "../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../pairing/shell/auth.ts";
import { createBoardApiClient } from "../shared/api/api-client.ts";
import type { TerminalScreenStreamAdapter } from "../terminals/screen/terminal-screen-stream.ts";
import { QueueStream, createMemoryStorage } from "../testing/conversation/board-conversation-test-fixture.ts";
import {
  ReconnectableBoardStream,
  advancePastDockCardSwapGuard,
  createFakeSeg5Fetch,
  resetDockCardSwapGuardClock,
  type FakeSeg5ServerState,
} from "../testing/conversation/board-questions-test-fixture.ts";

interface LifecycleHarnessState extends FakeSeg5ServerState {
  conversationByAgent?: Record<string, unknown>;
  sessionsByAgent?: Record<string, readonly unknown[]>;
}

function makeSnapshot(status: "waiting" | "working" = "waiting", seq = 1): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "snapshot", seq, serverTime: "2026-12-10T10:10:00.000Z", reason: seq === 1 ? "initial" : "resync",
    projects: [{
      kind: "remote_repo", id: "repo:1111111111111111", machineCode: null, name: "orca-board",
      agents: [{
        id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
        projectId: "repo:1111111111111111", name: "样式工人", parentTerminalId: null,
        roleLabel: "工人", groupLabel: null, provider: "claude_code", status,
        waitingKind: status === "waiting" ? "approval" : null,
        statusSince: "2026-12-10T10:00:00.000Z", activity: "Run pnpm test", turnSeq: 1,
      }],
    }],
  });
}

function makeApproval(id: string, questionNumber: number, command: string): PendingQuestion {
  const parsed = ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-10T10:10:00.000Z", totalCount: 1, groups: [],
    questions: [{
      id, questionNumber, source: "hook", answerableOnBoard: true, kind: "approval",
      agentId: "m1:t1", agentName: "样式工人", provider: "claude_code", machineCode: "m1", machineLabel: null,
      projectId: "repo:1111111111111111", projectName: "orca-board", isWorkerRole: false,
      askedAt: `2026-12-10T10:0${String(questionNumber)}:00.000Z`,
      approval: { toolName: "Bash", summary: `Run ${command}`, command, inputPreview: null, suggestions: [] },
    }],
  });
  const first = parsed.questions[0];
  if (first === undefined) throw new Error("missing approval fixture");
  return first;
}

function createLifecycleFetch(state: LifecycleHarnessState): typeof globalThis.fetch {
  const seg5Fetch = createFakeSeg5Fetch(state);
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(req.url).pathname);
    const sessionsMatch = /^\/api\/agents\/([^/]+)\/conversation\/sessions$/u.exec(path);
    if (req.method === "GET" && sessionsMatch !== null) {
      const agentId = sessionsMatch[1] ?? "";
      return new Response(
        JSON.stringify({ agentId, serverTime: "2026-12-10T10:10:00.000Z", sessions: state.sessionsByAgent?.[agentId] ?? [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    const convMatch = /^\/api\/agents\/([^/]+)\/conversation$/u.exec(path);
    if (req.method === "GET" && convMatch !== null) {
      const agentId = convMatch[1] ?? "";
      const sessionId = new URL(req.url).searchParams.get("sessionId");
      const custom = state.conversationByAgent?.[sessionId !== null ? `${agentId}:${sessionId}` : agentId];
      if (custom !== undefined) {
        return new Response(JSON.stringify(custom), { status: 200, headers: { "content-type": "application/json" } });
      }
    }
    return seg5Fetch(req);
  };
}

function renderLifecycleBoard(state: LifecycleHarnessState) {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-board-device");
  const reconnectStream = new ReconnectableBoardStream();
  const convStream = new QueueStream<ConversationEvent>();
  const screenStream = new QueueStream<TerminalScreenStreamEvent>();
  const base = { baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: createLifecycleFetch(state) };
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  const screenAdapter: TerminalScreenStreamAdapter = {
    watchScreen: (...args) => Promise.resolve(screenStream.toIterable(args[1].signal)),
  };
  render(
    <BoardApp
      apiBundle={createBoardApiClient(base)}
      eventStreamAdapter={reconnectStream.createAdapter()} conversationStreamAdapter={convAdapter}
      terminalScreenStreamAdapter={screenAdapter} credentialStore={credentialStore}
      initialLocale="zh-CN" now={() => Date.parse("2026-12-10T10:10:00.000Z")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  reconnectStream.streams[0]?.push(makeSnapshot());
  return { convStream, reconnectStream };
}

async function openWorker(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  const sidebar = await screen.findByTestId("sidebar-project-list");
  const toggle = (await within(sidebar).findByTestId("project-row-repo:1111111111111111")).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await user.click(within(sidebar).getByTestId("agent-open-m1:t1"));
}

function pushQuestionsChanged(reconnectStream: ReconnectableBoardStream, questionId: string): void {
  reconnectStream.streams[0]?.push(Segment5BoardEventSchema.parse({
    kind: "questions_changed", seq: 1, serverTime: "2026-12-10T10:12:00.000Z",
    pendingCount: 1, changeKind: "registered", questionId,
  }));
}

afterEach(() => {
  cleanup();
  resetDockCardSwapGuardClock();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

it("clears post-deny placeholder when queued approval remains or a new approval is externally resolved", async () => {
  const user = userEvent.setup();
  const q1 = makeApproval("q:hook_t1_01", 1, "pnpm test");
  const q2 = makeApproval("q:hook_t1_02", 2, "pnpm lint");
  const q3 = makeApproval("q:hook_t1_03", 3, "pnpm build");
  const state: LifecycleHarnessState = { questions: [q1, q2], listCalls: 0, answerCalls: [] };
  const { reconnectStream } = renderLifecycleBoard(state);

  await openWorker(user);
  await user.click(await screen.findByTestId("question-deny-q:hook_t1_01"));
  await screen.findByTestId("approval-dock-q:hook_t1_02");
  state.questions = [];
  state.nextAnswerError = { status: 409, code: "QUESTION_ALREADY_RESOLVED", data: { status: "answered" } };
  await advancePastDockCardSwapGuard();
  await user.click(screen.getByTestId("question-allow-once-q:hook_t1_02"));
  expect(await screen.findByTestId("composer-lock-banner")).toBeTruthy();
  expect(screen.queryByTestId("composer-textarea")).toBeNull();

  state.questions = [q3];
  pushQuestionsChanged(reconnectStream, "q:hook_t1_03");
  const denyThird = await screen.findByTestId("question-deny-q:hook_t1_03");
  await advancePastDockCardSwapGuard();
  await user.click(denyThird);
  expect((await screen.findByTestId("composer-textarea")).getAttribute("placeholder")).toBe("告诉这个 AI 该怎么做…");

  state.questions = [q1];
  pushQuestionsChanged(reconnectStream, "q:hook_t1_01");
  await screen.findByTestId("approval-dock-q:hook_t1_01");
  state.questions = [];
  state.nextAnswerError = { status: 404, code: "QUESTION_NOT_FOUND", data: {} };
  await advancePastDockCardSwapGuard();
  await user.click(screen.getByTestId("question-allow-once-q:hook_t1_01"));
  expect(await screen.findByTestId("composer-lock-banner")).toBeTruthy();
  expect(screen.queryByTestId("composer-textarea")).toBeNull();

  reconnectStream.streams[0]?.push(makeSnapshot("working", 2));
  expect((await screen.findByTestId("composer-textarea")).getAttribute("placeholder")).toMatch(/^发话/u);
});

it("does not leak post-deny placeholder into previous session read-only composer", async () => {
  const user = userEvent.setup();
  const state: LifecycleHarnessState = {
    questions: [makeApproval("q:hook_t1_01", 1, "pnpm test")], listCalls: 0, answerCalls: [],
    sessionsByAgent: {
      "m1:t1": [
        { sessionId: "sess-prev", order: 1, startedAt: "2026-12-10T09:00:00.000Z", lastActivityAt: "2026-12-10T09:30:00.000Z", title: "旧对话", isCurrent: false },
        { sessionId: "sess-curr", order: 2, startedAt: "2026-12-10T10:00:00.000Z", lastActivityAt: "2026-12-10T10:05:00.000Z", title: "当前对话", isCurrent: true },
      ],
    },
    conversationByAgent: {
      "m1:t1": {
        agentId: "m1:t1", serverTime: "2026-12-10T10:10:00.000Z", conversationSeq: 1, hasPreviousSessions: true,
        mode: "conversation", sessionId: "sess-curr", isCurrentSession: true, olderCursor: null, hasMoreOlder: false,
        blocks: [{ id: "b-cur-1", sessionId: "sess-curr", timestamp: "2026-12-10T10:00:00.000Z", kind: "assistant_reply", text: "准备跑测试", isError: false, truncated: false, outputId: null }],
      },
      "m1:t1:sess-prev": {
        agentId: "m1:t1", serverTime: "2026-12-10T10:10:00.000Z", conversationSeq: 1, hasPreviousSessions: true,
        mode: "conversation", sessionId: "sess-prev", isCurrentSession: false, olderCursor: null, hasMoreOlder: false,
        blocks: [{ id: "b-prev-1", sessionId: "sess-prev", timestamp: "2026-12-10T09:00:00.000Z", kind: "assistant_reply", text: "历史回复", isError: false, truncated: false, outputId: null }],
      },
    },
  };
  renderLifecycleBoard(state);

  await openWorker(user);
  await user.click(await screen.findByTestId("question-deny-q:hook_t1_01"));
  expect((await screen.findByTestId("composer-textarea")).getAttribute("placeholder")).toBe("告诉这个 AI 该怎么做…");

  await user.click(screen.getByTestId("conversation-menu-trigger"));
  await user.click(await screen.findByTestId("conversation-menu-sessions"));
  await user.click(await screen.findByTestId("session-item-sess-prev"));
  await screen.findByTestId("back-to-current-session-button");
  expect(screen.queryByTestId("previous-session-banner")).toBeNull();
  expect(screen.getByTestId("composer-lock-banner")).toBeTruthy();
  expect(screen.queryByTestId("composer-textarea")).toBeNull();

  await user.click(screen.getByTestId("back-to-current-session-button"));
  const restoredTextarea = await screen.findByTestId("composer-textarea");
  expect(restoredTextarea.hasAttribute("disabled")).toBe(false);
  expect(restoredTextarea.getAttribute("placeholder")).toBe("告诉这个 AI 该怎么做…");
});

it("anchors approval decision record after its block when new messages arrive and hides it in new blank session", async () => {
  const user = userEvent.setup();
  const state: LifecycleHarnessState = {
    questions: [makeApproval("q:hook_t1_01", 1, "pnpm test")], listCalls: 0, answerCalls: [],
    conversationByAgent: {
      "m1:t1": {
        agentId: "m1:t1", serverTime: "2026-12-10T10:10:00.000Z", conversationSeq: 1, hasPreviousSessions: false,
        mode: "conversation", sessionId: "sess-1", isCurrentSession: true, olderCursor: null, hasMoreOlder: false,
        blocks: [{ id: "b-1", sessionId: "sess-1", timestamp: "2026-12-10T10:00:00.000Z", kind: "assistant_reply", text: "第一条回复", isError: false, truncated: false, outputId: null }],
      },
    },
  };
  const { convStream } = renderLifecycleBoard(state);

  await openWorker(user);
  await screen.findByTestId("block-assistant-b-1");
  await user.click(await screen.findByTestId("question-deny-q:hook_t1_01"));
  const decisionRow = await screen.findByTestId("approval-decision-q:hook_t1_01");

  convStream.push({
    kind: "conversation_blocks_appended", seq: 2, serverTime: "2026-12-10T10:11:00.000Z", agentId: "m1:t1", sessionId: "sess-1",
    blocks: [
      { id: "b-2", sessionId: "sess-1", timestamp: "2026-12-10T10:11:00.000Z", kind: "owner_message", text: "改跑 lint", imageCount: 0, truncated: false, outputId: null },
      { id: "b-3", sessionId: "sess-1", timestamp: "2026-12-10T10:11:05.000Z", kind: "assistant_reply", text: "好的，改跑 lint", isError: false, truncated: false, outputId: null },
    ],
  });
  const block1 = await screen.findByTestId("block-assistant-b-1");
  const block2 = await screen.findByTestId("block-owner-b-2");
  expect((block1.compareDocumentPosition(decisionRow) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true);
  expect((decisionRow.compareDocumentPosition(block2) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true);

  state.conversationByAgent = {
    "m1:t1": {
      agentId: "m1:t1", serverTime: "2026-12-10T10:12:00.000Z", conversationSeq: 3, hasPreviousSessions: true,
      mode: "empty", sessionId: null, isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false,
    },
  };
  convStream.push({ kind: "conversation_reset", seq: 3, serverTime: "2026-12-10T10:12:00.000Z", agentId: "m1:t1", sessionId: null, reason: "resync" });
  await screen.findByTestId("conversation-empty");
  expect(screen.queryByTestId("approval-decision-q:hook_t1_01")).toBeNull();
});

it("allows approving a swapped-in card after the guard window even if Date.now jumps by an hour", async () => {
  const user = userEvent.setup();
  const baseDateNow = Date.now();
  const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => baseDateNow);
  try {
    const q1 = makeApproval("q:hook_t1_01", 1, "pnpm test");
    const q2 = makeApproval("q:hook_t1_02", 2, "pnpm lint");
    const state: LifecycleHarnessState = { questions: [q1, q2], listCalls: 0, answerCalls: [] };
    renderLifecycleBoard(state);

    await openWorker(user);
    await user.click(await screen.findByTestId("question-deny-q:hook_t1_01"));
    await screen.findByTestId("approval-dock-q:hook_t1_02");

    // Simulate system wall-clock jumping forward 1 hour while the monotonic clock does not jump.
    dateNowSpy.mockImplementation(() => baseDateNow + 3_600_000);
    await advancePastDockCardSwapGuard();
    await user.click(screen.getByTestId("question-allow-once-q:hook_t1_02"));
    expect(state.answerCalls.some((call) => call.questionId === "q:hook_t1_02")).toBe(true);
  } finally {
    dateNowSpy.mockRestore();
  }
});
