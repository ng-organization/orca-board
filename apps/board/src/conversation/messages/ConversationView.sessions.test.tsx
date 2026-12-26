// @vitest-environment happy-dom
import {
  ConversationEventSchema,
  Segment5BoardEventSchema,
  parseJson,
  type ConversationEvent,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { BoardApp } from "../../BoardApp.tsx";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createMemoryStorage } from "../../testing/conversation/board-conversation-test-fixture.ts";
import { createFakeSeg5Fetch, type FakeSeg5ServerState } from "../../testing/conversation/board-questions-test-fixture.ts";
import type { ConversationStreamAdapter } from "../session/conversation-stream.ts";
import { formatSessionStartedAt } from "../session/SessionSelector.tsx";

const TS = "2026-12-11T10:10:00.000Z";
const SESS1_STARTED = "2026-03-04T09:15:00.000Z";
const SESS2_STARTED = "2026-04-06T10:22:00.000Z";
const SESS3_STARTED = "2026-05-07T11:33:00.000Z";
const CURRENT_REPLY = "Current live reply content";
const SESS1_REPLY = "First archived reply content";
const SESS2_REPLY = "Newly ended second session reply";

interface RawSessionEntry {
  readonly sessionId: string;
  readonly order: number;
  readonly startedAt: string;
  readonly lastActivityAt: string;
  readonly title: string | null;
  readonly isCurrent: boolean;
}

interface PendingSessionsCall {
  readonly signal: AbortSignal;
  readonly resolve: (sessions: readonly RawSessionEntry[], currentSessionId: string) => void;
}

interface SessionsFakeServer extends FakeSeg5ServerState {
  sessions: readonly RawSessionEntry[];
  currentSessionId: string;
  listSessionsCalls: number;
  holdSessionsCalls: boolean;
  readonly pendingSessionsCalls: PendingSessionsCall[];
  readonly sendBodies: Array<{ readonly agentId: string; readonly text: string }>;
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function buildConversationPage(sessionId: string | null, currentSessionId: string): unknown {
  if (sessionId === "sess-1") {
    return {
      agentId: "m1:t1", serverTime: TS, conversationSeq: 1, hasPreviousSessions: true, mode: "conversation",
      sessionId: "sess-1", isCurrentSession: false, olderCursor: null, hasMoreOlder: false,
      blocks: [{
        id: "s1-r1", sessionId: "sess-1", timestamp: SESS1_STARTED,
        kind: "assistant_reply", text: SESS1_REPLY, isError: false, truncated: false, outputId: null,
      }],
    };
  }
  if (sessionId === "sess-2") {
    return {
      agentId: "m1:t1", serverTime: TS, conversationSeq: 2, hasPreviousSessions: true, mode: "conversation",
      sessionId: "sess-2", isCurrentSession: false, olderCursor: null, hasMoreOlder: false,
      blocks: [{
        id: "s2-r1", sessionId: "sess-2", timestamp: SESS2_STARTED,
        kind: "assistant_reply", text: SESS2_REPLY, isError: false, truncated: false, outputId: null,
      }],
    };
  }
  return {
    agentId: "m1:t1", serverTime: TS, conversationSeq: 3, hasPreviousSessions: true, mode: "conversation",
    sessionId: currentSessionId, isCurrentSession: true, olderCursor: null, hasMoreOlder: false,
    blocks: [{
      id: "cur-r1", sessionId: currentSessionId, timestamp: TS,
      kind: "assistant_reply", text: CURRENT_REPLY, isError: false, truncated: false, outputId: null,
    }],
  };
}

function createSessionsFakeFetch(server: SessionsFakeServer): typeof globalThis.fetch {
  const questionsFetch = createFakeSeg5Fetch(server);
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    if (path === "/api/agents/m1:t1/conversation" && req.method === "GET") {
      return jsonRes(buildConversationPage(url.searchParams.get("sessionId"), server.currentSessionId));
    }
    if (path === "/api/agents/m1:t1/conversation/sessions" && req.method === "GET") {
      server.listSessionsCalls += 1;
      if (server.holdSessionsCalls) {
        return new Promise<Response>((resolve) => {
          server.pendingSessionsCalls.push({
            signal: req.signal,
            resolve: (sessions, currentSessionId) => {
              resolve(jsonRes({ agentId: "m1:t1", serverTime: TS, currentSessionId, sessions }));
            },
          });
        });
      }
      return jsonRes({
        agentId: "m1:t1", serverTime: TS,
        currentSessionId: server.currentSessionId, sessions: server.sessions,
      });
    }
    if (path === "/api/agents/m1:t1/read" && req.method === "POST") {
      return jsonRes({ agentId: "m1:t1", readUpToTurn: 1, status: "idle", changed: true });
    }
    if (path === "/api/agents/m1:t1/messages" && req.method === "POST") {
      const body = parseJson(await req.text(), z.looseObject({ text: z.string() }));
      server.sendBodies.push({ agentId: "m1:t1", text: body.text });
      return jsonRes({ messageId: "msg:998877665544", agentId: "m1:t1", deliveryState: "delivered", sentAt: TS, imageCount: 0 });
    }
    return questionsFetch(req);
  };
}

