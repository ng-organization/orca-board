// @vitest-environment happy-dom
// 验收测试：整页刷新后回到原先看着的对话或普通终端，接口版本对不上而任意对话还有未发内容时暂缓自动刷新，
// 同一页面连续碰到两次接口版本变化都能自动换新且换不过来时不死循环；手机与电脑两种视口共测。
import {
  CONTRACT_VERSION,
  Segment5BoardEventSchema,
  parseJson,
  type AgentId,
  type AgentSummary,
  type ConversationEvent,
  type PendingQuestion,
  type PlainTerminalSummary,
  type Segment5BoardEvent,
  type TerminalId,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { ORPCError } from "@orpc/client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { z } from "zod";
import { BoardApp } from "../../BoardApp.tsx";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import {
  buildOverviewAlertNavigateUrl,
  writePendingAlertClick,
} from "../../alerts/service-worker-alert-cache.ts";
import {
  findTextNode,
  fireMouseSelection,
  getQuoteButton,
  pressQuoteButton,
  selectSubstring,
} from "../../conversation/messages/quote-selection-test-fixture.tsx";
import { createBrowserCredentialStore, type CredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { BoardEventFeed } from "../board-alerts/board-alerts-render-test-fixture.tsx";
import { createFakeCacheStorage } from "../board-alerts/board-alerts-service-worker-test-fixture.ts";
import { expectStillNoReload } from "../board-shell/ask-draft-version-update-test-fixture.tsx";
import {
  build,
  expectNoAlerts,
  flushAsync,
  foregroundAndSettle,
  installHealthStub,
  resetBrowserState,
  tapWithFinger,
  waitForBaseline,
  type HealthReply,
  type HealthStub,
} from "../board-shell/foreground-version-update-test-fixture.tsx";
import {
  blockBrowserStorages,
  restoreBrowserStorages,
  watchUncaughtErrors,
} from "../board-shell/storage-blocked-test-fixture.tsx";
import {
  attachImage,
  enterView,
  leaveView,
  letRetriesRun,
  makeTwoStepCard,
  typeInAskCard,
  typeInComposer,
} from "../unsent-drafts/unsent-drafts-test-fixture.tsx";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
  encodeUtf8Base64,
} from "./board-conversation-test-fixture.ts";
import { createFakeSeg5Fetch, type FakeSeg5ServerState } from "./board-questions-test-fixture.ts";
import {
  CODER_ID,
  HELPER_ID,
  VIEWPORTS,
  findComposerTextarea,
  makeAskCard,
} from "./composer-draft-test-fixture.tsx";

const BOARD_ORIGIN = "https://board.nebula.example";
const PROJECT_ID = "repo:1111111111111111";
const PROJECT_NAME = "nebula-site";
const CEDAR_NAME = "cedar-scribe";
const MAPLE_NAME = "maple-runner";
const TERMINAL_ID: TerminalId = "m1:t9";
const TERMINAL_NAME = "ops-shell";
const TERMINAL_TITLE = "zsh ~/nebula-site";
const SERVER_TIME = "2026-12-20T10:10:00.000Z";
const MAPLE_REPLY_TEXT = "Migration script verified";
const CEDAR_ACTIVITY_TEXT = "Polishing layout";
const REAL_DRAFT = "**结论。**后文接着核对接口升级，全角标点：逗号、问号？还有 mixed 中英 text（括号）……";
const SEND_BODY_SCHEMA = z.object({
  text: z.string(),
  messageId: z.string(),
  expectedStatus: z.string(),
});

type View = (typeof VIEWPORTS)[number];
type Press = (el: HTMLElement) => void;

const DESKTOP_VIEW: View = { name: "desktop", width: 1280, height: 800 };

const ZH_HOLD_COPY = {
  cannotSend: /无法发送|不能发送|无法送出|不能送出|发不出|送不出/u,
  copyFirst: /复制/u,
  reloading: /正在刷新/u,
  button: /刷新/u,
};

const EN_HOLD_COPY = {
  cannotSend: /cannot send|can't send|cannot be sent|can't be sent|unable to send|will not send|won't send/iu,
  copyFirst: /copy/iu,
  reloading: /reloading/iu,
  button: /reload|refresh/iu,
};

let activeReloadSpy: Mock<() => void> | null = null;

function spyPageReload(): Mock<() => void> {
  return vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
}

function ensureReloadSpy(): Mock<() => void> {
  if (activeReloadSpy === null) {
    activeReloadSpy = spyPageReload();
  }
  return activeReloadSpy;
}

function setFakeWindowUrl(url: string): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setUrl: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setURL") : undefined;
  if (typeof setUrl !== "function") throw new Error("happy-dom setURL missing");
  Reflect.apply(setUrl, api, [url]);
}

function versionHealthReply(contractVersion: string | null, buildId: string | null): HealthReply {
  return {
    kind: "json",
    body: {
      ok: true,
      ...(contractVersion !== null ? { contractVersion } : {}),
      ...(buildId !== null ? { buildId } : {}),
    },
  };
}

function makeContractMismatchError(serverVersion: string | null): ORPCError<string, unknown> {
  if (serverVersion !== null) {
    return new ORPCError("CONTRACT_VERSION_MISMATCH", {
      status: 426,
      message: "CONTRACT_VERSION_MISMATCH",
      data: { params: { clientVersion: CONTRACT_VERSION, serverVersion }, retryable: false },
    });
  }
  return new ORPCError("CONTRACT_VERSION_MISMATCH", {
    status: 426,
    message: "CONTRACT_VERSION_MISMATCH",
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

interface RosterOptions {
  readonly pinCedar?: boolean;
  readonly omitAgentIds?: readonly AgentId[];
  readonly omitTerminal?: boolean;
  readonly cedarStatus?: "idle" | "new_reply";
}

function buildRoster(options: RosterOptions = {}): {
  readonly agents: AgentSummary[];
  readonly terminals: PlainTerminalSummary[];
} {
  const omit = new Set<string>(options.omitAgentIds ?? []);
  const cedar: AgentSummary = {
    id: CODER_ID,
    terminalId: CODER_ID,
    machineCode: "m1",
    machineLabel: null,
    projectId: PROJECT_ID,
    name: CEDAR_NAME,
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status: options.cedarStatus ?? "idle",
    waitingKind: null,
    statusSince: "2026-12-20T10:02:00.000Z",
    activity: CEDAR_ACTIVITY_TEXT,
    turnSeq: 2,
    ...(options.pinCedar === true ? { pinnedAt: "2026-12-20T09:00:00.000Z" } : {}),
  };
  const maple: AgentSummary = {
    id: HELPER_ID,
    terminalId: HELPER_ID,
    machineCode: "m1",
    machineLabel: null,
    projectId: PROJECT_ID,
    name: MAPLE_NAME,
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status: "idle",
    waitingKind: null,
    statusSince: "2026-12-20T10:03:00.000Z",
    activity: null,
    turnSeq: 1,
  };
  const terminal: PlainTerminalSummary = {
    id: TERMINAL_ID,
    machineCode: "m1",
    machineLabel: null,
    projectId: PROJECT_ID,
    name: TERMINAL_NAME,
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    title: TERMINAL_TITLE,
    command: "htop",
    startedAt: "2026-12-20T10:00:00.000Z",
  };
  return {
    agents: [cedar, maple].filter((a) => !omit.has(a.id)),
    terminals: options.omitTerminal === true ? [] : [terminal],
  };
}

function buildSnapshotEvent(seq: number, roster: ReturnType<typeof buildRoster>): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "snapshot",
    seq,
    serverTime: SERVER_TIME,
    reason: "initial",
    projects: [
      {
        kind: "remote_repo",
        id: PROJECT_ID,
        machineCode: null,
        name: PROJECT_NAME,
        agents: roster.agents,
        terminals: roster.terminals,
      },
    ],
  });
}

