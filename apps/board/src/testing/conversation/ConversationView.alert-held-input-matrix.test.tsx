// @vitest-environment happy-dom
// 全表测试：当前对话 4 种模式 × 在不在看旧会话 × 当前对话缓存 4 种状态（共 32 格）。
// 每格验证点自己的「等你」以后，真渲染出来的 terminal-input-proxy 还是不是同一个元素，
// 与 ConversationView 导出的纯函数 isTerminalScreenVisible 的判断完全一致；
// 切走一律拖过扣字的时限：输入框还是原来那个，字就送到；换掉了或没了，一个字也不送。
import {
  AgentIdSchema,
  AgentSummarySchema,
  GetAgentQuotaOutputSchema,
  GetConversationOutputSchema,
  ListConversationSessionsOutputSchema,
  type ConversationEvent,
  type GetConversationOutput,
  type SendTerminalScreenInput,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, createEvent, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { questionFocus } from "../../alerts/question-focus.ts";
import { ComposerDraftStore } from "../../conversation/delivery/composer-draft-store.ts";
import { OutboundSendStore } from "../../conversation/delivery/outbound-send-store.ts";
import {
  ConversationView,
  isTerminalScreenVisible,
  type TerminalScreenVisibilityInput,
} from "../../conversation/messages/ConversationView.tsx";
import {
  createConversationPageCache,
  type ConversationPageCache,
} from "../../conversation/session/conversation-page-cache.ts";
import type { ConversationViewMode } from "../../conversation/session/conversation-store-state.ts";
import { AskDraftStore } from "../../questions/ask-user-draft.ts";
import { createQuestionStore } from "../../questions/question-store.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import {
  CURRENT_LATEST_TEXT,
  OLD_BROKEN_BLOCK_ID,
  OLD_SESSION_ID,
  PUBLISHER_AGENT,
  resetAlertReturnScene,
} from "./alert-return-to-conversation-test-fixture.tsx";
import { QueueStream, encodeUtf8Base64 } from "./board-conversation-test-fixture.ts";

const AGENT_ID = AgentIdSchema.parse(PUBLISHER_AGENT.id);
const SERVER_TIME = "2026-12-20T09:10:00.000Z";
const CURRENT_SESSION_ID = "sess-cur";
const TERMINAL_READY_LINE = "TERM_LIVE_READY";
const DRAFT = "nihao";
const PAST_HELD_DELAY_MS = 400;
const BOARD_ORIGIN = "http://board.test";
const nothing = (): void => undefined;
const NO_QUOTES: readonly never[] = [];

type CacheState = "miss" | "empty" | "conversation" | "terminal_fallback";

interface MatrixCell {
  readonly mode: ConversationViewMode;
  readonly viewingOldSession: boolean;
  readonly cacheState: CacheState;
}

interface UnreachableCell extends MatrixCell {
  readonly reason: string;
}

const ALL_MODES: readonly ConversationViewMode[] = ["loading", "empty", "conversation", "terminal_fallback"];
const ALL_VIEWING_OLD: readonly boolean[] = [false, true];
const ALL_CACHE_STATES: readonly CacheState[] = ["miss", "empty", "conversation", "terminal_fallback"];

const UNREACHABLE_REASON_LOADING_WITH_CACHE =
  "不在看旧会话时，useConversationLifecycle 会同步调用 hydrateOrResetCurrentConversation；只要当前对话缓存命中（empty/conversation/terminal_fallback），mode 会立刻水合成缓存状态，画面不可能停留在 loading。";

const UNREACHABLE_REASON_OLD_SESSION_NO_ENTRY =
  "看着旧会话时页头没有菜单，能打开终端画面的只剩消息列表里坏掉的那一块；旧会话还没读回来或是空的，列表里没有这一块。";

const OLD_SESSION_MODES_WITHOUT_ENTRY: readonly ConversationViewMode[] = ["loading", "empty"];

