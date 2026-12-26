import {
  AgentIdSchema,
  GetAgentQuotaOutputSchema,
  GetConversationOutputSchema,
  ListConversationSessionsOutputSchema,
  ListRecentErrorsOutputSchema,
  parseJson,
  type ConversationEvent,
  type PendingQuestion,
  type SendTerminalScreenInput,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { BoardApp } from "../../BoardApp.tsx";
import { questionFocus } from "../../alerts/question-focus.ts";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { writeTokenToIndexedDb } from "../../pairing/shell/indexed-db-credentials.ts";
import { startBoardServiceWorkerRegistration } from "../../pairing/shell/register-service-worker.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import {
  deviceEnvironmentFor,
  installFakePushEnvironment,
  setDocumentVisibility,
  type DeviceKind,
} from "../board-alerts/board-alerts-browser-test-fixture.ts";
import {
  SERVER_TIME,
  boardSnapshot,
  resetEventSeq,
  type AgentSpec,
  type ProjectSpec,
} from "../board-alerts/board-alerts-data-test-fixture.ts";
import {
  BoardEventFeed,
  DESKTOP_VIEWPORT,
  IPHONE_VIEWPORT,
  makeAlertQuestion,
  setViewport,
  tap,
} from "../board-alerts/board-alerts-render-test-fixture.tsx";
import { createAlertsFakeServer, type AlertsFakeServer } from "../board-alerts/board-alerts-server-test-fixture.ts";
import {
  BOARD_ORIGIN,
  bootConnectedServiceWorker,
  createFakeCacheStorage,
  createFakeIndexedDb,
  type BootedServiceWorker,
} from "../board-alerts/board-alerts-service-worker-test-fixture.ts";
import { QueueStream, createMemoryStorage, encodeUtf8Base64 } from "./board-conversation-test-fixture.ts";

const FACTORY_PROJECT: ProjectSpec = { id: "local:m1:1111111111111111", name: "social-content-factory" };

export const COPYWRITER_AGENT: AgentSpec = {
  id: "m1:t1",
  name: "copywriter-worker",
  project: FACTORY_PROJECT,
  status: "idle",
  provider: "claude_code",
};

export const PUBLISHER_AGENT: AgentSpec = {
  id: "m1:t2",
  name: "publisher-worker",
  project: FACTORY_PROJECT,
  status: "waiting",
  provider: "claude_code",
};

export const OLD_SESSION_ID = "sess-old";
export const OLD_BROKEN_BLOCK_ID = "b-old-broken";
const CURRENT_SESSION_ID = "sess-cur";
const OLD_SESSION_TEXT = "ARCHIVED_REVIEW_DONE";
export const CURRENT_LATEST_TEXT = "CURRENT_LINKS_POSTED";
const TERMINAL_READY_LINE = "TERM_LIVE_READY";

/**
 * 哪些对话看不到内容：都看得到、全读不出、只有旧会话读不出、当前的还是空的、当前的一直没读回来（后两种旧会话也读不出）、
 * 当前的读不出而旧会话只坏了一块（那一块自带「看终端画面」）。
 */
export type UnreadableConversations = "none" | "all" | "old_session" | "current_empty" | "current_loading" | "current_and_old_block";

export type SubSurface = "terminal" | "old_session" | "session_list";

interface SentAgentMessage {
  readonly agentId: string;
  readonly text: string;
}

export interface ReturnSceneHandle {
  readonly device: "iphone_standalone" | "desktop";
  readonly sentScreenInputs: readonly SendTerminalScreenInput[];
  readonly sentMessages: readonly SentAgentMessage[];
  readonly setQuestions: (questions: readonly PendingQuestion[]) => void;
  readonly openAgent: (agent: AgentSpec) => Promise<void>;
  readonly openSurface: (surface: SubSurface) => Promise<void>;
  readonly press: (element: HTMLElement) => Promise<void>;
  readonly tapAlertViaMessage: (questionId: string | null, agent?: AgentSpec) => Promise<void>;
  readonly tapAlertViaPickup: (questionId: string | null, agent?: AgentSpec) => Promise<void>;
}

function setWindowUrl(url: string): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const fn: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setURL") : undefined;
  if (typeof fn !== "function") throw new Error("happy-dom setURL API missing");
  Reflect.apply(fn, api, [url]);
}