interface ReloadableBackendState {
  sendMode: "ok" | "down" | "gone";
  mismatchServerVersion: string | null;
  streamMismatchOnConnect: boolean;
  questionsMismatch: boolean;
  cedarMarkReadCalls: number;
  eventSeq: number;
  readonly questionsState: FakeSeg5ServerState;
}

function buildMapleConversationResponse(): Response {
  return jsonResponse({
    agentId: HELPER_ID,
    serverTime: SERVER_TIME,
    conversationSeq: 1,
    hasPreviousSessions: false,
    mode: "conversation",
    sessionId: "sess-maple",
    isCurrentSession: true,
    blocks: [{
      id: "b-maple-1",
      sessionId: "sess-maple",
      timestamp: "2026-12-20T10:04:00.000Z",
      kind: "assistant_reply",
      text: MAPLE_REPLY_TEXT,
      isError: false,
      truncated: false,
      outputId: null,
    }],
    olderCursor: null,
    hasMoreOlder: false,
  });
}

async function handleSendPost(req: Request, path: string, backend: ReloadableBackendState): Promise<Response> {
  const agentId = /^\/api\/agents\/([^/]+)\/messages$/u.exec(path)?.[1] ?? CODER_ID;
  const body = parseJson(await req.text(), SEND_BODY_SCHEMA);
  if (backend.sendMode === "down") {
    return jsonResponse(
      { defined: true, status: 503, code: "TERMINAL_NOT_READY", message: "TERMINAL_NOT_READY", data: { params: { agentId }, retryable: true } },
      503,
    );
  }
  if (backend.sendMode === "gone") {
    return jsonResponse(
      { defined: true, status: 404, code: "AGENT_NOT_FOUND", message: "AGENT_NOT_FOUND", data: { params: { agentId }, retryable: false } },
      404,
    );
  }
  return jsonResponse({
    messageId: body.messageId,
    agentId,
    deliveryState: "delivered",
    deliveryTracking: "tracked",
    sentAt: SERVER_TIME,
    imageCount: 0,
  });
}

async function routePostOverride(
  req: Request,
  path: string,
  backend: ReloadableBackendState,
): Promise<Response | null> {
  if (path === "/api/alerts/opened") return jsonResponse({ recorded: true });
  if (path === `/api/agents/${CODER_ID}/read`) {
    backend.cedarMarkReadCalls += 1;
    return jsonResponse({ agentId: CODER_ID, readUpToTurn: 2, status: "idle", changed: true });
  }
  if (/^\/api\/agents\/[^/]+\/messages$/u.test(path)) {
    return handleSendPost(req, path, backend);
  }
  return null;
}

function createReloadableFetch(backend: ReloadableBackendState): typeof globalThis.fetch {
  const seg3 = createFakeSeg3Fetch(
    { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 },
    new QueueStream<ConversationEvent>(),
  );
  const seg5 = createFakeSeg5Fetch(backend.questionsState);
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(req.url).pathname);
    if (path === "/health") return globalThis.fetch(input, init);
    if (path === "/api/board/settings") return jsonResponse({ defaultLocale: null });
    if (path.startsWith("/api/questions")) {
      if (backend.questionsMismatch) {
        return jsonResponse(
          { defined: true, status: 426, code: "CONTRACT_VERSION_MISMATCH", message: "CONTRACT_VERSION_MISMATCH", data: { params: {}, retryable: false } },
          426,
        );
      }
      return seg5(req);
    }
    if (req.method === "POST") {
      const overridden = await routePostOverride(req, path, backend);
      if (overridden !== null) return overridden;
    }
    if (path === `/api/agents/${HELPER_ID}/conversation`) return buildMapleConversationResponse();
    return seg3(req);
  };
}

function pressForView(view: View): Press {
  return view.name === "phone" ? tapWithFinger : (el: HTMLElement): void => { fireEvent.click(el); };
}

async function resolveVisibleProjectList(press: Press): Promise<HTMLElement> {
  const drawerBtn = screen.queryByTestId("mobile-drawer-trigger");
  if (drawerBtn === null) return screen.findByTestId(/^(sidebar-)?project-list$/u);
  press(drawerBtn);
  return within(await screen.findByRole("dialog")).findByTestId(/^(sidebar-)?project-list$/u);
}

async function expandProjectInList(list: HTMLElement, press: Press): Promise<void> {
  const row = await within(list).findByTestId(`project-row-${PROJECT_ID}`);
  const toggle = row.querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) press(toggle);
}

async function selectAgentInBoard(agentId: AgentId, press: Press): Promise<void> {
  const list = await resolveVisibleProjectList(press);
  await expandProjectInList(list, press);
  press(await within(list).findByTestId(`agent-open-${agentId}`));
  await waitFor(() => { expect(screen.queryByRole("dialog")).toBeNull(); });
  await screen.findByTestId("conversation-view");
}

async function selectPlainTerminalInBoard(press: Press): Promise<void> {
  const list = await resolveVisibleProjectList(press);
  await expandProjectInList(list, press);
  const toggle = await within(list).findByTestId(`plain-terminals-toggle-${PROJECT_ID}`);
  if (toggle.getAttribute("aria-expanded") === "false") press(toggle);
  press(await within(list).findByRole("button", { name: `查看终端 ${TERMINAL_NAME} 的画面` }));
  await waitFor(() => { expect(screen.queryByRole("dialog")).toBeNull(); });
  await screen.findByTestId("terminal-screen-view");
}

function pushQuestionToFeed(
  feed: BoardEventFeed,
  backend: ReloadableBackendState,
  roster: ReturnType<typeof buildRoster>,
  question: PendingQuestion,
): void {
  backend.questionsState.questions = [...backend.questionsState.questions, question];
  const target = question.agentId !== null ? roster.agents.find((a) => a.id === question.agentId) : undefined;
  if (target !== undefined) {
    backend.eventSeq += 1;
    feed.push(Segment5BoardEventSchema.parse({
      kind: "agent_upserted",
      seq: backend.eventSeq,
      serverTime: SERVER_TIME,
      project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: PROJECT_NAME },
      agent: {
        ...target,
        status: "waiting",
        waitingKind: question.kind === "approval" ? "approval" : "answer",
      },
    }));
  }
  backend.eventSeq += 1;
  feed.push(Segment5BoardEventSchema.parse({
    kind: "questions_changed",
    seq: backend.eventSeq,
    serverTime: SERVER_TIME,
    pendingCount: backend.questionsState.questions.length,
    changeKind: "registered",
    questionId: null,
  }));
}

interface MountSceneOptions {
  readonly view: View;
  readonly locale?: Locale;
  readonly roster?: RosterOptions;
  readonly search?: string;
  readonly streamMismatchOnConnect?: boolean;
  readonly mismatchServerVersion?: string | null;
}

