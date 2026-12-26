// @vitest-environment happy-dom
import {
  AgentIdSchema,
  GetAgentQuotaOutputSchema,
  GetConversationOutputSchema,
  TerminalIdSchema,
  type AgentSummary,
  type ConversationEvent,
  type PlainTerminalSummary,
  type ProjectGroup,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { t } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState, type ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { BoardMainView, type BoardSelection } from "../../BoardMainView.tsx";
import { PageAlertStack } from "../../alerts/PageAlertStack.tsx";
import type { BoardStoreSnapshot } from "../../agents/state/board-store.ts";
import type { QuoteDraftsController } from "../../conversation/composer/composer-quote-format.ts";
import { ComposerDraftStore } from "../../conversation/delivery/composer-draft-store.ts";
import { OutboundSendStore } from "../../conversation/delivery/outbound-send-store.ts";
import { ConversationView } from "../../conversation/messages/ConversationView.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { AskDraftStore } from "../../questions/ask-user-draft.ts";
import { createQuestionStore } from "../../questions/question-store.ts";
import type { QuestionsController } from "../../questions/use-questions.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, encodeUtf8Base64 } from "../../testing/conversation/board-conversation-test-fixture.ts";
import { TerminalScreenView } from "../screen/TerminalScreenView.tsx";
import type { TerminalScreenStreamAdapter } from "../screen/terminal-screen-stream.ts";

const NOW_ISO = "2026-12-25T10:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const PROJECT_ID = "repo:1111111111111111";
const AFTER_HELD_DELAY_MS = 500;
const PAST_HELD_DELAY_MS = 400;

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
});

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function createProjectsFixture(): {
  readonly projects: readonly ProjectGroup[];
  readonly agentA: AgentSummary;
  readonly agentB: AgentSummary;
  readonly terminal: PlainTerminalSummary;
} {
  const agentA: AgentSummary = {
    id: AgentIdSchema.parse("m1:t1"),
    terminalId: TerminalIdSchema.parse("m1:t1"),
    machineCode: "m1",
    machineLabel: null,
    projectId: PROJECT_ID,
    name: "worker-alpha",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status: "idle",
    waitingKind: null,
    statusSince: NOW_ISO,
    activity: null,
    turnSeq: 1,
  };
  const agentB: AgentSummary = {
    id: AgentIdSchema.parse("m1:t2"),
    terminalId: TerminalIdSchema.parse("m1:t2"),
    machineCode: "m1",
    machineLabel: null,
    projectId: PROJECT_ID,
    name: "worker-beta",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status: "waiting",
    waitingKind: "approval",
    statusSince: NOW_ISO,
    activity: "Waiting for approval",
    turnSeq: 2,
  };
  const terminal: PlainTerminalSummary = {
    id: TerminalIdSchema.parse("m1:t9"),
    machineCode: "m1",
    machineLabel: null,
    projectId: PROJECT_ID,
    name: "shell-main",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    title: "zsh",
    command: "zsh",
    startedAt: NOW_ISO,
  };
  const projects: readonly ProjectGroup[] = [
    {
      kind: "remote_repo",
      id: PROJECT_ID,
      machineCode: null,
      name: "orca-board",
      agents: [agentA, agentB],
      terminals: [terminal],
    },
  ];
  return { projects, agentA, agentB, terminal };
}

function createRecordingTerminalAdapter(sent: string[]): TerminalScreenStreamAdapter {
  return {
    watchScreen: (...[, options]) => {
      const stream = new QueueStream<TerminalScreenStreamEvent>();
      stream.push({ kind: "init", cols: 80, rows: 24, streamId: "stream-leave-test" });
      stream.push({ kind: "output", data: encodeUtf8Base64("READY\r\n") });
      return Promise.resolve(stream.toIterable(options.signal));
    },
    sendScreenInput: (input) => {
      sent.push(input.data);
      return Promise.resolve({ bytes: new TextEncoder().encode(input.data).byteLength });
    },
  };
}