const UNREACHABLE_CELLS: readonly UnreachableCell[] = [
  { mode: "loading", viewingOldSession: false, cacheState: "empty", reason: UNREACHABLE_REASON_LOADING_WITH_CACHE },
  { mode: "loading", viewingOldSession: false, cacheState: "conversation", reason: UNREACHABLE_REASON_LOADING_WITH_CACHE },
  { mode: "loading", viewingOldSession: false, cacheState: "terminal_fallback", reason: UNREACHABLE_REASON_LOADING_WITH_CACHE },
  ...OLD_SESSION_MODES_WITHOUT_ENTRY.flatMap((mode) =>
    ALL_CACHE_STATES.map((cacheState) => ({
      mode,
      viewingOldSession: true,
      cacheState,
      reason: UNREACHABLE_REASON_OLD_SESSION_NO_ENTRY,
    })),
  ),
];

function cellKey(cell: MatrixCell): string {
  return `${cell.mode}|${String(cell.viewingOldSession)}|${cell.cacheState}`;
}

const UNREACHABLE_KEYS = new Set(UNREACHABLE_CELLS.map(cellKey));

const ALL_CELLS: readonly MatrixCell[] = ALL_MODES.flatMap((mode) =>
  ALL_VIEWING_OLD.flatMap((viewingOldSession) =>
    ALL_CACHE_STATES.map((cacheState) => ({ mode, viewingOldSession, cacheState })),
  ),
);

const REACHABLE_CELLS: readonly MatrixCell[] = ALL_CELLS.filter((cell) => !UNREACHABLE_KEYS.has(cellKey(cell)));

resetAlertReturnScene();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function makePageForState(state: Exclude<CacheState, "miss">, sessionId: string | null): GetConversationOutput {
  if (state === "empty") {
    return GetConversationOutputSchema.parse({
      agentId: AGENT_ID,
      serverTime: SERVER_TIME,
      conversationSeq: 2,
      hasPreviousSessions: true,
      mode: "empty",
      sessionId: null,
      isCurrentSession: true,
      olderCursor: null,
      hasMoreOlder: false,
      blocks: [],
    });
  }
  if (state === "terminal_fallback") {
    return GetConversationOutputSchema.parse({
      agentId: AGENT_ID,
      serverTime: SERVER_TIME,
      conversationSeq: 2,
      hasPreviousSessions: true,
      mode: "terminal_fallback",
      sessionId: null,
      isCurrentSession: true,
      fallbackReason: "unreadable_format",
      terminalId: AGENT_ID,
    });
  }
  const resolvedSessionId = sessionId ?? CURRENT_SESSION_ID;
  const isCurrentSession = resolvedSessionId !== OLD_SESSION_ID;
  return GetConversationOutputSchema.parse({
    agentId: AGENT_ID,
    serverTime: SERVER_TIME,
    conversationSeq: isCurrentSession ? 2 : 1,
    hasPreviousSessions: true,
    mode: "conversation",
    sessionId: resolvedSessionId,
    isCurrentSession,
    olderCursor: null,
    hasMoreOlder: false,
    blocks: isCurrentSession
      ? [{
          id: "b-cur-latest",
          sessionId: resolvedSessionId,
          timestamp: SERVER_TIME,
          kind: "assistant_reply",
          text: CURRENT_LATEST_TEXT,
          isError: false,
          truncated: false,
          outputId: null,
        }]
      : [{ id: OLD_BROKEN_BLOCK_ID, sessionId: resolvedSessionId, timestamp: SERVER_TIME, kind: "unreadable", count: 1 }],
  });
}

function applyCacheState(cache: ConversationPageCache, cacheState: CacheState): void {
  if (cacheState === "miss") cache.delete(AGENT_ID);
  else cache.set(AGENT_ID, makePageForState(cacheState, CURRENT_SESSION_ID));
}

function replyForMode(mode: ConversationViewMode, sessionId: string | null): Response | Promise<Response> {
  if (mode === "loading") return new Promise<Response>(() => undefined);
  return jsonResponse(makePageForState(mode, sessionId));
}