interface ReloadPageOptions {
  readonly roster?: RosterOptions;
  readonly search?: string;
  readonly streamMismatchOnConnect?: boolean;
  readonly mismatchServerVersion?: string | null;
}

interface ReloadableScene {
  readonly health: HealthStub;
  readonly reloadSpy: Mock<() => void>;
  readonly backend: ReloadableBackendState;
  readonly credentialStore: CredentialStore;
  readonly press: Press;
  readonly openAgent: (agentId: AgentId) => Promise<void>;
  readonly openPlainTerminal: () => Promise<void>;
  readonly popQuestion: (question: PendingQuestion) => void;
  readonly triggerStreamVersionMismatch: (serverVersion: string | null, buildId?: string | null) => void;
  readonly triggerUnauthorized: () => void;
  readonly reloadPage: (options?: ReloadPageOptions) => void;
}

function buildSceneEventAdapter(feed: BoardEventFeed, backend: ReloadableBackendState): EventStreamAdapter {
  return {
    subscribeEvents: (input, opts) => {
      if (backend.streamMismatchOnConnect) {
        return Promise.reject(makeContractMismatchError(backend.mismatchServerVersion));
      }
      return feed.toAdapter().subscribeEvents(input, opts);
    },
  };
}

function mountSingleBoardRender(params: {
  readonly search: string;
  readonly locale: Locale;
  readonly credentialStore: CredentialStore;
  readonly backend: ReloadableBackendState;
  readonly feed: BoardEventFeed;
}): { readonly unmount: () => void } {
  setFakeWindowUrl(`${BOARD_ORIGIN}/${params.search}`);
  const loc = { pathname: "/", search: params.search, hash: "" };
  const apiBundle = createBoardApiClient({
    baseUrl: BOARD_ORIGIN,
    getToken: () => params.credentialStore.read(),
    fetch: createReloadableFetch(params.backend),
  });
  const view = render(
    <BoardApp
      baseUrl={BOARD_ORIGIN}
      credentialStore={params.credentialStore}
      initialLocale={params.locale}
      now={() => Date.now()}
      apiBundle={apiBundle}
      eventStreamAdapter={buildSceneEventAdapter(params.feed, params.backend)}
      conversationStreamAdapter={{
        subscribeConversation: (...args) => Promise.resolve(new QueueStream<ConversationEvent>().toIterable(args[1].signal)),
      }}
      terminalScreenStreamAdapter={{
        watchScreen: (...args) => {
          const stream = new QueueStream<TerminalScreenStreamEvent>();
          stream.push({ kind: "init", cols: 120, rows: 40 });
          stream.push({ kind: "output", data: encodeUtf8Base64("PID COMMAND\r\n201 htop\r\n") });
          return Promise.resolve(stream.toIterable(args[1].signal));
        },
      }}
      locationHistory={{
        location: loc,
        history: {
          replaceState: (...args) => {
            const parsed = new URL(String(args[2] ?? "/"), BOARD_ORIGIN);
            loc.pathname = parsed.pathname;
            loc.search = parsed.search;
            loc.hash = parsed.hash;
          },
        },
      }}
    />,
  );
  return { unmount: () => { view.unmount(); } };
}

function mountReloadableScene(options: MountSceneOptions): ReloadableScene {
  const health = installHealthStub(versionHealthReply(CONTRACT_VERSION, "b1"));
  const reloadSpy = ensureReloadSpy();
  reloadSpy.mockClear();
  const press = pressForView(options.view);
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-device-nebula");
  const locale = options.locale ?? "zh-CN";
  const backend: ReloadableBackendState = {
    sendMode: "ok",
    mismatchServerVersion: options.mismatchServerVersion ?? null,
    streamMismatchOnConnect: options.streamMismatchOnConnect === true,
    questionsMismatch: false,
    cedarMarkReadCalls: 0,
    eventSeq: 1,
    questionsState: { questions: [], listCalls: 0, answerCalls: [] },
  };
  let activeRoster = buildRoster(options.roster);
  let activeFeed = new BoardEventFeed(buildSnapshotEvent(backend.eventSeq, activeRoster));
  let current = mountSingleBoardRender({
    search: options.search ?? "",
    locale,
    credentialStore,
    backend,
    feed: activeFeed,
  });

  return {
    health,
    reloadSpy,
    backend,
    credentialStore,
    press,
    openAgent: (agentId) => selectAgentInBoard(agentId, press),
    openPlainTerminal: () => selectPlainTerminalInBoard(press),
    popQuestion: (question) => { pushQuestionToFeed(activeFeed, backend, activeRoster, question); },
    triggerStreamVersionMismatch: (serverVersion, buildId = null) => {
      backend.mismatchServerVersion = serverVersion;
      health.reply = versionHealthReply(serverVersion, buildId);
      act(() => { activeFeed.failCurrent(makeContractMismatchError(serverVersion)); });
    },
    triggerUnauthorized: () => {
      act(() => { activeFeed.failCurrent(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" })); });
    },
    reloadPage: (next = {}) => {
      current.unmount();
      if (next.roster !== undefined) activeRoster = buildRoster(next.roster);
      if (next.streamMismatchOnConnect !== undefined) backend.streamMismatchOnConnect = next.streamMismatchOnConnect;
      if (next.mismatchServerVersion !== undefined) backend.mismatchServerVersion = next.mismatchServerVersion;
      backend.eventSeq += 1;
      activeFeed = new BoardEventFeed(buildSnapshotEvent(backend.eventSeq, activeRoster));
      current = mountSingleBoardRender({
        search: next.search ?? "",
        locale,
        credentialStore,
        backend,
        feed: activeFeed,
      });
    },
  };
}

function dumpDomStorages(): string {
  const parts: string[] = [];
  for (const [label, storage] of [
    ["local", globalThis.localStorage],
    ["session", globalThis.sessionStorage],
  ] as const) {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i) ?? "";
      parts.push(`${label}:${key}=${storage.getItem(key) ?? ""}`);
    }
  }
  return parts.join("\n");
}

function findVisibleBanners(): readonly HTMLElement[] {
  return [...screen.queryAllByRole("alert"), ...screen.queryAllByRole("status")];
}

async function findHoldMismatchBanner(copy: typeof ZH_HOLD_COPY): Promise<HTMLElement> {
  return waitFor(() => {
    const matched = findVisibleBanners().find(
      (el) => copy.cannotSend.test(el.textContent) && copy.copyFirst.test(el.textContent),
    );
    if (matched === undefined) throw new Error("version mismatch hold banner not shown");
    return matched;
  });
}

function makeMapleQuestion(id: string): PendingQuestion {
  return {
    ...makeAskCard(id, false),
    agentId: HELPER_ID,
    agentName: MAPLE_NAME,
    projectId: PROJECT_ID,
    projectName: PROJECT_NAME,
  };
}

/** 从现在起 /health 先压着不回，release 以后才照平常回答。 */
function holdHealthReplies(): { readonly release: () => void } {
  const answer = globalThis.fetch;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    await gate;
    return answer(input, init);
  });
  return { release: () => { release(); } };
}

function openConversationText(): string {
  return screen.queryByTestId("conversation-view")?.textContent ?? "";
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  resetBrowserState();
  setFakeWindowUrl(`${BOARD_ORIGIN}/`);
  activeReloadSpy = spyPageReload();
});