function createQuietConversationAdapter(): ConversationStreamAdapter {
  return {
    subscribeConversation: (...[, options]) =>
      Promise.resolve(new QueueStream<ConversationEvent>().toIterable(options.signal)),
  };
}

function createStubApiBundle() {
  const fetchFn: typeof globalThis.fetch = (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url, window.location.origin);
    const path = decodeURIComponent(url.pathname);
    if (path.includes("/quota/agents/")) {
      return Promise.resolve(
        new Response(
          JSON.stringify(
            GetAgentQuotaOutputSchema.parse({
              agentId: "m1:t1",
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
              fetchedAt: NOW_ISO,
              source: null,
              staleAt: null,
            }),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (path.endsWith("/conversation")) {
      return Promise.resolve(
        new Response(
          JSON.stringify(
            GetConversationOutputSchema.parse({
              agentId: "m1:t1",
              serverTime: NOW_ISO,
              conversationSeq: 1,
              hasPreviousSessions: false,
              mode: "conversation",
              sessionId: "sess-1",
              isCurrentSession: true,
              olderCursor: null,
              hasMoreOlder: false,
              blocks: [],
            }),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };
  return createBoardApiClient({
    baseUrl: window.location.origin,
    getToken: () => "tok-leave-test",
    fetch: fetchFn,
  });
}

function createStubQuestionsController(): QuestionsController {
  return {
    snapshot: createQuestionStore().getSnapshot(),
    refresh: vi.fn(),
    submitAnswer: vi.fn(),
    dismissAgentFeedback: vi.fn(),
    dismissListError: vi.fn(),
    clearPostDenyPrompt: vi.fn(),
  };
}

function createStubQuotesController(): QuoteDraftsController {
  const composer = new ComposerDraftStore();
  const ask = new AskDraftStore();
  const outbound = new OutboundSendStore(
    () => null,
    () => false,
    () => true,
  );
  return {
    unsent: {
      composer,
      ask,
      outbound,
      hasUnsent: () => false,
      clearAll: () => {
        composer.clearAll();
        ask.clearAll();
        outbound.clearAll();
      },
    },
    getQuotes: () => [],
    hasAnyQuotes: () => false,
    addQuote: vi.fn(),
    removeQuote: vi.fn(),
    markQuotesSent: vi.fn(),
    clearAll: vi.fn(),
  };
}

function getProxyTextarea(): HTMLTextAreaElement {
  const proxy = screen.getByTestId("terminal-input-proxy");
  if (!(proxy instanceof HTMLTextAreaElement)) {
    throw new Error("expected textarea terminal-input-proxy");
  }
  return proxy;
}

function holdCompositionAfterBlur(proxy: HTMLTextAreaElement, text: string): void {
  act(() => {
    proxy.focus();
  });
  fireEvent.compositionStart(proxy);
  proxy.value = text;
  fireEvent.input(proxy);
  act(() => {
    proxy.blur();
  });
  fireEvent.compositionEnd(proxy, { data: text });
}

function DelayedBoardLeaveHarness(props: {
  readonly sent: string[];
  readonly showAlertForBeta: boolean;
  readonly onSwitchStarted: (completeSwitch: () => void) => void;
}): ReactElement {
  const { projects, agentB, terminal } = createProjectsFixture();
  const [selection, setSelection] = useState<BoardSelection>({ kind: "terminal", terminalId: terminal.id });
  const [apiBundle] = useState(() => createStubApiBundle());
  const [terminalAdapter] = useState(() => createRecordingTerminalAdapter(props.sent));
  const [convAdapter] = useState(() => createQuietConversationAdapter());
  const [questionsController] = useState(() => createStubQuestionsController());
  const [quotesController] = useState(() => createStubQuotesController());
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }),
  );

  const snapshot: BoardStoreSnapshot = {
    projects,
    hasSnapshot: true,
    lastAppliedDurableSeq: 1,
    serverTimeOffsetMs: 0,
    connectionState: "connected",
    disconnectedSinceMs: null,
    hostUnreachable: false,
    errorCode: null,
    errorDetail: null,
    totalAgentCount: 2,
    waitingAgentCount: 1,
    unhandledAgentCount: 1,
    totalTerminalCount: 1,
    questionsSyncTrigger: 0,
    latestVapidRotation: null,
    pushDeliveryAlerts: [],
  };

  const startDelayedAgentSwitch = (agent: AgentSummary): void => {
    props.onSwitchStarted(() => {
      setSelection({ kind: "agent", agentId: agent.id });
    });
  };

  const alertsNode = props.showAlertForBeta ? (
    <PageAlertStack
      locale="zh-CN"
      summary={{
        kind: "single",
        item: {
          agentId: agentB.id,
          agent: agentB,
          status: "waiting",
        },
      }}
      pushDeliveryAlerts={[]}
      showEnablePushPrompt={false}
      showDeniedPushHint={false}
      canReenableOnThisDevice={() => false}
      onOpenAlertAgent={(agentId) => {
        if (agentId === agentB.id) startDelayedAgentSwitch(agentB);
      }}
      onDismissSummary={vi.fn()}
      onDismissPushDeliveryAlert={vi.fn()}
      onRequestPushPermission={vi.fn()}
    />
  ) : null;

  return (
    <QueryClientProvider client={queryClient}>
      <BoardMainView
        locale="zh-CN"
        apiBundle={apiBundle}
        conversationStreamAdapter={convAdapter}
        terminalScreenStreamAdapter={terminalAdapter}
        questionsController={questionsController}
        quotesController={quotesController}
        isAuthenticated={true}
        pairingView={<div>pairing</div>}
        activeMainPage={null}
        onOpenMainPage={vi.fn()}
        onCloseMainPage={vi.fn()}
        onToggleLocale={vi.fn()}
        isDisconnected={false}
        versionMismatch={false}
        isWideViewport={true}
        alertsNode={alertsNode}
        snapshot={snapshot}
        referenceNowMs={NOW_MS}
        selection={selection}
        onSelectAgent={startDelayedAgentSwitch}
        onMarkReadAgent={vi.fn()}
        onSelectTerminal={(nextTerm) => {
          setSelection({ kind: "terminal", terminalId: nextTerm.id });
        }}
        onClearSelection={vi.fn()}
        onUnauthorized={vi.fn()}
        onVersionMismatch={vi.fn()}
      />
    </QueryClientProvider>
  );
}

async function runDelayedLeaveCase(params: {
  readonly showAlertForBeta: boolean;
  readonly draft: string;
  readonly triggerLeave: () => void;
}): Promise<readonly string[]> {
  vi.useFakeTimers();
  const sent: string[] = [];
  let completeSwitch: (() => void) | null = null;
  const onSwitchStarted = vi.fn((finish: () => void) => {
    completeSwitch = finish;
  });

  render(
    <DelayedBoardLeaveHarness
      sent={sent}
      showAlertForBeta={params.showAlertForBeta}
      onSwitchStarted={onSwitchStarted}
    />,
  );
  await flushMicrotasks();

  holdCompositionAfterBlur(getProxyTextarea(), params.draft);
  expect(sent).toEqual([]);

  params.triggerLeave();
  expect(onSwitchStarted).toHaveBeenCalledTimes(1);

  act(() => {
    vi.advanceTimersByTime(PAST_HELD_DELAY_MS);
  });
  expect(sent).toEqual([]);

  act(() => {
    completeSwitch?.();
  });
  expect(screen.queryByTestId("terminal-input-proxy")).toBeNull();
  return sent;
}

async function mountStandaloneTerminalForHold(text: string): Promise<{
  readonly sent: string[];
  readonly proxy: HTMLTextAreaElement;
}> {
  vi.useFakeTimers();
  const sent: string[] = [];

  render(
    <TerminalScreenView
      locale="zh-CN"
      apiBundle={createStubApiBundle()}
      terminalScreenStreamAdapter={createRecordingTerminalAdapter(sent)}
      terminalId={TerminalIdSchema.parse("m1:t9")}
      titleText={t("zh-CN", "board.plain_terminal_name", { name: "shell-main" })}
      onUnauthorized={vi.fn()}
      onVersionMismatch={vi.fn()}
    />,
  );
  await flushMicrotasks();

  const proxy = getProxyTextarea();
  holdCompositionAfterBlur(proxy, text);
  act(() => {
    vi.advanceTimersByTime(100);
  });
  expect(sent).toEqual([]);
  return { sent, proxy };
}

it("discards held composition when tapping alert to leave even if unmount takes longer than 350ms", async () => {
  const sent = await runDelayedLeaveCase({
    showAlertForBeta: true,
    draft: "draft-alert",
    triggerLeave: () => {
      fireEvent.click(screen.getByTestId("page-alert-summary-open"));
    },
  });
  expect(sent).toEqual([]);
});

it("discards held composition when clicking another AI even if unmount takes longer than 350ms", async () => {
  const sent = await runDelayedLeaveCase({
    showAlertForBeta: false,
    draft: "draft-agent",
    triggerLeave: () => {
      const sidebar = screen.getByTestId("sidebar-project-list");
      fireEvent.click(within(sidebar).getByTestId("agent-open-m1:t2"));
    },
  });
  expect(sent).toEqual([]);
});

it("discards held composition immediately when clicking back from manual terminal screen in ConversationView", async () => {
  vi.useFakeTimers();
  const sent: string[] = [];
  const { agentA } = createProjectsFixture();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  render(
    <QueryClientProvider client={queryClient}>
      <ConversationView
        locale="zh-CN"
        apiBundle={createStubApiBundle()}
        conversationStreamAdapter={createQuietConversationAdapter()}
        terminalScreenStreamAdapter={createRecordingTerminalAdapter(sent)}
        questionsController={createStubQuestionsController()}
        quotesController={createStubQuotesController()}
        referenceNowMs={NOW_MS}
        agentId={agentA.id}
        agent={agentA}
        projectName="orca-board"
        onBack={vi.fn()}
        onUnauthorized={vi.fn()}
        onVersionMismatch={vi.fn()}
      />
    </QueryClientProvider>,
  );
  await flushMicrotasks();

  fireEvent.click(screen.getByTestId("conversation-menu-trigger"));
  fireEvent.click(screen.getByTestId("conversation-menu-terminal"));
  await flushMicrotasks();

  holdCompositionAfterBlur(getProxyTextarea(), "draft-back");
  expect(sent).toEqual([]);

  fireEvent.click(screen.getByTestId("conversation-subpage-back"));
  expect(screen.queryByTestId("terminal-input-proxy")).toBeNull();

  act(() => {
    vi.advanceTimersByTime(AFTER_HELD_DELAY_MS);
  });
  expect(sent).toEqual([]);
});

it("sends held composition when blurring and refocusing without leaving terminal screen", async () => {
  const { sent, proxy } = await mountStandaloneTerminalForHold("stay-back");

  act(() => {
    proxy.focus();
  });
  await flushMicrotasks();
  expect(sent).toEqual(["stay-back"]);

  act(() => {
    vi.advanceTimersByTime(AFTER_HELD_DELAY_MS);
  });
  expect(sent).toEqual(["stay-back"]);
});

it("sends held composition before key-bar button input in exact order without leaving terminal screen", async () => {
  const { sent } = await mountStandaloneTerminalForHold("key-bar");

  const enterBtn = screen.getByTestId("terminal-key-enter");
  fireEvent.pointerDown(enterBtn);
  fireEvent.mouseDown(enterBtn);
  fireEvent.pointerUp(enterBtn);
  fireEvent.mouseUp(enterBtn);
  fireEvent.click(enterBtn);

  // terminal-input-queue drains one batch per promise turn, so "\r" is sent after "key-bar" settles.
  await flushMicrotasks();
  expect(sent).toEqual(["key-bar", "\r"]);

  act(() => {
    vi.advanceTimersByTime(AFTER_HELD_DELAY_MS);
  });
  expect(sent).toEqual(["key-bar", "\r"]);
});
