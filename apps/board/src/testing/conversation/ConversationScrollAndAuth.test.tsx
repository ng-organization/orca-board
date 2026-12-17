// @vitest-environment happy-dom
import {
  AgentIdSchema,
  ConversationEventSchema,
  GetConversationOutputSchema,
  type ConversationEvent,
  type Segment3BoardEvent,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState, useSyncExternalStore } from "react";
import { afterEach, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createConversationStore, type ConversationStore } from "../../conversation/session/conversation-store.ts";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import { ConversationMessageList } from "../../conversation/messages/ConversationMessageList.tsx";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
  encodeUtf8Base64,
  makeSeg3BoardSnapshot,
} from "./board-conversation-test-fixture.ts";

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

function makeReplyBlock(id: string, text: string, timestamp: string) {
  return {
    id, sessionId: "sess-1", timestamp, kind: "assistant_reply" as const,
    text, isError: false, truncated: false, outputId: null,
  };
}

function makeTestPage(
  seq: number,
  blocks: readonly ReturnType<typeof makeReplyBlock>[],
  olderCursor: string | null,
) {
  return GetConversationOutputSchema.parse({
    agentId: "m1:t1", serverTime: "2026-12-07T10:10:00.000Z", conversationSeq: seq,
    hasPreviousSessions: false, mode: "conversation", sessionId: "sess-1", isCurrentSession: true,
    blocks, olderCursor, hasMoreOlder: olderCursor !== null,
  });
}

function attachMockScrollProps(scroller: HTMLElement) {
  const state = { scrollHeight: 400, scrollTop: 100 };
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => state.scrollHeight });
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 200 });
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => state.scrollTop,
    set: (val: number) => { state.scrollTop = val; },
  });
  return state;
}

function ScrollHarness(props: {
  readonly store: ConversationStore;
  readonly onTriggerLoad: (
    onBeforePrepend?: () => void,
    onSettled?: (loaded: boolean) => void,
  ) => void;
}) {
  const snapshot = useSyncExternalStore(
    (listener) => props.store.subscribe(listener),
    () => props.store.getSnapshot(),
  );
  const [apiBundle] = useState(() =>
    createBoardApiClient({
      baseUrl: "http://127.0.0.1:47130",
      getToken: () => "tok-owner",
      fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
    }),
  );
  return (
    <ConversationMessageList
      locale="zh-CN" apiBundle={apiBundle} agentId={AgentIdSchema.parse("m1:t1")}
      snapshot={snapshot} forceScrollBottomNonce={0}
      onLoadOlder={(callbacks) => {
        props.onTriggerLoad(callbacks?.onBeforePrepend, callbacks?.onSettled);
      }}
      onOpenSession={() => undefined} onOpenTerminalFallback={() => undefined}
      onUnauthorized={() => undefined} onVersionMismatch={() => undefined}
    />
  );
}

it("preserves scroll anchor during in-flight loadOlder even when live blocks append and user scrolls", async () => {
  const user = userEvent.setup();
  const store = createConversationStore();
  store.applyInitialPage(
    makeTestPage(
      1,
      [makeReplyBlock("b3", "Third", "2026-12-07T10:01:00.000Z"), makeReplyBlock("b4", "Fourth", "2026-12-07T10:02:00.000Z")],
      "cur1.page1payload.0123456789abcdef",
    ),
  );
  let pendingBeforePrepend: (() => void) | undefined;
  let pendingSettled: ((loaded: boolean) => void) | undefined;
  render(
    <ScrollHarness
      store={store}
      onTriggerLoad={(beforePrepend, onSettled) => {
        pendingBeforePrepend = beforePrepend;
        pendingSettled = onSettled;
      }}
    />,
  );
  const scroller = screen.getByTestId("conversation-scroll");
  const metrics = attachMockScrollProps(scroller);
  fireEvent.scroll(scroller);
  await user.click(screen.getByTestId("load-older-button"));

  metrics.scrollTop = 60;
  fireEvent.scroll(scroller);
  metrics.scrollHeight = 520;
  act(() => {
    store.applyEvent(ConversationEventSchema.parse({
      kind: "conversation_blocks_appended", seq: 2, serverTime: "2026-12-07T10:03:00.000Z",
      agentId: "m1:t1", sessionId: "sess-1",
      blocks: [makeReplyBlock("b5", "Live streamed while loading older", "2026-12-07T10:03:00.000Z")],
    }));
  });
  expect(metrics.scrollTop).toBe(60);

  act(() => {
    pendingBeforePrepend?.();
    metrics.scrollHeight = 820;
    store.prependOlderPage(
      makeTestPage(
        2,
        [makeReplyBlock("b1", "First", "2026-12-07T09:59:00.000Z"), makeReplyBlock("b2", "Second", "2026-12-07T10:00:00.000Z")],
        null,
      ),
    );
    pendingSettled?.(true);
  });
  expect(metrics.scrollTop).toBe(360);
});

it("clears QueryClient memory cache and credentials when live terminal stream gets 401 UNAUTHORIZED", async () => {
  const user = userEvent.setup();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const screenStream = new QueueStream<TerminalScreenStreamEvent>();
  let watchCalls = 0;
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: createFakeSeg3Fetch(
      { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 },
      convStream,
    ),
  });
  const eventAdapter: EventStreamAdapter = { subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)) };
  const convAdapter: ConversationStreamAdapter = { subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) };
  const screenAdapter: TerminalScreenStreamAdapter = {
    watchScreen: (...args) => {
      watchCalls += 1;
      if (watchCalls >= 2) {
        return Promise.reject(new ORPCError("UNAUTHORIZED", { status: 401 }));
      }
      return Promise.resolve(screenStream.toIterable(args[1].signal));
    },
  };
  render(
    <BoardApp
      apiBundle={apiBundle} queryClient={queryClient} eventStreamAdapter={eventAdapter}
      conversationStreamAdapter={convAdapter} terminalScreenStreamAdapter={screenAdapter}
      credentialStore={credentialStore} initialLocale="zh-CN"
      now={() => Date.parse("2026-12-07T10:10:00.000Z")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(makeSeg3BoardSnapshot());
  const sidebarList = await screen.findByTestId("sidebar-project-list");
  const toggle = (await within(sidebarList).findByTestId("project-row-repo:1111111111111111")).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await waitFor(() => { expect(within(screen.getByTestId("sidebar-project-list")).getByTestId("plain-terminals-toggle-repo:1111111111111111")).toBeTruthy(); });
  queryClient.setQueryData(["cached-board-probe"], "cached-value");
  expect(queryClient.getQueryCache().getAll().length).toBeGreaterThan(0);

  const sidebar = screen.getByTestId("sidebar-project-list");
  await user.click(within(sidebar).getByTestId("plain-terminals-toggle-repo:1111111111111111"));
  await user.click(within(sidebar).getByRole("button", { name: "查看终端 dev-shell 的画面" }));
  screenStream.push({ kind: "init", cols: 120, rows: 40 });
  screenStream.push({ kind: "output", data: encodeUtf8Base64("101 dev htop\r\n") });
  await waitFor(() => { expect(screen.getByTestId("terminal-live-screen").textContent).toContain("101 dev htop"); });

  screenStream.push({ kind: "end", reason: "disconnected" });
  await waitFor(() => { expect(credentialStore.read()).toBeNull(); });
  expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
});