export function resetAlertReturnScene(): void {
  const clearAll = (): void => {
    setWindowUrl(`${BOARD_ORIGIN}/`);
    globalThis.localStorage.clear();
    globalThis.sessionStorage.clear();
    setDocumentVisibility("visible", false);
    questionFocus.followAlert({
      agentId: AgentIdSchema.parse("m1:reset"),
      focus: "error",
      questionId: null,
    });
  };
  beforeEach(() => {
    resetEventSeq();
    clearAll();
  });
  afterEach(() => {
    cleanup();
    clearAll();
    setViewport(1024, 768);
    vi.restoreAllMocks();
  });
}

export function makeDockQuestion(params: {
  readonly id: string;
  readonly agent: AgentSpec;
  readonly minute: number;
  readonly kind: "ask_user" | "approval";
  readonly title: string;
  readonly optionA?: string;
  readonly optionB?: string;
  readonly command?: string;
}): PendingQuestion {
  const base = {
    id: params.id,
    questionNumber: params.minute,
    source: "hook",
    answerableOnBoard: true,
    kind: params.kind,
    agentId: params.agent.id,
    agentName: params.agent.name,
    provider: params.agent.provider ?? "claude_code",
    machineCode: "m1",
    machineLabel: null,
    projectId: params.agent.project.id,
    projectName: params.agent.project.name,
    isWorkerRole: false,
    askedAt: `2026-12-20T09:0${String(params.minute)}:00.000Z`,
  };
  if (params.kind === "approval") {
    return makeAlertQuestion({
      ...base,
      approval: {
        toolName: "Bash",
        summary: params.title,
        command: params.command ?? "pnpm run publish:batch",
        inputPreview: null,
        suggestions: [],
      },
    });
  }
  return makeAlertQuestion({
    ...base,
    askUser: {
      items: [{
        header: "schedule",
        question: params.title,
        multiSelect: false,
        allowFreeText: false,
        options: [
          { label: params.optionA ?? "option-a" },
          { label: params.optionB ?? "option-b" },
        ],
      }],
    },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function buildConversationReply(rawAgentId: string, sessionId: string | null): Response {
  const agentId = AgentIdSchema.parse(rawAgentId);
  if (sessionId === OLD_SESSION_ID) {
    return jsonResponse(
      GetConversationOutputSchema.parse({
        agentId,
        serverTime: SERVER_TIME,
        conversationSeq: 1,
        hasPreviousSessions: true,
        mode: "conversation",
        sessionId: OLD_SESSION_ID,
        isCurrentSession: false,
        olderCursor: null,
        hasMoreOlder: false,
        blocks: [{
          id: "b-old-1",
          sessionId: OLD_SESSION_ID,
          timestamp: "2026-12-20T08:10:00.000Z",
          kind: "assistant_reply",
          text: OLD_SESSION_TEXT,
          isError: false,
          truncated: false,
          outputId: null,
        }],
      }),
    );
  }
  return jsonResponse(
    GetConversationOutputSchema.parse({
      agentId,
      serverTime: SERVER_TIME,
      conversationSeq: 2,
      hasPreviousSessions: true,
      mode: "conversation",
      sessionId: CURRENT_SESSION_ID,
      isCurrentSession: true,
      olderCursor: null,
      hasMoreOlder: false,
      blocks: [{
        id: "b-cur-latest",
        sessionId: CURRENT_SESSION_ID,
        timestamp: SERVER_TIME,
        kind: "assistant_reply",
        text: CURRENT_LATEST_TEXT,
        isError: false,
        truncated: false,
        outputId: null,
      }],
    }),
  );
}

/** 对话记录读不出来：整页退成这个 AI 的终端画面。 */
function buildUnreadableConversationReply(rawAgentId: string): Response {
  return jsonResponse(
    GetConversationOutputSchema.parse({
      agentId: rawAgentId,
      serverTime: SERVER_TIME,
      conversationSeq: 2,
      hasPreviousSessions: true,
      mode: "terminal_fallback",
      sessionId: null,
      isCurrentSession: true,
      fallbackReason: "unreadable_format",
      terminalId: rawAgentId,
    }),
  );
}

/** 当前这一段还没有对话记录。 */
function buildEmptyConversationReply(rawAgentId: string): Response {
  return jsonResponse(
    GetConversationOutputSchema.parse({
      agentId: rawAgentId,
      serverTime: SERVER_TIME,
      conversationSeq: 2,
      hasPreviousSessions: true,
      mode: "empty",
      sessionId: null,
      isCurrentSession: true,
      olderCursor: null,
      hasMoreOlder: false,
      blocks: [],
    }),
  );
}

/** 旧会话读得出来，只有一块坏了。 */
function buildOldSessionWithBrokenBlockReply(rawAgentId: string): Response {
  return jsonResponse(
    GetConversationOutputSchema.parse({
      agentId: rawAgentId,
      serverTime: SERVER_TIME,
      conversationSeq: 1,
      hasPreviousSessions: true,
      mode: "conversation",
      sessionId: OLD_SESSION_ID,
      isCurrentSession: false,
      olderCursor: null,
      hasMoreOlder: false,
      blocks: [{ id: OLD_BROKEN_BLOCK_ID, sessionId: OLD_SESSION_ID, timestamp: SERVER_TIME, kind: "unreadable", count: 1 }],
    }),
  );
}

function answerConversation(
  rawAgentId: string,
  sessionId: string | null,
  unreadable: UnreadableConversations,
): Response | Promise<Response> {
  const isOldSession = sessionId === OLD_SESSION_ID;
  if (unreadable === "current_loading" && !isOldSession) return new Promise<Response>(() => undefined);
  if (unreadable === "current_empty" && !isOldSession) return buildEmptyConversationReply(rawAgentId);
  const isUnreadable = unreadable === "all" || (unreadable !== "none" && isOldSession);
  if (unreadable === "current_and_old_block") {
    return isOldSession ? buildOldSessionWithBrokenBlockReply(rawAgentId) : buildUnreadableConversationReply(rawAgentId);
  }
  return isUnreadable ? buildUnreadableConversationReply(rawAgentId) : buildConversationReply(rawAgentId, sessionId);
}

function buildSessionsReply(rawAgentId: string): Response {
  const agentId = AgentIdSchema.parse(rawAgentId);
  return jsonResponse(
    ListConversationSessionsOutputSchema.parse({
      agentId,
      serverTime: SERVER_TIME,
      currentSessionId: CURRENT_SESSION_ID,
      sessions: [
        {
          sessionId: OLD_SESSION_ID,
          order: 1,
          startedAt: "2026-12-20T08:00:00.000Z",
          lastActivityAt: "2026-12-20T08:15:00.000Z",
          title: "archived-review",
          isCurrent: false,
        },
        {
          sessionId: CURRENT_SESSION_ID,
          order: 2,
          startedAt: "2026-12-20T08:50:00.000Z",
          lastActivityAt: SERVER_TIME,
          title: "current-publish",
          isCurrent: true,
        },
      ],
    }),
  );
}

function buildAgentQuotaReply(rawAgentId: string): Response {
  const agentId = AgentIdSchema.parse(rawAgentId);
  return jsonResponse(
    GetAgentQuotaOutputSchema.parse({
      agentId,
      provider: "claude_code",
      status: "not_reported",
      unavailableReason: null,
      accountId: null,
      slotNumber: null,
      shortName: null,
      poolKey: null,
      fiveHour: null,
      sevenDay: null,
      hasHighUsage: false,
      dataUpdatedAt: null,
      stale: false,
      fetchedAt: SERVER_TIME,
      source: null,
      staleAt: null,
    }),
  );
}

function createSceneFetch(
  alertsServer: AlertsFakeServer,
  sentMessages: SentAgentMessage[],
  unreadable: UnreadableConversations,
): typeof globalThis.fetch {
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url, BOARD_ORIGIN);
    const path = decodeURIComponent(url.pathname);
    if (req.method === "GET" && path === "/health") {
      return jsonResponse({ ok: true, buildId: "build-1907" });
    }
    if (req.method === "GET" && path === "/api/board/recent-errors") {
      return jsonResponse(ListRecentErrorsOutputSchema.parse({ items: [] }));
    }
    const quotaMatch = /^\/api\/quota\/agents\/([^/]+)$/u.exec(path);
    if (req.method === "GET" && quotaMatch !== null) {
      return buildAgentQuotaReply(quotaMatch[1] ?? "");
    }
    const sessionsMatch = /^\/api\/agents\/([^/]+)\/conversation\/sessions$/u.exec(path);
    if (req.method === "GET" && sessionsMatch !== null) {
      return buildSessionsReply(sessionsMatch[1] ?? "");
    }
    const convMatch = /^\/api\/agents\/([^/]+)\/conversation$/u.exec(path);
    if (req.method === "GET" && convMatch !== null) {
      return answerConversation(convMatch[1] ?? "", url.searchParams.get("sessionId"), unreadable);
    }
    const msgMatch = /^\/api\/agents\/([^/]+)\/messages$/u.exec(path);
    if (req.method === "POST" && msgMatch !== null) {
      const parsed = parseJson(await req.clone().text(), z.looseObject({ text: z.string() }));
      sentMessages.push({ agentId: msgMatch[1] ?? "", text: parsed.text });
    }
    return alertsServer.fetch(req, init);
  };
}

function createTerminalAdapter(sentScreenInputs: SendTerminalScreenInput[]): TerminalScreenStreamAdapter {
  return {
    watchScreen: (...[, options]) => {
      const stream = new QueueStream<TerminalScreenStreamEvent>();
      stream.push({ kind: "init", cols: 80, rows: 24, streamId: "stream-live-t2" });
      stream.push({ kind: "output", data: encodeUtf8Base64(`${TERMINAL_READY_LINE}\r\n`) });
      return Promise.resolve(stream.toIterable(options.signal));
    },
    sendScreenInput: (input) => {
      sentScreenInputs.push(input);
      return Promise.resolve({ bytes: new TextEncoder().encode(input.data).byteLength });
    },
  };
}

function buildWaitingPushPayload(agent: AgentSpec, questionId: string | null): Record<string, unknown> {
  const qParam = questionId !== null ? `&question=${encodeURIComponent(questionId)}` : "";
  return {
    title: `${agent.name} · ${agent.project.name}`,
    body: "waiting-for-owner",
    tag: `agent:${agent.id}`,
    url: `/?agent=${encodeURIComponent(agent.id)}&focus=waiting${qParam}`,
    kind: "waiting",
    merged: false,
    agentId: agent.id,
    questionId,
    unreadCounts: { total: 1, waiting: 1, error: 0, newReply: 0 },
  };
}

async function openAgentOnBoard(
  device: DeviceKind,
  agent: AgentSpec,
  press: (el: HTMLElement) => Promise<void>,
): Promise<void> {
  if (device === "desktop") {
    const sidebar = await screen.findByTestId("sidebar-project-list");
    const row = await within(sidebar).findByTestId(`project-row-${agent.project.id}`);
    const toggle = row.querySelector('[aria-expanded="false"]');
    if (toggle instanceof HTMLElement) await press(toggle);
    await press(await within(sidebar).findByTestId(`agent-open-${agent.id}`));
  } else {
    const drawerBtn = screen.queryByTestId("mobile-drawer-trigger");
    if (drawerBtn !== null) await press(drawerBtn);
    const scope = drawerBtn !== null ? await screen.findByRole("dialog") : document.body;
    const row = await within(scope).findByTestId(`project-row-${agent.project.id}`);
    const toggle = row.querySelector('[aria-expanded="false"]');
    if (toggle instanceof HTMLElement) await press(toggle);
    await press(await within(scope).findByTestId(`agent-open-${agent.id}`));
  }
  await waitFor(() => {
    expect(screen.getByTestId("conversation-view").textContent).toContain(agent.name);
  });
}

async function openSubSurface(
  surface: SubSurface,
  press: (el: HTMLElement) => Promise<void>,
): Promise<void> {
  await press(await screen.findByTestId("conversation-menu-trigger"));
  if (surface === "terminal") {
    await press(await screen.findByTestId("conversation-menu-terminal"));
    await waitFor(() => {
      expect(screen.getByTestId("terminal-live-screen").textContent).toContain(TERMINAL_READY_LINE);
    });
    return;
  }
  await press(await screen.findByTestId("conversation-menu-sessions"));
  await screen.findByTestId(`session-item-${OLD_SESSION_ID}`);
  if (surface === "session_list") return;
  await press(screen.getByTestId(`session-item-${OLD_SESSION_ID}`));
  await screen.findByTestId("back-to-current-session-button");
  await waitFor(() => {
    expect(screen.getByTestId("conversation-view").textContent).toContain(OLD_SESSION_TEXT);
  });
}

async function bootReturnServiceWorker(params: {
  readonly device: "iphone_standalone" | "desktop";
  readonly dropPostMessage: boolean;
}): Promise<{
  readonly sw: BootedServiceWorker;
  readonly credentialStore: ReturnType<typeof createBrowserCredentialStore>;
}> {
  const caches = createFakeCacheStorage(BOARD_ORIGIN);
  const indexedDb = createFakeIndexedDb();
  let activeSw: BootedServiceWorker | null = null;
  const env = installFakePushEnvironment({
    device: params.device,
    permission: "granted",
    caches,
    indexedDb,
    onServiceWorkerMessage: (msg) => {
      if (activeSw === null) return;
      activeSw
        .receivePageMessage({
          data: msg.data,
          ports: msg.ports,
          reply: msg.reply,
          clientId: msg.clientId ?? "window-client-1",
          clientUrl: msg.clientUrl ?? window.location.href,
        })
        .catch((err: unknown) => { throw new Error("sw_message_failed", { cause: err }); });
    },
  });
  const sw = await bootConnectedServiceWorker({
    origin: BOARD_ORIGIN,
    caches,
    indexedDb,
    windowUrls: [window.location.href],
    ...(params.dropPostMessage ? { dropPostMessage: true } : {}),
    onWindowMessage: (message) => {
      env.postFromServiceWorker(message);
    },
  });
  activeSw = sw;
  if ((sw.listeners.get("activate") ?? []).length > 0) {
    await sw.dispatch("activate", {}, false);
  }
  const written = await writeTokenToIndexedDb(indexedDb, "tok-owner");
  if (!written.ok) throw new Error(`failed to seed credential: ${written.reason}`);
  const credentialStore = createBrowserCredentialStore({ storage: createMemoryStorage(), indexedDb });
  return { sw, credentialStore };
}

export async function mountAlertReturnScene(options: {
  readonly device: "iphone_standalone" | "desktop";
  readonly questions: readonly PendingQuestion[];
  readonly dropPostMessage?: boolean;
  readonly unreadable?: UnreadableConversations;
}): Promise<ReturnSceneHandle> {
  const viewport = options.device === "desktop" ? DESKTOP_VIEWPORT : IPHONE_VIEWPORT;
  setViewport(viewport.width, viewport.height);
  setWindowUrl(`${BOARD_ORIGIN}/`);
  const alertsServer = createAlertsFakeServer();
  alertsServer.setQuestions(options.questions);
  const sentMessages: SentAgentMessage[] = [];
  const sentScreenInputs: SendTerminalScreenInput[] = [];
  const sceneFetch = createSceneFetch(alertsServer, sentMessages, options.unreadable ?? "none");
  vi.stubGlobal("fetch", sceneFetch);

  const { sw, credentialStore } = await bootReturnServiceWorker({
    device: options.device,
    dropPostMessage: options.dropPostMessage === true,
  });
  const stopSwReg = startBoardServiceWorkerRegistration();
  onTestFinished(() => {
    stopSwReg();
  });

  const feed = new BoardEventFeed(boardSnapshot([COPYWRITER_AGENT, PUBLISHER_AGENT]));
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...[, streamOpts]) =>
      Promise.resolve(new QueueStream<ConversationEvent>().toIterable(streamOpts.signal)),
  };
  const apiBundle = createBoardApiClient({
    baseUrl: BOARD_ORIGIN,
    getToken: () => credentialStore.read(),
    fetch: sceneFetch,
  });

  render(
    <BoardApp
      baseUrl={BOARD_ORIGIN}
      pairingSuccessDelayMs={0}
      apiBundle={apiBundle}
      eventStreamAdapter={feed.toAdapter()}
      conversationStreamAdapter={convAdapter}
      terminalScreenStreamAdapter={createTerminalAdapter(sentScreenInputs)}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      onReload={() => undefined}
      now={() => Date.parse(SERVER_TIME)}
      deviceEnvironment={deviceEnvironmentFor(options.device)}
      locationHistory={{
        location: window.location,
        history: window.history,
        addEventListener: window.addEventListener.bind(window),
        removeEventListener: window.removeEventListener.bind(window),
      }}
    />,
  );

  const listContainer = await screen.findByTestId(
    options.device === "desktop" ? "sidebar-project-list" : "project-list",
  );
  await within(listContainer).findByTestId(`project-row-${FACTORY_PROJECT.id}`);

  const user = userEvent.setup();
  const press = async (el: HTMLElement): Promise<void> => {
    if (options.device === "desktop") await user.click(el);
    else await tap(user, el);
  };

  return {
    device: options.device,
    sentScreenInputs,
    sentMessages,
    setQuestions: (questions) => {
      alertsServer.setQuestions(questions);
    },
    openAgent: (agent) => openAgentOnBoard(options.device, agent, press),
    openSurface: (surface) => openSubSurface(surface, press),
    press,
    tapAlertViaMessage: async (questionId, agent = PUBLISHER_AGENT) => {
      await sw.deliverPush(buildWaitingPushPayload(agent, questionId));
      await sw.clickAlertAt(sw.alerts.length - 1);
    },
    tapAlertViaPickup: async (questionId, agent = PUBLISHER_AGENT) => {
      act(() => {
        setDocumentVisibility("hidden");
      });
      await sw.deliverPush(buildWaitingPushPayload(agent, questionId));
      await sw.clickAlertAt(sw.alerts.length - 1);
      act(() => {
        setDocumentVisibility("visible", true);
      });
    },
  };
}