function makeBoardSnapshot(): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "snapshot", seq: 1, serverTime: TS, reason: "initial",
    projects: [{
      kind: "remote_repo", id: "repo:1111111111111111", machineCode: null, name: "alpha-web",
      agents: [{
        id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
        projectId: "repo:1111111111111111", name: "claude-alpha", parentTerminalId: null,
        roleLabel: null, groupLabel: null, provider: "claude_code", status: "idle",
        waitingKind: null, statusSince: "2026-12-11T10:00:00.000Z", activity: null, turnSeq: 1,
      }],
    }],
  });
}

function setupSessionsBoard(initialSessions: readonly RawSessionEntry[], currentSessionId: string) {
  const server: SessionsFakeServer = {
    questions: [], listCalls: 0, answerCalls: [],
    sessions: initialSessions, currentSessionId,
    listSessionsCalls: 0, holdSessionsCalls: false, pendingSessionsCalls: [], sendBodies: [],
  };
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  let boardStream = new QueueStream<Segment5BoardEvent>();
  let convStream = new QueueStream<ConversationEvent>();
  const base = { baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: createSessionsFakeFetch(server) };
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => {
      convStream = new QueueStream<ConversationEvent>();
      return Promise.resolve(convStream.toIterable(args[1].signal));
    },
  };
  render(
    <StrictMode>
      <BoardApp
        apiBundle={createBoardApiClient(base)}
        eventStreamAdapter={{
          subscribeEvents: (...args) => {
            boardStream = new QueueStream<Segment5BoardEvent>();
            boardStream.push(makeBoardSnapshot());
            return Promise.resolve(boardStream.toIterable(args[1].signal));
          },
        }}
        conversationStreamAdapter={convAdapter}
        credentialStore={credentialStore}
        initialLocale="zh-CN"
        now={() => Date.parse(TS)}
        locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
      />
    </StrictMode>,
  );
  return { server, pushConvEvent: (ev: ConversationEvent): void => { convStream.push(ev); } };
}

async function openAlphaConversation(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  const list = await screen.findByTestId("sidebar-project-list");
  const toggle = list.querySelector('[data-testid^="project-row-"] [aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await user.click(within(list).getByTestId("agent-open-m1:t1"));
  await waitFor(() => {
    expect(screen.getByTestId("block-assistant-cur-r1").textContent).toContain(CURRENT_REPLY);
  });
}

function readHeaderMeta(): string {
  return screen.getByTestId("conversation-header-meta").textContent.replace(/\s+/gu, "");
}

function expectedPreviousMeta(order: number, startedAt: string): string {
  const time = formatSessionStartedAt("zh-CN", startedAt);
  if (time === null) throw new Error(`unreadable startedAt: ${startedAt}`);
  return `第 ${String(order)} 次对话·${time}·只读`.replace(/\s+/gu, "");
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  vi.restoreAllMocks();
});

const THREE_SESSIONS: readonly RawSessionEntry[] = [
  { sessionId: "sess-1", order: 1, startedAt: SESS1_STARTED, lastActivityAt: "2026-08-19T14:40:00.000Z", title: "第一轮排查", isCurrent: false },
  { sessionId: "sess-2", order: 2, startedAt: SESS2_STARTED, lastActivityAt: "2026-09-25T16:51:00.000Z", title: null, isCurrent: false },
  { sessionId: "sess-3", order: 3, startedAt: SESS3_STARTED, lastActivityAt: "2026-11-28T19:59:00.000Z", title: "当前对话标题", isCurrent: true },
];

it("returns from old session via header back to previous sessions and again via header back to live current chat with unlocked composer", async () => {
  const user = userEvent.setup();
  const { server } = setupSessionsBoard(THREE_SESSIONS, "sess-3");
  await openAlphaConversation(user);

  await user.click(screen.getByTestId("conversation-menu-trigger"));
  await user.click(await screen.findByTestId("conversation-menu-sessions"));
  await screen.findByTestId("sessions-drawer");
  expect(screen.getByTestId("conversation-header-meta").textContent).toBe("之前的对话");
  expect(screen.getByTestId("composer-textarea").closest("[hidden]")).not.toBeNull();

  await user.click(await screen.findByTestId("session-item-sess-1"));
  await waitFor(() => {
    expect(screen.getByTestId("block-assistant-s1-r1").textContent).toContain(SESS1_REPLY);
  });
  expect(readHeaderMeta(), "旧对话标题写第几次、开始时间、只读").toBe(expectedPreviousMeta(1, SESS1_STARTED));
  expect(screen.queryByTestId("composer-textarea")).toBeNull();
  expect(screen.getByTestId("composer-lock-banner")).toBeTruthy();

  const backToSessionsBtn = screen.getByTestId("conversation-subpage-back");
  expect(backToSessionsBtn.getAttribute("aria-label")).toBe("返回之前的对话");
  await user.click(backToSessionsBtn);
  await screen.findByTestId("sessions-drawer");
  expect(screen.getByTestId("conversation-header-meta").textContent).toBe("之前的对话");

  const backToChatBtn = screen.getByTestId("conversation-subpage-back");
  expect(backToChatBtn.getAttribute("aria-label")).toBe("返回对话");
  await user.click(backToChatBtn);

  await waitFor(() => {
    expect(screen.getByTestId("block-assistant-cur-r1").textContent).toContain(CURRENT_REPLY);
  });
  expect(screen.queryByTestId("sessions-drawer")).toBeNull();
  expect(screen.queryByTestId("previous-session-banner")).toBeNull();
  expect(screen.getByTestId("conversation-header-meta").textContent).toBe("Claude Code·完成");

  const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
  expect(textarea.closest("[hidden]")).toBeNull();
  expect(textarea.disabled).toBe(false);
  await user.type(textarea, "Back in live session");
  await user.click(screen.getByTestId("composer-send-button"));
  await waitFor(() => {
    expect(server.sendBodies).toEqual([{ agentId: "m1:t1", text: "Back in live session" }]);
  });
});