function createMatrixFetch(cell: MatrixCell): typeof globalThis.fetch {
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url, BOARD_ORIGIN);
    const path = decodeURIComponent(url.pathname);
    if (path === `/api/quota/agents/${AGENT_ID}`) {
      return Promise.resolve(jsonResponse(GetAgentQuotaOutputSchema.parse({
        agentId: AGENT_ID,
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
      })));
    }
    if (path === `/api/agents/${AGENT_ID}/conversation/sessions`) {
      return Promise.resolve(jsonResponse(ListConversationSessionsOutputSchema.parse({
        agentId: AGENT_ID,
        serverTime: SERVER_TIME,
        currentSessionId: CURRENT_SESSION_ID,
        sessions: [
          { sessionId: OLD_SESSION_ID, order: 1, startedAt: SERVER_TIME, lastActivityAt: SERVER_TIME, title: "old", isCurrent: false },
          { sessionId: CURRENT_SESSION_ID, order: 2, startedAt: SERVER_TIME, lastActivityAt: SERVER_TIME, title: "cur", isCurrent: true },
        ],
      })));
    }
    if (path === `/api/agents/${AGENT_ID}/conversation`) {
      return Promise.resolve(replyForMode(cell.mode, url.searchParams.get("sessionId")));
    }
    return Promise.resolve(jsonResponse({ message: "not found" }));
  };
}

function createTerminalAdapter(sentScreenInputs: SendTerminalScreenInput[]): TerminalScreenStreamAdapter {
  return {
    watchScreen: (...[, options]) => {
      const stream = new QueueStream<TerminalScreenStreamEvent>();
      stream.push({ kind: "init", cols: 80, rows: 24, streamId: "stream-matrix" });
      stream.push({ kind: "output", data: encodeUtf8Base64(`${TERMINAL_READY_LINE}\r\n`) });
      return Promise.resolve(stream.toIterable(options.signal));
    },
    sendScreenInput: (input) => {
      sentScreenInputs.push(input);
      return Promise.resolve({ bytes: new TextEncoder().encode(input.data).byteLength });
    },
  };
}

/** 点下去先按眼前这段对话重画一次，再换到当前对话：两次都是终端画面，输入框才是原来那个。 */
function expectSameInputAfterClick(cell: MatrixCell): boolean {
  const beforeSwitch = isTerminalScreenVisible({ manualTerminalMode: false, sessionsOpen: false, mode: cell.mode, fallbackTerminalId: AGENT_ID });
  return beforeSwitch && isTerminalScreenVisible(computeExpectedStateAfterClick(cell));
}

function computeExpectedStateAfterClick(cell: MatrixCell): TerminalScreenVisibilityInput {
  if (!cell.viewingOldSession) {
    return {
      manualTerminalMode: false,
      sessionsOpen: false,
      mode: cell.mode,
      fallbackTerminalId: AGENT_ID,
    };
  }
  const nextMode: ConversationViewMode = cell.cacheState === "miss" ? "loading" : cell.cacheState;
  return {
    manualTerminalMode: false,
    sessionsOpen: false,
    mode: nextMode,
    fallbackTerminalId: AGENT_ID,
  };
}

function finishComposition(proxy: HTMLTextAreaElement): void {
  act(() => {
    proxy.blur();
  });
  const ended = createEvent.compositionEnd(proxy);
  Object.defineProperty(ended, "data", { value: DRAFT });
  fireEvent(proxy, ended);
}