afterEach(() => {
  cleanup();
  leaveView();
  restoreBrowserStorages();
  resetBrowserState();
  activeReloadSpy = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe.each(VIEWPORTS)("$name $width×$height", (view) => {
  beforeEach(() => { enterView(view); });

  it("整页刷新后必须回到刷新前正看着的对话，不被默认置顶项抢走——选中非置顶对话后无论是手动刷新、切回前台发现新构建自动刷新还是接口版本变化自动刷新，重开后都回到该对话", async () => {
    const scene = mountReloadableScene({ view, roster: { pinCedar: true } });
    await waitForBaseline(scene.health);
    await scene.openAgent(HELPER_ID);
    await screen.findByText(MAPLE_REPLY_TEXT);

    scene.reloadPage({ roster: { pinCedar: true } });
    await waitFor(() => {
      expect(screen.getByTestId("conversation-view").textContent).toContain(MAPLE_NAME);
    });
    expect(screen.getByTestId("conversation-view").textContent).toContain(MAPLE_REPLY_TEXT);

    await waitForBaseline(scene.health);
    await foregroundAndSettle(scene.health, build("b2"), "visibilitychange");
    await waitFor(() => { expect(scene.reloadSpy).toHaveBeenCalledTimes(1); });
    scene.reloadPage({ roster: { pinCedar: true } });
    await waitFor(() => {
      expect(screen.getByTestId("conversation-view").textContent).toContain(MAPLE_NAME);
    });

    scene.triggerStreamVersionMismatch("contract-v2", "b3");
    await waitFor(() => { expect(scene.reloadSpy).toHaveBeenCalledTimes(2); });
    scene.reloadPage({ roster: { pinCedar: true } });
    await waitFor(() => {
      expect(screen.getByTestId("conversation-view").textContent).toContain(MAPLE_NAME);
    });
  });

  it("整页刷新后必须回到刷新前正看着的普通终端——展开并打开普通终端后刷新仍落回该终端画面", async () => {
    const scene = mountReloadableScene({ view });
    await scene.openPlainTerminal();
    expect(screen.getByTestId("terminal-screen-view").textContent).toContain(TERMINAL_NAME);

    scene.reloadPage();
    await waitFor(() => {
      expect(screen.getByTestId("terminal-screen-view").textContent).toContain(TERMINAL_NAME);
    });
  });

  it("浏览器存储只记录目标编号且随凭证失效一并清除，绝不写入名字、对话正文或未发草稿——打开对话并输入草稿时存储里仅有编号而无名字正文草稿，收到 401 退出后编号同步清空", async () => {
    const draftProbe = "草稿私密探针_不落盘_619";
    const scene = mountReloadableScene({ view });
    await scene.openAgent(HELPER_ID);
    await screen.findByText(MAPLE_REPLY_TEXT);
    const textarea = await findComposerTextarea();
    fireEvent.change(textarea, { target: { value: draftProbe } });

    const beforeReloadDump = dumpDomStorages();
    expect(beforeReloadDump, "刷新前在浏览器存储里记下了当前对话编号").toContain(HELPER_ID);
    for (const forbidden of [
      CEDAR_NAME,
      MAPLE_NAME,
      PROJECT_NAME,
      TERMINAL_NAME,
      TERMINAL_TITLE,
      MAPLE_REPLY_TEXT,
      CEDAR_ACTIVITY_TEXT,
      draftProbe,
    ]) {
      expect(beforeReloadDump, `存储里绝不能出现 ${forbidden}`).not.toContain(forbidden);
    }

    scene.triggerUnauthorized();
    await screen.findByTestId("auth-required");
    expect(dumpDomStorages(), "401 撤掉凭证时记着的对话编号一起清掉").not.toContain(HELPER_ID);
  });

  it("刷新前选中的对话已不存在时必须按未选中状态打开且不报错，并清掉已失效的编号——原对话退出后刷新落回未选中界面、清除存储编号，后续该对话再出现也不自动乱跳", async () => {
    const scene = mountReloadableScene({ view });
    await scene.openAgent(HELPER_ID);
    await screen.findByText(MAPLE_REPLY_TEXT);
    expect(dumpDomStorages()).toContain(HELPER_ID);

    scene.reloadPage({ roster: { omitAgentIds: [HELPER_ID] } });
    await screen.findByTestId(/^(sidebar-)?project-list$/u);
    await flushAsync();

    expect(screen.queryByTestId("conversation-view")).toBeNull();
    expect(screen.queryByTestId("terminal-screen-view")).toBeNull();
    expectNoAlerts();
    expect(dumpDomStorages(), "目标对话不在了以后要把失效编号从存储清掉").not.toContain(HELPER_ID);

    scene.reloadPage({ roster: {} });
    await screen.findByTestId(/^(sidebar-)?project-list$/u);
    await flushAsync();
    expect(screen.queryByTestId("conversation-view"), "编号已清掉，下次该对话再出现也不乱跳过去").toBeNull();
  });

  it("从手机提醒进入看板时必须以提醒目标为准，不被先前记下的对话编号覆盖——原本看着甲对话，经提醒地址或待取提醒切入乙对话时直接打开乙对话与对应问题卡", async () => {
    const alertQid = "q:maplealert01";
    const caches = createFakeCacheStorage(BOARD_ORIGIN);
    vi.stubGlobal("caches", caches);
    const scene = mountReloadableScene({ view, roster: { cedarStatus: "new_reply" } });
    await scene.openAgent(CODER_ID);
    const markReadAfterFirstOpen = scene.backend.cedarMarkReadCalls;

    scene.backend.questionsState.questions = [makeMapleQuestion(alertQid)];
    scene.reloadPage({
      roster: { cedarStatus: "new_reply" },
      search: `?agent=${encodeURIComponent(HELPER_ID)}&focus=waiting&question=${encodeURIComponent(alertQid)}`,
    });
    await waitFor(() => {
      expect(screen.getByTestId("conversation-view").textContent).toContain(MAPLE_NAME);
    });
    await screen.findByTestId(`ask-user-dock-${alertQid}`);
    expect(scene.backend.cedarMarkReadCalls, "从提醒打开乙对话时不误把先前记着的甲对话标为已读").toBe(markReadAfterFirstOpen);

    await scene.openAgent(CODER_ID);
    await writePendingAlertClick({
      caches,
      origin: BOARD_ORIGIN,
      clickId: "click-pickup-maple-1",
      safeUrl: `/?agent=${encodeURIComponent(HELPER_ID)}&focus=waiting&question=${encodeURIComponent(alertQid)}`,
      target: { agentId: HELPER_ID, focus: "waiting", questionId: alertQid },
      clickedAtMs: Date.now(),
    });
    scene.reloadPage({ roster: { cedarStatus: "idle" } });
    await waitFor(() => {
      expect(screen.getByTestId("conversation-view").textContent).toContain(MAPLE_NAME);
    });
  });

  it("接口版本不一致时只要任意对话还有未发出的内容就必须暂缓自动刷新，保留原文供选中复制并在清空后自动刷新——本对话留着草稿遇到 426 时不自动刷新、横幅提示无法发送请先复制且不写正在刷新，清空后立即自动刷新", async () => {
    const scene = mountReloadableScene({ view });
    await scene.openAgent(CODER_ID);
    const textarea = await findComposerTextarea();
    fireEvent.change(textarea, { target: { value: REAL_DRAFT } });

    scene.triggerStreamVersionMismatch("contract-v2", "b2");
    await expectStillNoReload(scene.reloadSpy);

    const banner = await findHoldMismatchBanner(ZH_HOLD_COPY);
    expect(banner.textContent).not.toMatch(ZH_HOLD_COPY.reloading);
    const reloadButton = within(banner).getByRole("button", { name: ZH_HOLD_COPY.button });
    expect(reloadButton).toBeTruthy();

    expect(textarea.value, "没发出去的字留在原处一字不差").toBe(REAL_DRAFT);
    textarea.focus();
    textarea.setSelectionRange(0, REAL_DRAFT.length);
    expect([textarea.selectionStart, textarea.selectionEnd], "输入框里的字能整段选中以便复制").toEqual([0, REAL_DRAFT.length]);

    fireEvent.change(textarea, { target: { value: "" } });
    await waitFor(() => {
      expect(scene.reloadSpy, "草稿清空后立即照常自动刷新").toHaveBeenCalledTimes(1);
    });
  });

  it("别的对话留着未发草稿时当前页遇到接口版本不一致同样不能自动刷新，点横幅刷新按钮才刷新并回到当前对话——甲留草稿切到乙遇 426 先拦住，点刷新按钮后触发刷新并落回乙对话", async () => {
    const scene = mountReloadableScene({ view });
    await scene.openAgent(CODER_ID);
    await typeInComposer(REAL_DRAFT);
    await scene.openAgent(HELPER_ID);
    await screen.findByText(MAPLE_REPLY_TEXT);

    scene.triggerStreamVersionMismatch("contract-v2", "b2");
    await expectStillNoReload(scene.reloadSpy);
    const banner = await findHoldMismatchBanner(ZH_HOLD_COPY);
    expect(banner.textContent).not.toMatch(ZH_HOLD_COPY.reloading);

    scene.press(within(banner).getByRole("button", { name: ZH_HOLD_COPY.button }));
    await waitFor(() => { expect(scene.reloadSpy).toHaveBeenCalledTimes(1); });

    scene.reloadPage();
    await waitFor(() => {
      expect(screen.getByTestId("conversation-view").textContent).toContain(MAPLE_NAME);
    });
  });

  it("同一标签页连续经历两次接口版本升级都必须自动刷新，而升级后版本仍不匹配时必须停下防死循环——升到 v2 自动刷新一次、重开仍卡在 v2 的 426 不再反复刷新且不写正在刷新、之后再升到 v3 能再次自动刷新", async () => {
    const scene = mountReloadableScene({ view });
    await scene.openAgent(HELPER_ID);
    await screen.findByText(MAPLE_REPLY_TEXT);

    scene.triggerStreamVersionMismatch("contract-v2", "b2");
    await waitFor(() => { expect(scene.reloadSpy).toHaveBeenCalledTimes(1); });

    scene.reloadPage({ streamMismatchOnConnect: true, mismatchServerVersion: "contract-v2" });
    await flushAsync();
    expect(scene.reloadSpy, "刷新后还是同一个不匹配版本 v2 时绝不死循环重复刷新").toHaveBeenCalledTimes(1);
    await waitFor(() => { expect(findVisibleBanners().length).toBeGreaterThan(0); });
    for (const banner of findVisibleBanners()) {
      expect(banner.textContent, "不自动刷新时不能再写正在刷新看板").not.toMatch(ZH_HOLD_COPY.reloading);
    }

    scene.health.reply = versionHealthReply("contract-v2", "b2");
    scene.reloadPage({ streamMismatchOnConnect: false, mismatchServerVersion: null });
    await waitFor(() => {
      expect(screen.getByTestId("conversation-view").textContent).toContain(MAPLE_NAME);
    });

    scene.triggerStreamVersionMismatch("contract-v3", "b3");
    await waitFor(() => {
      expect(scene.reloadSpy, "同一个页面第二次碰到接口升到 v3 时照样自动刷新换到新版").toHaveBeenCalledTimes(2);
    });
  });

  it("接口版本对不上、正在查后台版本的空当里打了字，也不能自动刷新——/health 还没回时输入草稿，回了以后不刷新、字还在、横幅提示先复制；清空后照常自动刷新", async () => {
    const scene = mountReloadableScene({ view });
    await waitForBaseline(scene.health);
    await scene.openAgent(CODER_ID);
    const textarea = await findComposerTextarea();
    const health = holdHealthReplies();
    scene.triggerStreamVersionMismatch("contract-v2", "b2");
    await flushAsync();
    // 不等 /health 就刷新的做法没有这个空当。
    if (scene.reloadSpy.mock.calls.length > 0) return;

    fireEvent.change(textarea, { target: { value: REAL_DRAFT } });
    health.release();
    await expectStillNoReload(scene.reloadSpy);
    expect(textarea.value).toBe(REAL_DRAFT);
    expect((await findHoldMismatchBanner(ZH_HOLD_COPY)).textContent).not.toMatch(ZH_HOLD_COPY.reloading);

    fireEvent.change(textarea, { target: { value: "" } });
    await waitFor(() => { expect(scene.reloadSpy).toHaveBeenCalledTimes(1); });
  });

  it("后台一直不回 /health 时，接口版本对不上也要在 30 秒内刷新，不能一直挂着「正在刷新看板」", async () => {
    const scene = mountReloadableScene({ view });
    await waitForBaseline(scene.health);
    await scene.openAgent(HELPER_ID);
    holdHealthReplies();
    scene.triggerStreamVersionMismatch("contract-v2", "b2");
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(scene.reloadSpy).toHaveBeenCalledTimes(1);
  });

  it("记着的对话已不在、又有置顶时，刷新后跟平常没选中时打开的样子一样", async () => {
    const scene = mountReloadableScene({ view, roster: { pinCedar: true } });
    await waitFor(() => { expect(openConversationText()).toContain(CEDAR_NAME); });
    await scene.openAgent(HELPER_ID);

    scene.reloadPage({ roster: { pinCedar: true, omitAgentIds: [HELPER_ID] } });
    await waitFor(() => { expect(openConversationText(), "平常没选中时会打开置顶的那个").toContain(CEDAR_NAME); });
    expectNoAlerts();
  });

  it("正看着的对话是打开看板时自动点开的置顶，取消置顶后刷新仍回到它", async () => {
    const scene = mountReloadableScene({ view, roster: { pinCedar: true } });
    await waitFor(() => { expect(openConversationText()).toContain(CEDAR_NAME); });

    scene.reloadPage({ roster: {} });
    await waitFor(() => { expect(openConversationText()).toContain(CEDAR_NAME); });
  });

  it("浏览器存储被禁用、刷新后版本仍对不上时也不许反复刷新——连着重开四次，自动刷新总共不超过一次", async () => {
    blockBrowserStorages("methods-throw");
    const scene = mountReloadableScene({ view });
    await scene.openAgent(HELPER_ID);
    scene.triggerStreamVersionMismatch("contract-v2", "b2");
    await flushAsync();
    for (let round = 0; round < 4; round += 1) {
      scene.reloadPage({ streamMismatchOnConnect: true, mismatchServerVersion: "contract-v2" });
      await flushAsync();
    }
    expect(scene.reloadSpy.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("待取提醒要去乙对话时，不先打开记着的甲对话、不把甲的新回复误标成已读", async () => {
    const caches = createFakeCacheStorage(BOARD_ORIGIN);
    vi.stubGlobal("caches", caches);
    const scene = mountReloadableScene({ view, roster: { cedarStatus: "new_reply" } });
    await scene.openAgent(CODER_ID);
    const markReadBefore = scene.backend.cedarMarkReadCalls;
    await writePendingAlertClick({
      caches,
      origin: BOARD_ORIGIN,
      clickId: "click-pickup-maple-2",
      safeUrl: `/?agent=${encodeURIComponent(HELPER_ID)}&focus=waiting`,
      target: { agentId: HELPER_ID, focus: "waiting", questionId: null },
      clickedAtMs: Date.now(),
    });
    scene.reloadPage({ roster: { cedarStatus: "new_reply" } });
    await waitFor(() => { expect(openConversationText()).toContain(MAPLE_NAME); });
    expect(scene.backend.cedarMarkReadCalls).toBe(markReadBefore);
  });
});

it("只剩一条引用没发时先不刷新，把引用移除后照常自动刷新", async () => {
  enterView(DESKTOP_VIEW);
  const scene = mountReloadableScene({ view: DESKTOP_VIEW });
  await scene.openAgent(CODER_ID);
  const reply = await screen.findByTestId("block-assistant-b-reply");
  selectSubstring(findTextNode(reply, "All done!"), "All done!");
  fireMouseSelection(reply);
  pressQuoteButton(getQuoteButton("zh-CN"));
  const removeQuote = await screen.findByRole("button", { name: "移除引用" });
  scene.triggerStreamVersionMismatch("contract-v2", "b2");
  await expectStillNoReload(scene.reloadSpy);
  await findHoldMismatchBanner(ZH_HOLD_COPY);

  fireEvent.click(removeQuote);
  await flushAsync();
  expect(scene.reloadSpy, "没发的都清空了就照常自动刷新").toHaveBeenCalledTimes(1);
});

it("所有未发内容种类（已传图片、答题卡自由回答、正在重试或未送出的消息）与接口更新走同一道关卡，且英文横幅同样不含正在刷新字样——三种非文本草稿与英文草稿遇到 426 均暂缓自动刷新", async () => {
  enterView(DESKTOP_VIEW);

  const imgScene = mountReloadableScene({ view: DESKTOP_VIEW });
  await imgScene.openAgent(CODER_ID);
  await attachImage("diagram.png");
  imgScene.triggerStreamVersionMismatch("contract-v2", "b2");
  await expectStillNoReload(imgScene.reloadSpy);
  expect((await findHoldMismatchBanner(ZH_HOLD_COPY)).textContent).not.toMatch(ZH_HOLD_COPY.reloading);
  cleanup();
  resetBrowserState();

  const askScene = mountReloadableScene({ view: DESKTOP_VIEW });
  await askScene.openAgent(CODER_ID);
  const qid = "q:askhold01";
  act(() => { askScene.popQuestion(makeTwoStepCard(qid)); });
  await screen.findByTestId(`ask-user-dock-${qid}`);
  typeInAskCard(qid, "答题卡还没交的字");
  askScene.triggerStreamVersionMismatch("contract-v2", "b2");
  await expectStillNoReload(askScene.reloadSpy);
  expect((await findHoldMismatchBanner(ZH_HOLD_COPY)).textContent).not.toMatch(ZH_HOLD_COPY.reloading);
  cleanup();
  resetBrowserState();

  const retryScene = mountReloadableScene({ view: DESKTOP_VIEW });
  await retryScene.openAgent(CODER_ID);
  await typeInComposer("正在重试的那句话");
  retryScene.backend.sendMode = "down";
  retryScene.press(await screen.findByTestId("composer-send-button"));
  await screen.findByText(/重试中/u);
  retryScene.backend.sendMode = "gone";
  await letRetriesRun(10_000);
  await screen.findByText(/未送出：/u);
  retryScene.triggerStreamVersionMismatch("contract-v2", "b2");
  await expectStillNoReload(retryScene.reloadSpy);
  expect((await findHoldMismatchBanner(ZH_HOLD_COPY)).textContent).not.toMatch(ZH_HOLD_COPY.reloading);
  cleanup();
  resetBrowserState();

  const enScene = mountReloadableScene({ view: DESKTOP_VIEW, locale: "en" });
  await enScene.openAgent(CODER_ID);
  await typeInComposer("Unsent English draft before contract bump");
  enScene.triggerStreamVersionMismatch("contract-v2", "b2");
  await expectStillNoReload(enScene.reloadSpy);
  const enBanner = await findHoldMismatchBanner(EN_HOLD_COPY);
  expect(enBanner.textContent).not.toMatch(EN_HOLD_COPY.reloading);
  expect(within(enBanner).getByRole("button", { name: EN_HOLD_COPY.button })).toBeTruthy();
});

it("接口不匹配响应与健康检查都拿不到版本号时仍须防住连续死循环刷新，且一旦正常连上新版后下一次无版本号升级仍能自动刷新——无版本号连续 426 只刷一次，恢复正常后再遇 426 可刷第二次", async () => {
  enterView(DESKTOP_VIEW);
  const scene = mountReloadableScene({ view: DESKTOP_VIEW });
  scene.health.reply = { kind: "status", status: 503 };
  await scene.openAgent(HELPER_ID);

  scene.triggerStreamVersionMismatch(null, null);
  scene.health.reply = { kind: "status", status: 503 };
  await waitFor(() => { expect(scene.reloadSpy).toHaveBeenCalledTimes(1); });

  scene.reloadPage({ streamMismatchOnConnect: true, mismatchServerVersion: null });
  await flushAsync();
  expect(scene.reloadSpy, "拿不到版本号且重开立刻再次 426 时必须拦住反复刷新").toHaveBeenCalledTimes(1);
  for (const banner of findVisibleBanners()) {
    expect(banner.textContent).not.toMatch(ZH_HOLD_COPY.reloading);
  }

  scene.reloadPage({ streamMismatchOnConnect: false, mismatchServerVersion: null });
  await waitFor(() => {
    expect(screen.getByTestId("conversation-view").textContent).toContain(MAPLE_NAME);
  });

  scene.triggerStreamVersionMismatch(null, null);
  scene.health.reply = { kind: "status", status: 503 };
  await waitFor(() => {
    expect(scene.reloadSpy, "中间正常连上新版后再次碰到无版本号 426 仍能自动刷新").toHaveBeenCalledTimes(2);
  });
});

it("浏览器存储被禁用时看板仍可正常浏览对话并在接口升级时安全退化不抛错——localStorage 与 sessionStorage 均抛 SecurityError 时打开对话、重开页面与遇到 426 刷新均无未捕获异常", async () => {
  enterView(DESKTOP_VIEW);
  const watch = watchUncaughtErrors();
  blockBrowserStorages("methods-throw");
  const scene = mountReloadableScene({ view: DESKTOP_VIEW });
  await scene.openAgent(HELPER_ID);
  await screen.findByText(MAPLE_REPLY_TEXT);

  scene.triggerStreamVersionMismatch("contract-v2", "b2");
  await waitFor(() => { expect(scene.reloadSpy).toHaveBeenCalledTimes(1); });
  scene.reloadPage();
  await screen.findByTestId("sidebar-project-list");

  const errors = watch.securityErrors();
  watch.stop();
  expect(errors).toEqual([]);
});

it("点过合成提醒停在总览以后手动刷新仍是总览，再点开一个对话刷新则回到那个对话", async () => {
  enterView(DESKTOP_VIEW);
  const scene = mountReloadableScene({ view: DESKTOP_VIEW });
  await scene.openAgent(HELPER_ID);
  await screen.findByText(MAPLE_REPLY_TEXT);
  expect(dumpDomStorages()).toContain(HELPER_ID);

  const overviewSearch = new URL(buildOverviewAlertNavigateUrl(), BOARD_ORIGIN).search;
  scene.reloadPage({ search: overviewSearch });
  await screen.findByTestId("sidebar-project-list");
  await flushAsync();
  expect(screen.queryByTestId("conversation-view"), "合成提醒打开首页后停在总览").toBeNull();
  expect(dumpDomStorages(), "总览提醒清掉上次记着的对话编号").not.toContain(HELPER_ID);

  scene.reloadPage();
  await screen.findByTestId("sidebar-project-list");
  await flushAsync();
  expect(screen.queryByTestId("conversation-view"), "手动刷新后仍停在总览").toBeNull();

  await scene.openAgent(HELPER_ID);
  await screen.findByText(MAPLE_REPLY_TEXT);
  scene.reloadPage();
  await waitFor(() => {
    expect(screen.getByTestId("conversation-view").textContent).toContain(MAPLE_NAME);
  });
  expect(screen.getByTestId("conversation-view").textContent).toContain(MAPLE_REPLY_TEXT);
});

it("点「对话」回到列表以后刷新，仍停在列表并清掉上次记着的编号", async () => {
  const phoneView: View = { name: "phone", width: 390, height: 844 };
  enterView(phoneView);
  const scene = mountReloadableScene({ view: phoneView });
  await scene.openAgent(HELPER_ID);
  await screen.findByText(MAPLE_REPLY_TEXT);
  expect(dumpDomStorages()).toContain(HELPER_ID);

  scene.press(screen.getByTestId("mobile-drawer-trigger"));
  const drawer = await screen.findByRole("dialog");
  scene.press(within(drawer).getByRole("button", { name: "对话" }));
  await waitFor(() => {
    expect(screen.queryByTestId("conversation-view")).toBeNull();
  });
  expect(dumpDomStorages()).not.toContain(HELPER_ID);

  scene.reloadPage();
  await screen.findByTestId(/^(sidebar-)?project-list$/u);
  await flushAsync();
  expect(screen.queryByTestId("conversation-view")).toBeNull();
});

it("一直换不过来、后台版本又时查得到时查不到时，也不许反复刷新——连着重开六次，自动刷新总共不超过两次", async () => {
  enterView(DESKTOP_VIEW);
  const scene = mountReloadableScene({ view: DESKTOP_VIEW });
  await scene.openAgent(HELPER_ID);
  scene.triggerStreamVersionMismatch("contract-v2", "b2");
  await flushAsync();
  for (let round = 0; round < 6; round += 1) {
    scene.health.reply = round % 2 === 0 ? { kind: "status", status: 503 } : versionHealthReply("contract-v2", "b2");
    scene.reloadPage({ streamMismatchOnConnect: true, mismatchServerVersion: "contract-v2" });
    await flushAsync();
  }
  expect(scene.reloadSpy.mock.calls.length).toBeLessThanOrEqual(2);
});

it("页面在后台时自动刷新，不把没人看过的新回复标成已读；切回来仍在原来的对话", async () => {
  enterView(DESKTOP_VIEW);
  const scene = mountReloadableScene({ view: DESKTOP_VIEW });
  await scene.openAgent(CODER_ID);
  const markReadBefore = scene.backend.cedarMarkReadCalls;
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  scene.triggerStreamVersionMismatch("contract-v2", "b2");
  await waitFor(() => { expect(scene.reloadSpy).toHaveBeenCalledTimes(1); });
  scene.reloadPage({ roster: { cedarStatus: "new_reply" } });
  await flushAsync();
  expect(scene.backend.cedarMarkReadCalls, "页面还在后台，没人看过").toBe(markReadBefore);

  visibility.mockReturnValue("visible");
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  await waitFor(() => { expect(openConversationText()).toContain(CEDAR_NAME); });
});

it("查不到版本号刷过一次以后，第一次查到新版本号时许再刷一次——两次都只各刷一次", async () => {
  enterView(DESKTOP_VIEW);
  const scene = mountReloadableScene({ view: DESKTOP_VIEW });
  await scene.openAgent(HELPER_ID);
  scene.triggerStreamVersionMismatch(null);
  await waitFor(() => { expect(scene.reloadSpy).toHaveBeenCalledTimes(1); });

  scene.health.reply = versionHealthReply("contract-v2", "b2");
  scene.reloadPage({ streamMismatchOnConnect: true, mismatchServerVersion: "contract-v2" });
  await waitFor(() => { expect(scene.reloadSpy).toHaveBeenCalledTimes(2); });
});

it("页面在前台时刷新，回到原对话照常把它的新回复标成已读", async () => {
  enterView(DESKTOP_VIEW);
  const scene = mountReloadableScene({ view: DESKTOP_VIEW });
  await scene.openAgent(CODER_ID);
  const markReadBefore = scene.backend.cedarMarkReadCalls;
  scene.reloadPage({ roster: { cedarStatus: "new_reply" } });
  await waitFor(() => { expect(scene.backend.cedarMarkReadCalls).toBe(markReadBefore + 1); });
});

it("刷新后事件流连得上、别的请求却一直报版本对不上时，也不许反复刷新——连着重开六次，自动刷新总共不超过两次，停下后带刷新按钮", async () => {
  enterView(DESKTOP_VIEW);
  const scene = mountReloadableScene({ view: DESKTOP_VIEW });
  await scene.openAgent(HELPER_ID);
  scene.backend.questionsMismatch = true;
  for (let round = 0; round < 6; round += 1) {
    scene.reloadPage();
    await flushAsync();
  }
  expect(scene.reloadSpy.mock.calls.length).toBeLessThanOrEqual(2);
  const bannerText = findVisibleBanners().map((el) => el.textContent).join("\n");
  expect(bannerText).not.toMatch(ZH_HOLD_COPY.reloading);
  expect(screen.getByRole("button", { name: "刷新看板" })).toBeTruthy();
});

it("换到新版、正常连上以后又升级，这次查不到版本号也照常自动刷新", async () => {
  enterView(DESKTOP_VIEW);
  const scene = mountReloadableScene({ view: DESKTOP_VIEW });
  await scene.openAgent(HELPER_ID);
  scene.triggerStreamVersionMismatch("contract-v2", "b2");
  await waitFor(() => { expect(scene.reloadSpy).toHaveBeenCalledTimes(1); });
  scene.reloadPage();
  await waitFor(() => { expect(openConversationText()).toContain(MAPLE_NAME); });

  scene.triggerStreamVersionMismatch(null);
  await waitFor(() => { expect(scene.reloadSpy).toHaveBeenCalledTimes(2); });
});

it("自动刷新停下以后又打了字，横幅必须换成先复制再刷新那一句，清空后回到停下提示而不自动刷新", async () => {
  enterView(DESKTOP_VIEW);
  const scene = mountReloadableScene({ view: DESKTOP_VIEW });
  await scene.openAgent(CODER_ID);

  scene.triggerStreamVersionMismatch("contract-v2", "b2");
  await waitFor(() => { expect(scene.reloadSpy).toHaveBeenCalledTimes(1); });

  scene.backend.questionsMismatch = true;
  scene.health.reply = versionHealthReply("contract-v2", "b2");
  scene.reloadPage();
  await waitFor(() => {
    expect(screen.getByTestId("version-mismatch-banner")).toBeTruthy();
  });
  expect(screen.getByTestId("version-mismatch-banner").textContent).not.toMatch(ZH_HOLD_COPY.copyFirst);
  expect(scene.reloadSpy).toHaveBeenCalledTimes(1);

  const textarea = await findComposerTextarea();
  fireEvent.change(textarea, { target: { value: REAL_DRAFT } });

  const holdBanner = await findHoldMismatchBanner(ZH_HOLD_COPY);
  expect(holdBanner.textContent).not.toMatch(ZH_HOLD_COPY.reloading);
  expect(within(holdBanner).getByRole("button", { name: ZH_HOLD_COPY.button })).toBeTruthy();
  expect(scene.reloadSpy).toHaveBeenCalledTimes(1);

  fireEvent.change(textarea, { target: { value: "" } });
  await flushAsync();
  const blockedAgain = screen.getByTestId("version-mismatch-banner");
  expect(blockedAgain.textContent).not.toMatch(ZH_HOLD_COPY.copyFirst);
  expect(blockedAgain.textContent).not.toMatch(ZH_HOLD_COPY.reloading);
  expect(scene.reloadSpy).toHaveBeenCalledTimes(1);
});

interface ReloadGuardMatrixCase {
  readonly label: string;
  readonly connectedAfterReload: boolean;
  readonly nextVersion: string | null;
  readonly expectedReloads: number;
  readonly expectedBanner: "blocked" | "reloading";
}

const RELOAD_GUARD_MATRIX_CASES: readonly ReloadGuardMatrixCase[] = [
  {
    label: "刷完连得上，查到的还是同一个版本",
    connectedAfterReload: true,
    nextVersion: "contract-v2",
    expectedReloads: 1,
    expectedBanner: "blocked",
  },
  {
    label: "刷完连不上，查到的还是同一个版本",
    connectedAfterReload: false,
    nextVersion: "contract-v2",
    expectedReloads: 1,
    expectedBanner: "blocked",
  },
  {
    label: "刷完连得上，版本查不到",
    connectedAfterReload: true,
    nextVersion: null,
    expectedReloads: 2,
    expectedBanner: "reloading",
  },
  {
    label: "刷完连不上，版本查不到",
    connectedAfterReload: false,
    nextVersion: null,
    expectedReloads: 1,
    expectedBanner: "blocked",
  },
  {
    label: "刷完连上以后后台又换了版本",
    connectedAfterReload: true,
    nextVersion: "contract-v3",
    expectedReloads: 2,
    expectedBanner: "reloading",
  },
];

describe("防反复刷新记号状态矩阵（是否连上 × 之后查到的版本）", () => {
  it.each(RELOAD_GUARD_MATRIX_CASES)(
    "$label",
    async ({ connectedAfterReload, nextVersion, expectedReloads, expectedBanner }) => {
      enterView(DESKTOP_VIEW);
      const scene = mountReloadableScene({ view: DESKTOP_VIEW });
      await scene.openAgent(HELPER_ID);
      await screen.findByText(MAPLE_REPLY_TEXT);

      scene.triggerStreamVersionMismatch("contract-v2", "b2");
      await waitFor(() => { expect(scene.reloadSpy).toHaveBeenCalledTimes(1); });

      scene.health.reply = nextVersion === null
        ? { kind: "status", status: 503 }
        : versionHealthReply(nextVersion, "b3");
      if (connectedAfterReload) {
        scene.reloadPage();
        await waitFor(() => {
          if (!openConversationText().includes(MAPLE_NAME)) throw new Error("conversation not restored");
        });
        scene.triggerStreamVersionMismatch(nextVersion, nextVersion === null ? null : "b3");
      } else {
        scene.reloadPage({ streamMismatchOnConnect: true, mismatchServerVersion: nextVersion });
      }

      await waitFor(() => {
        expect(scene.reloadSpy).toHaveBeenCalledTimes(expectedReloads);
      });
      await flushAsync();
      expect(scene.reloadSpy).toHaveBeenCalledTimes(expectedReloads);

      const bannerText = findVisibleBanners().map((el) => el.textContent).join("\n");
      const actualState = {
        isReloading: ZH_HOLD_COPY.reloading.test(bannerText),
        hasBlockedBanner: screen.queryByTestId("version-mismatch-banner") !== null,
        hasReloadButton: screen.queryByRole("button", { name: "刷新看板" }) !== null,
      };
      expect(actualState).toEqual({
        isReloading: expectedBanner === "reloading",
        hasBlockedBanner: expectedBanner === "blocked",
        hasReloadButton: expectedBanner === "blocked",
      });
    },
  );
});

const RELOAD_LOOP_STEPS: readonly { readonly label: string; readonly connects: boolean; readonly version: string | null }[] = [
  { label: "连得上、查不到版本", connects: true, version: null },
  { label: "连得上、查到 v2", connects: true, version: "contract-v2" },
  { label: "连得上、查到 v3", connects: true, version: "contract-v3" },
  { label: "连不上、查不到版本", connects: false, version: null },
  { label: "连不上、查到 v2", connects: false, version: "contract-v2" },
  { label: "连不上、查到 v3", connects: false, version: "contract-v3" },
];

describe("一直换不过来时，不管每次重开连不连得上、查到什么版本，自动刷新都要停得下来", () => {
  it.each(
    RELOAD_LOOP_STEPS.flatMap((first) => RELOAD_LOOP_STEPS.map((second) => ({
      label: `${first.label} ⇄ ${second.label}`,
      steps: [first, second],
    }))),
  )("$label", async ({ steps }) => {
    enterView(DESKTOP_VIEW);
    const scene = mountReloadableScene({ view: DESKTOP_VIEW });
    await flushAsync();
    scene.backend.questionsMismatch = true;
    const reloadCounts: number[] = [];
    for (let round = 0; round < 6; round += 1) {
      for (const step of steps) {
        scene.health.reply = step.version === null
          ? { kind: "status", status: 503 }
          : versionHealthReply(step.version, "b2");
        scene.reloadPage({ streamMismatchOnConnect: !step.connects, mismatchServerVersion: step.version });
        await flushAsync();
        reloadCounts.push(scene.reloadSpy.mock.calls.length);
      }
    }
    expect(reloadCounts[0], "第一次对不上时要自动刷新").toBe(1);
    expect(reloadCounts.at(-1), `重开 12 次，后 4 次不许再刷：${reloadCounts.join(",")}`).toBe(reloadCounts[7]);
    expect(findVisibleBanners().map((el) => el.textContent).join("\n")).not.toMatch(ZH_HOLD_COPY.reloading);
    expect(screen.getByRole("button", { name: "刷新看板" })).toBeTruthy();
  });
});