it("refetches sessions when jumping from a session-switched divider to a newly ended sessionId missing from existing cache", async () => {
  const user = userEvent.setup();
  const initialOnlyFirst: readonly RawSessionEntry[] = [
    { sessionId: "sess-1", order: 1, startedAt: SESS1_STARTED, lastActivityAt: "2026-08-19T14:40:00.000Z", title: "第一轮排查", isCurrent: true },
  ];
  const { server, pushConvEvent } = setupSessionsBoard(initialOnlyFirst, "sess-1");
  await openAlphaConversation(user);

  await user.click(screen.getByTestId("conversation-menu-trigger"));
  await user.click(await screen.findByTestId("conversation-menu-sessions"));
  await screen.findByTestId("session-item-sess-1");
  expect(server.listSessionsCalls).toBe(1);

  await user.click(screen.getByTestId("conversation-subpage-back"));
  await waitFor(() => { expect(screen.queryByTestId("sessions-drawer")).toBeNull(); });

  server.sessions = THREE_SESSIONS;
  server.currentSessionId = "sess-3";
  pushConvEvent(ConversationEventSchema.parse({
    kind: "conversation_blocks_appended", seq: 4, serverTime: TS, agentId: "m1:t1", sessionId: "sess-3",
    blocks: [{
      id: "div-switch-2", sessionId: "sess-3", timestamp: TS,
      kind: "divider", reason: "session_switched", summary: null, previousSessionId: "sess-2",
    }],
  }));

  const divider = await screen.findByTestId("block-divider-div-switch-2");
  await user.click(within(divider).getByRole("button", { name: "查看上一对话" }));

  await waitFor(() => {
    expect(screen.getByTestId("block-assistant-s2-r1").textContent).toContain(SESS2_REPLY);
  });
  expect(server.listSessionsCalls).toBe(2);
  await waitFor(() => {
    expect(readHeaderMeta(), "从分隔线跳过去的旧对话也写开始时间").toBe(expectedPreviousMeta(2, SESS2_STARTED));
  });
  expect(screen.getByTestId("back-to-current-session-button")).toBeTruthy();
  expect(screen.queryByTestId("previous-session-banner")).toBeNull();
});

it("ignores slower out-of-order listSessions responses when a newer request resolves first", async () => {
  const user = userEvent.setup();
  const staleSingle: readonly RawSessionEntry[] = [
    { sessionId: "sess-1", order: 1, startedAt: SESS1_STARTED, lastActivityAt: "2026-08-19T14:40:00.000Z", title: "旧列表单条", isCurrent: true },
  ];
  const { server } = setupSessionsBoard(staleSingle, "sess-3");
  server.holdSessionsCalls = true;
  await openAlphaConversation(user);

  await user.click(screen.getByTestId("conversation-menu-trigger"));
  await user.click(await screen.findByTestId("conversation-menu-sessions"));
  expect(server.pendingSessionsCalls).toHaveLength(1);

  await user.click(screen.getByTestId("conversation-subpage-back"));
  await user.click(screen.getByTestId("conversation-menu-trigger"));
  await user.click(await screen.findByTestId("conversation-menu-sessions"));
  expect(server.pendingSessionsCalls).toHaveLength(2);

  const firstCall = server.pendingSessionsCalls[0];
  const secondCall = server.pendingSessionsCalls[1];
  expect(firstCall?.signal.aborted).toBe(true);
  expect(secondCall?.signal.aborted).toBe(false);

  await act(async () => {
    secondCall?.resolve(THREE_SESSIONS, "sess-3");
    await Promise.resolve();
  });
  await screen.findByTestId("session-item-sess-3");
  expect(screen.getByTestId("session-item-sess-2")).toBeTruthy();

  await act(async () => {
    firstCall?.resolve(staleSingle, "sess-1");
    await Promise.resolve();
  });
  expect(screen.getByTestId("session-item-sess-3").textContent).toContain("当前对话标题");
  expect(screen.getByTestId("session-item-sess-2")).toBeTruthy();
  expect(screen.getByTestId("session-item-sess-1").textContent).toContain("第一轮排查");
});