async function mountMatrixScene(cell: MatrixCell): Promise<{
  readonly proxy: HTMLTextAreaElement;
  readonly received: () => readonly string[];
}> {
  const sentScreenInputs: SendTerminalScreenInput[] = [];
  const cache = createConversationPageCache();
  const events = new QueueStream<ConversationEvent>();
  const agent = AgentSummarySchema.parse({
    id: AGENT_ID,
    terminalId: AGENT_ID,
    machineCode: "m1",
    machineLabel: null,
    projectId: PUBLISHER_AGENT.project.id,
    name: PUBLISHER_AGENT.name,
    provider: "claude_code",
    status: "waiting",
    waitingKind: "approval",
    turnSeq: 3,
    statusSince: SERVER_TIME,
    activity: null,
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
  });
  const outbound = new OutboundSendStore(() => agent);
  const unsent = { composer: new ComposerDraftStore(), ask: new AskDraftStore(), outbound, hasUnsent: () => false, clearAll: nothing };
  const apiBundle = createBoardApiClient({ baseUrl: BOARD_ORIGIN, getToken: () => "tok-matrix", fetch: createMatrixFetch(cell) });

  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConversationView
        locale="zh-CN"
        apiBundle={apiBundle}
        agentId={AGENT_ID}
        agent={agent}
        referenceNowMs={Date.parse(SERVER_TIME)}
        conversationCache={cache}
        conversationStreamAdapter={{ subscribeConversation: (...[, options]) => Promise.resolve(events.toIterable(options.signal)) }}
        terminalScreenStreamAdapter={createTerminalAdapter(sentScreenInputs)}
        questionsController={{
          snapshot: createQuestionStore().getSnapshot(),
          refresh: nothing,
          submitAnswer: nothing,
          dismissAgentFeedback: nothing,
          dismissListError: nothing,
          clearPostDenyPrompt: nothing,
        }}
        quotesController={{
          getQuotes: () => NO_QUOTES,
          addQuote: nothing,
          removeQuote: nothing,
          markQuotesSent: nothing,
          clearAll: nothing,
          unsent,
        }}
        onBack={nothing}
        onUnauthorized={nothing}
        onVersionMismatch={nothing}
      />
    </QueryClientProvider>,
  );

  if (cell.viewingOldSession) {
    fireEvent.click(await screen.findByTestId("conversation-menu-trigger"));
    fireEvent.click(await screen.findByTestId("conversation-menu-sessions"));
    fireEvent.click(await screen.findByTestId(`session-item-${OLD_SESSION_ID}`));
    await screen.findByTestId("conversation-subpage-back");
  }

  if (cell.mode === "conversation" && cell.viewingOldSession) {
    const brokenBlock = await screen.findByTestId(`block-unreadable-${OLD_BROKEN_BLOCK_ID}`);
    fireEvent.click(within(brokenBlock).getByRole("button"));
  } else if (cell.mode !== "terminal_fallback") {
    fireEvent.click(await screen.findByTestId("conversation-menu-trigger"));
    fireEvent.click(await screen.findByTestId("conversation-menu-terminal"));
  }

  const proxy = await screen.findByTestId("terminal-input-proxy");
  if (!(proxy instanceof HTMLTextAreaElement)) throw new Error("expected textarea terminal-input-proxy");

  // 在点「等你」之前把当前对话缓存精准设成这一格要测的状态。
  applyCacheState(cache, cell.cacheState);

  vi.useFakeTimers();
  act(() => {
    proxy.focus();
  });
  fireEvent.compositionStart(proxy);
  proxy.value = DRAFT;
  fireEvent.input(proxy);
  finishComposition(proxy);

  return { proxy, received: () => sentScreenInputs.map((item) => item.data) };
}

it("全表 32 格都有归属：21 格真渲染验证，11 格写明画面上到不了的原因", () => {
  expect(ALL_CELLS).toHaveLength(32);
  expect(REACHABLE_CELLS).toHaveLength(21);
  expect(UNREACHABLE_CELLS).toHaveLength(11);
  for (const unreachable of UNREACHABLE_CELLS) {
    expect(unreachable.reason.length).toBeGreaterThan(0);
  }
});

it.each(REACHABLE_CELLS)(
  "mode=$mode viewingOld=$viewingOldSession cache=$cacheState：点自己的等你后终端画面与 isTerminalScreenVisible 一致",
  async (cell) => {
    const { proxy, received } = await mountMatrixScene(cell);
    const expectedStays = expectSameInputAfterClick(cell);

    // act 没收尾之前 React 不换画面：把切走拖到扣字的时限以后，漏丢的字就会送出去。
    await act(async () => {
      questionFocus.followAlert({ agentId: AGENT_ID, focus: "waiting", questionId: null });
      await vi.advanceTimersByTimeAsync(PAST_HELD_DELAY_MS);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PAST_HELD_DELAY_MS);
    });

    const currentProxy = screen.queryByTestId("terminal-input-proxy");
    expect(currentProxy === proxy, `mode=${cell.mode} viewingOld=${String(cell.viewingOldSession)} cache=${cell.cacheState}`).toBe(expectedStays);
    expect(received()).toEqual(expectedStays ? [DRAFT] : []);
  },
);
