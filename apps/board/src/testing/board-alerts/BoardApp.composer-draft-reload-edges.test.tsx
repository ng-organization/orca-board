// @vitest-environment happy-dom
// 边界验收测试（#1772）：已登录收到失效配对码或带过期配对码重开回退原凭证不丢字、pagehide 后晚到回包不误发确认且后台回包补交备份、
// 未编辑空白页离开不误清他页草稿、未接管时仅走已激活后台脚本且旧清空不晚于新交出、内存暂存盒超期作废、以及删光找回图片后丢图提示消失。
import { t } from "@orca-board/i18n";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { expect, it, onTestFinished, vi } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import {
  SwDraftReplyMessageSchema,
  createSwDraftHandoffVault,
  handleSwDraftMessage,
  type DraftHandoffSnapshot,
} from "../../conversation/delivery/sw-draft-handoff.ts";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createMemoryStorage } from "../conversation/board-conversation-test-fixture.ts";
import {
  deviceEnvironmentFor,
  flushCrossThreadMessages,
  installFakePushEnvironment,
  setDocumentVisibility,
  type ServiceWorkerMessageForward,
} from "./board-alerts-browser-test-fixture.ts";
import { boardSnapshot, type AgentSpec, type ProjectSpec } from "./board-alerts-data-test-fixture.ts";
import {
  BoardEventFeed,
  IPHONE_VIEWPORT,
  makeAlertQuestion,
  mountConnectedAlertScene,
  renderAlertsBoard,
  resetBoardBetweenTests,
  setViewport,
  tap,
} from "./board-alerts-render-test-fixture.tsx";
import { createAlertsFakeServer, type AlertsFakeServer } from "./board-alerts-server-test-fixture.ts";
import {
  BOARD_ORIGIN,
  bootConnectedServiceWorker,
  createFakeCacheStorage,
  createFakeIndexedDb,
} from "./board-alerts-service-worker-test-fixture.ts";
import {
  DROPPED_IMAGES_NOTICE_TEST_ID,
  attachPngImages,
  findEnabledComposer,
  quotePlainReplySubstring,
  tapSwitchAgent,
  typeAndFlushComposer,
} from "./composer-draft-reload-test-fixture.tsx";

const EDGE_PROJ: ProjectSpec = { id: "local:m1:5555555555555555", name: "草稿边界验证台" };
const AGENT_ALPHA: AgentSpec = { id: "m1:claude-e501", name: "架构整理助手", project: EDGE_PROJ, status: "idle", provider: "claude_code" };
const AGENT_BETA: AgentSpec = { id: "m1:codex-e502", name: "接口核查工人", project: EDGE_PROJ, status: "new_reply", provider: "codex" };
const AGENT_GAMMA: AgentSpec = { id: "m1:claude-e503", name: "发布巡检助手", project: EDGE_PROJ, status: "working", provider: "claude_code" };
const EDGE_AGENTS = [AGENT_ALPHA, AGENT_BETA, AGENT_GAMMA] as const;

const BETA_ASK_ID = "q:edgebeta0001";
const EDGE_DRAFT_TEXT = "边界核对原话：整页重开与异常分支下都不能丢的未发正文_7703";
const EDGE_ASK_TEXT = "先在灰度环境观察半小时再扩量_7702";
const EDGE_RETRY_TEXT = "断网转入待发重试队列的原话_7701";

const toAsyncErr = (err: unknown): { readonly ok: false; readonly reason: string } => ({
  ok: false,
  reason: err instanceof Error ? err.message : String(err),
});

const BETA_HOOK_ASK = makeAlertQuestion({
  id: BETA_ASK_ID, questionNumber: 1, source: "hook", answerableOnBoard: true, kind: "ask_user",
  agentId: AGENT_BETA.id, agentName: AGENT_BETA.name, provider: "codex",
  machineCode: "m1", machineLabel: null, projectId: EDGE_PROJ.id, projectName: EDGE_PROJ.name,
  isWorkerRole: false, askedAt: "2026-12-20T09:10:00.000Z",
  askUser: {
    items: [{
      header: "扩量节奏", question: "灰度验证通过后如何推进？", multiSelect: false, allowFreeText: true,
      options: [{ label: "观察半小时" }, { label: "立即全量" }],
    }],
  },
});

resetBoardBetweenTests();

function createControllableEdgeServer() {
  const base = createAlertsFakeServer();
  let failPairing = true;
  let rejectAgentId: string | null = null;
  const wrappedFetch: typeof globalThis.fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const pathname = decodeURIComponent(new URL(req.url).pathname);
    if (req.method === "POST" && pathname === "/api/pairing/exchange" && failPairing) {
      await base.fetch(req.clone());
      return new Response(
        JSON.stringify({ defined: true, status: 401, code: "INVALID_ONE_TIME_CODE", message: "INVALID_ONE_TIME_CODE" }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (req.method === "POST" && rejectAgentId !== null && pathname === `/api/agents/${rejectAgentId}/messages`) {
      return Promise.reject(new TypeError("Failed to fetch"));
    }
    return base.fetch(input, init);
  };
  return {
    server: { ...base, fetch: wrappedFetch },
    setFailPairingExchange: (next: boolean) => { failPairing = next; },
    setRejectMessageAgent: (agentId: string | null) => { rejectAgentId = agentId; },
  };
}

function dispatchLeaveWithoutUnmount(): void {
  act(() => {
    if (document.visibilityState !== "hidden") setDocumentVisibility("hidden", true);
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
  });
}

function isTakeDraftsMessage(data: unknown): boolean {
  return typeof data === "object" && data !== null && Reflect.get(data, "type") === "orca:take-unsent-drafts";
}

function mountIsolatedContainerBoard(server: AlertsFakeServer, container: HTMLElement) {
  setViewport(IPHONE_VIEWPORT.width, IPHONE_VIEWPORT.height);
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  vi.stubGlobal("fetch", server.fetch);
  const feed = new BoardEventFeed(boardSnapshot(EDGE_AGENTS));
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(new QueueStream<never>().toIterable(args[1].signal)),
  };
  const apiBundle = createBoardApiClient({ baseUrl: BOARD_ORIGIN, getToken: () => credentialStore.read(), fetch: server.fetch });
  return render(
    <BoardApp
      baseUrl={BOARD_ORIGIN} pairingSuccessDelayMs={0} apiBundle={apiBundle}
      eventStreamAdapter={feed.toAdapter()} conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore} initialLocale="zh-CN" onReload={() => undefined}
      now={() => Date.now()} deviceEnvironment={deviceEnvironmentFor("iphone_standalone")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
    { container },
  );
}

async function openAgentInContainer(container: HTMLElement, spec: AgentSpec): Promise<void> {
  const user = userEvent.setup();
  const drawerBtn = within(container).queryByTestId("mobile-drawer-trigger");
  if (drawerBtn !== null) await tap(user, drawerBtn);
  const scope = drawerBtn !== null ? await screen.findByRole("dialog") : container;
  const toggle = (await within(scope).findByTestId(`project-row-${spec.project.id}`)).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await tap(user, toggle);
  await tap(user, await within(scope).findByTestId(`agent-open-${spec.id}`));
  await waitFor(() => { expect(within(container).getByTestId("conversation-view").textContent).toContain(spec.name); });
}

interface FakeLifecycleWorker {
  state: string;
  readonly postCount: () => number;
  postMessage: (data: unknown, transfer?: readonly MessagePort[]) => void;
  addEventListener: (type: string, fn: () => void) => void;
  fireStateChange: () => void;
}

function createFakeLifecycleWorker(initialState: string): FakeLifecycleWorker {
  let posts = 0;
  const listeners: Array<() => void> = [];
  return {
    state: initialState,
    postCount: () => posts,
    postMessage: () => { posts += 1; },
    addEventListener: (type, fn) => { if (type === "statechange") listeners.push(fn); },
    fireStateChange: () => { for (const fn of listeners) fn(); },
  };
}

async function bootUncontrolledSwEnvironment() {
  const server = createAlertsFakeServer();
  const caches = createFakeCacheStorage(BOARD_ORIGIN);
  const indexedDb = createFakeIndexedDb();
  const sw = await bootConnectedServiceWorker({ origin: BOARD_ORIGIN, caches, indexedDb });
  installFakePushEnvironment({
    device: "iphone_standalone", permission: "granted", caches, indexedDb,
    onServiceWorkerMessage: (msg) => {
      sw.receivePageMessage({ data: msg.data, ports: msg.ports, reply: msg.reply }).catch(toAsyncErr);
    },
  });
  const baseReg: unknown = await navigator.serviceWorker.getRegistration();
  const realActive: unknown = typeof baseReg === "object" && baseReg !== null ? Reflect.get(baseReg, "active") : null;
  const installingWorker = createFakeLifecycleWorker("installing");
  const mutableReg: { installing: unknown; waiting: unknown; active: unknown } = {
    installing: installingWorker, waiting: null, active: null,
  };
  let releaseReady = (): void => undefined;
  let readyPromise = new Promise<unknown>((resolve) => { releaseReady = () => { resolve(mutableReg); }; });
  let holdGetReg: Promise<void> | null = null;
  Object.defineProperty(navigator.serviceWorker, "controller", { configurable: true, writable: true, value: null });
  Object.defineProperty(navigator.serviceWorker, "getRegistration", {
    configurable: true, writable: true,
    value: async () => { if (holdGetReg !== null) await holdGetReg; return mutableReg; },
  });
  Object.defineProperty(navigator.serviceWorker, "ready", { configurable: true, get: () => readyPromise });
  return {
    server, sw, realActive, installingWorker, mutableReg,
    activateRealWorker: () => {
      installingWorker.state = "redundant"; mutableReg.installing = null; mutableReg.active = realActive;
      installingWorker.fireStateChange(); releaseReady();
    },
    gateNextLookup: (gate: Promise<void>) => { holdGetReg = gate; readyPromise = gate.then(() => mutableReg); },
    clearLookupGate: () => { holdGetReg = null; },
  };
}

it("已登录时收到换发失败的 #code=，字、引用、图片、答题卡回答与重试消息都在；带过期 #code= 打开退回原凭证照常找回", async () => {
  const user = userEvent.setup();
  const ctl = createControllableEdgeServer();
  ctl.server.setConversationReply(AGENT_ALPHA.id, "供引用的核查结论：灰度窗口保持三十分钟。");
  ctl.server.setQuestions([BETA_HOOK_ASK]);
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server: ctl.server, snapshot: boardSnapshot(EDGE_AGENTS),
  });
  onTestFinished(() => { ctl.setRejectMessageAgent(null); scene.unmount(); });

  ctl.setRejectMessageAgent(AGENT_GAMMA.id);
  await tapSwitchAgent(AGENT_GAMMA);
  await typeAndFlushComposer(EDGE_RETRY_TEXT);
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(screen.getByTestId("composer-textarea")).toHaveProperty("value", ""); });
  expect(screen.getByTestId("conversation-view").textContent).toContain(EDGE_RETRY_TEXT);

  await tapSwitchAgent(AGENT_BETA);
  fireEvent.change(await screen.findByTestId(`ask-freetext-${BETA_ASK_ID}-0`), { target: { value: EDGE_ASK_TEXT } });

  await tapSwitchAgent(AGENT_ALPHA);
  await quotePlainReplySubstring("灰度窗口保持三十分钟。");
  await attachPngImages(["keep-diagram.png"]);
  await waitFor(() => { expect(screen.getByTestId("composer-image-strip").textContent).toContain("keep-diagram.png"); });
  await typeAndFlushComposer(EDGE_DRAFT_TEXT);

  act(() => { window.location.hash = "#code=otc_expired_active_session"; window.dispatchEvent(new Event("hashchange")); });
  await waitFor(() => { expect(ctl.server.requestsTo("POST", "/api/pairing/exchange")).toHaveLength(1); });
  await screen.findByRole("alert");

  expect(await findEnabledComposer(), "换发失败后发话框里的字还在").toHaveProperty("value", EDGE_DRAFT_TEXT);
  expect(screen.getByTestId("composer-quote-0").textContent).toContain("灰度窗口保持三十分钟。");
  expect(screen.getByTestId("composer-image-strip").textContent).toContain("keep-diagram.png");
  await tapSwitchAgent(AGENT_BETA);
  expect(await screen.findByTestId(`ask-freetext-${BETA_ASK_ID}-0`)).toHaveProperty("value", EDGE_ASK_TEXT);
  await tapSwitchAgent(AGENT_GAMMA);
  expect(screen.getByTestId("conversation-view").textContent, "换发失败后重试中的消息还在").toContain(EDGE_RETRY_TEXT);

  ctl.setRejectMessageAgent(null);
  scene.reopenAtUrl("/#code=otc_expired_on_reopen");
  await waitFor(() => { expect(ctl.server.requestsTo("POST", "/api/pairing/exchange")).toHaveLength(2); });
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  await tapSwitchAgent(AGENT_ALPHA);
  expect(await findEnabledComposer(), "带过期配对码重开回退既有凭证后草稿照常找回").toHaveProperty("value", EDGE_DRAFT_TEXT);
  expect(screen.getByTestId("composer-quote-0").textContent).toContain("灰度窗口保持三十分钟。");
  expect(screen.getByTestId("composer-image-strip").textContent).toContain("keep-diagram.png");
  await tapSwitchAgent(AGENT_BETA);
  expect(await screen.findByTestId(`ask-freetext-${BETA_ASK_ID}-0`)).toHaveProperty("value", EDGE_ASK_TEXT);

  ctl.setFailPairingExchange(false);
  act(() => { window.location.hash = "#code=otc_valid_new_session"; window.dispatchEvent(new Event("hashchange")); });
  await waitFor(() => { expect(scene.feed().connectCount).toBeGreaterThanOrEqual(2); });
  act(() => { scene.feed().push(boardSnapshot(EDGE_AGENTS)); });
  await act(async () => { await flushCrossThreadMessages(); });
  await tapSwitchAgent(AGENT_ALPHA);
  expect(await findEnabledComposer(), "配对交换真正成功换新会话后清空旧草稿").toHaveProperty("value", "");
});

it("pagehide 之后要回的结果才到：不发确认删后台脚本里那一份，下一个页面拿得到；回包到时已在后台则填回后补交一次", async () => {
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(EDGE_AGENTS),
  });
  await tapSwitchAgent(AGENT_ALPHA);
  await typeAndFlushComposer(EDGE_DRAFT_TEXT);

  let holdTakes = true;
  const heldTakeTasks: Array<() => void> = [];
  const forwardToSw = (msg: ServiceWorkerMessageForward): void => {
    const deliver = (): void => {
      scene.sw()
        .receivePageMessage({ data: msg.data, ports: msg.ports, reply: msg.reply, clientUrl: window.location.href })
        .catch(toAsyncErr);
    };
    if (holdTakes && isTakeDraftsMessage(msg.data)) heldTakeTasks.push(deliver);
    else deliver();
  };
  scene.env.setServiceWorkerMessageHandler(forwardToSw);

  scene.reopenAtUrl("/");
  await act(async () => { await flushCrossThreadMessages(); });
  expect(heldTakeTasks, "第二页的要回请求尚未回包").toHaveLength(1);

  dispatchLeaveWithoutUnmount();
  act(() => { for (const task of heldTakeTasks.splice(0)) task(); });
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  scene.reopenAtUrl("/");
  await act(async () => { await flushCrossThreadMessages(); });
  expect(heldTakeTasks, "第三页的要回请求在切后台前尚未回包").toHaveLength(1);
  act(() => { setDocumentVisibility("hidden"); });
  holdTakes = false;
  act(() => { for (const task of heldTakeTasks.splice(0)) task(); });
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  const replies: unknown[] = [];
  await scene.sw().receivePageMessage({
    data: { type: "orca:take-unsent-drafts" },
    reply: (payload) => { replies.push(payload); },
  });
  const backupReply = SwDraftReplyMessageSchema.parse(replies[0]);
  expect(backupReply.snapshot?.composers[AGENT_ALPHA.id]?.text, "后台收到回包填回后已向后台脚本补交一份后备草稿").toBe(EDGE_DRAFT_TEXT);

  act(() => { setDocumentVisibility("visible"); });
  await tapSwitchAgent(AGENT_ALPHA);
  expect(await findEnabledComposer(), "第二页 pagehide 后晚到回包未删槽，第三页完整拿到草稿").toHaveProperty("value", EDGE_DRAFT_TEXT);
});

it("打过字的页面交出以后，另一个从来没打过字也没交出过内容的页面切后台或离开，后台脚本里那一份还在", async () => {
  const server = createAlertsFakeServer();
  const caches = createFakeCacheStorage(BOARD_ORIGIN);
  const indexedDb = createFakeIndexedDb();
  const sw = await bootConnectedServiceWorker({ origin: BOARD_ORIGIN, caches, indexedDb });
  installFakePushEnvironment({
    device: "iphone_standalone", permission: "granted", caches, indexedDb,
    onServiceWorkerMessage: (msg) => {
      sw.receivePageMessage({ data: msg.data, ports: msg.ports, reply: msg.reply }).catch(toAsyncErr);
    },
  });

  const blankContainer = document.body.appendChild(document.createElement("div"));
  const draftContainer = document.body.appendChild(document.createElement("div"));
  onTestFinished(() => { blankContainer.remove(); draftContainer.remove(); });

  const blankPage = mountIsolatedContainerBoard(server, blankContainer);
  onTestFinished(() => { blankPage.unmount(); });
  await waitFor(() => { expect(within(blankContainer).getAllByTestId(/^project-section-/u)).toHaveLength(1); });
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  const draftPage = mountIsolatedContainerBoard(server, draftContainer);
  onTestFinished(() => { draftPage.unmount(); });
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });
  await openAgentInContainer(draftContainer, AGENT_ALPHA);
  const draftBox = await within(draftContainer).findByTestId("composer-textarea");
  fireEvent.change(draftBox, { target: { value: EDGE_DRAFT_TEXT } });
  expect(draftBox).toHaveProperty("value", EDGE_DRAFT_TEXT);
  await act(async () => { await flushCrossThreadMessages(); });

  dispatchLeaveWithoutUnmount();
  draftPage.unmount();
  draftContainer.remove();
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  act(() => { setDocumentVisibility("visible"); });
  act(() => { setDocumentVisibility("hidden"); });
  dispatchLeaveWithoutUnmount();
  blankPage.unmount();
  blankContainer.remove();
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  act(() => { setDocumentVisibility("visible", false); });
  const reopened = renderAlertsBoard({
    server, device: "iphone_standalone", snapshot: boardSnapshot(EDGE_AGENTS), baseUrl: BOARD_ORIGIN,
  });
  onTestFinished(() => { reopened.unmount(); });
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });
  await tapSwitchAgent(AGENT_ALPHA);
  expect(await findEnabledComposer(), "空白页离开未冲掉已交出的草稿").toHaveProperty("value", EDGE_DRAFT_TEXT);
});

it("controller 为空、注册里有激活的后台脚本时重开后字还在（不缓存 installing 与 redundant，且排队旧清空不晚于后来的交出送到）", async () => {
  const ctx = await bootUncontrolledSwEnvironment();
  expect(ctx.realActive).not.toBeNull();

  const page1 = renderAlertsBoard({
    server: ctx.server, device: "iphone_standalone", snapshot: boardSnapshot(EDGE_AGENTS), baseUrl: BOARD_ORIGIN,
  });
  onTestFinished(() => { page1.unmount(); });
  await act(async () => { await flushCrossThreadMessages(1); });

  ctx.activateRealWorker();
  await act(async () => { await flushCrossThreadMessages(); });
  await tapSwitchAgent(AGENT_ALPHA);
  await typeAndFlushComposer(EDGE_DRAFT_TEXT);
  expect(Reflect.get(navigator.serviceWorker, "controller")).toBeNull();

  dispatchLeaveWithoutUnmount();
  page1.unmount();
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });
  expect(ctx.installingWorker.postCount(), "installing 与 redundant 状态的脚本未被缓存或发信").toBe(0);

  act(() => { setDocumentVisibility("visible", false); });
  const page2 = renderAlertsBoard({
    server: ctx.server, device: "iphone_standalone", snapshot: boardSnapshot(EDGE_AGENTS), baseUrl: BOARD_ORIGIN,
  });
  onTestFinished(() => { page2.unmount(); });
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });
  expect(Reflect.get(navigator.serviceWorker, "controller")).toBeNull();
  await tapSwitchAgent(AGENT_ALPHA);
  const page2Box = await findEnabledComposer();
  expect(page2Box, "controller 为空时经注册表里激活的后台脚本原样找回草稿").toHaveProperty("value", EDGE_DRAFT_TEXT);

  act(() => { setDocumentVisibility("hidden"); });
  await act(async () => { await flushCrossThreadMessages(); });
  act(() => { setDocumentVisibility("visible"); });

  const staleActive = createFakeLifecycleWorker("activated");
  ctx.mutableReg.active = staleActive;
  navigator.serviceWorker.dispatchEvent(new Event("controllerchange"));
  staleActive.state = "redundant";
  let releaseDelayedReg = (): void => undefined;
  ctx.gateNextLookup(new Promise<void>((resolve) => { releaseDelayedReg = resolve; }));

  fireEvent.change(page2Box, { target: { value: "" } });
  Object.defineProperty(navigator.serviceWorker, "controller", { configurable: true, writable: true, value: ctx.realActive });
  const newerDraft = "排队旧清空之后新交出的草稿_7709";
  fireEvent.change(page2Box, { target: { value: newerDraft } });
  dispatchLeaveWithoutUnmount();
  page2.unmount();

  ctx.mutableReg.active = ctx.realActive;
  ctx.clearLookupGate();
  releaseDelayedReg();
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  act(() => { setDocumentVisibility("visible", false); });
  const page3 = renderAlertsBoard({
    server: ctx.server, device: "iphone_standalone", snapshot: boardSnapshot(EDGE_AGENTS), baseUrl: BOARD_ORIGIN,
  });
  onTestFinished(() => { page3.unmount(); });
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });
  await tapSwitchAgent(AGENT_ALPHA);
  expect(await findEnabledComposer(), "排队中的旧清空未晚于后来的交出把新草稿删掉").toHaveProperty("value", newerDraft);
});

it("后台脚本内存暂存盒超过过期时间后不再填回（用传入的 now 推进，不等真时间）", () => {
  let nowMs = 50_000;
  const vault = createSwDraftHandoffVault({ now: () => nowMs });
  const sampleSnapshot: DraftHandoffSnapshot = {
    composers: { [AGENT_ALPHA.id]: { text: EDGE_DRAFT_TEXT, readyImages: [], droppedImageCount: 0 } },
    quotes: {}, asks: {},
  };

  expect(
    handleSwDraftMessage(vault, BOARD_ORIGIN, {
      data: { type: "orca:handoff-unsent-drafts", snapshot: sampleSnapshot },
      source: { url: `${BOARD_ORIGIN}/` },
    }),
  ).toBe(true);

  nowMs += 120_000;
  const withinTtlReplies: unknown[] = [];
  handleSwDraftMessage(vault, BOARD_ORIGIN, {
    data: { type: "orca:take-unsent-drafts" },
    ports: [{ postMessage: (msg: unknown) => { withinTtlReplies.push(msg); } }],
    source: { url: `${BOARD_ORIGIN}/` },
  });
  expect(SwDraftReplyMessageSchema.parse(withinTtlReplies[0]).snapshot).toEqual(sampleSnapshot);

  nowMs += 1;
  const expiredReplies: unknown[] = [];
  handleSwDraftMessage(vault, BOARD_ORIGIN, {
    data: { type: "orca:take-unsent-drafts" },
    ports: [{ postMessage: (msg: unknown) => { expiredReplies.push(msg); } }],
    source: { url: `${BOARD_ORIGIN}/` },
  });
  expect(SwDraftReplyMessageSchema.parse(expiredReplies[0])).toEqual({
    type: "orca:unsent-drafts-reply", handoffId: null, snapshot: null,
  });
  expect(vault.peek()).toEqual({ handoffId: null, snapshot: null });
});

it("找回的图片一张张删光以后，「少了几张」的提示一并消失", async () => {
  const user = userEvent.setup();
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(EDGE_AGENTS),
  });
  await tapSwitchAgent(AGENT_ALPHA);
  await attachPngImages(["restored-one.png", "restored-two.png"]);
  await waitFor(() => {
    const stripText = screen.getByTestId("composer-image-strip").textContent;
    expect(stripText).toContain("restored-one.png");
    expect(stripText).toContain("restored-two.png");
  });

  const holdUploading = server.holdNext("POST", `/api/agents/${AGENT_ALPHA.id}/images`);
  onTestFinished(() => { holdUploading.release(); });
  await attachPngImages(["dropping-three.png"]);
  await waitFor(() => { expect(screen.getAllByTestId(/^composer-image-img-/u)).toHaveLength(3); });

  scene.reopenAtUrl("/");
  holdUploading.release();
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  await tapSwitchAgent(AGENT_ALPHA);
  await screen.findByTestId("composer-image-strip");
  expect(await screen.findByTestId(DROPPED_IMAGES_NOTICE_TEST_ID)).toBeTruthy();

  await tap(
    user,
    screen.getByRole("button", { name: t("zh-CN", "conversation.composer_remove_image_aria", { name: "restored-one.png" }) }),
  );
  expect(screen.getByTestId("composer-image-strip").textContent).toContain("restored-two.png");
  expect(screen.queryByTestId(DROPPED_IMAGES_NOTICE_TEST_ID), "还剩找回图片时提示仍在").not.toBeNull();

  await tap(
    user,
    screen.getByRole("button", { name: t("zh-CN", "conversation.composer_remove_image_aria", { name: "restored-two.png" }) }),
  );
  expect(screen.queryByTestId("composer-image-strip")).toBeNull();
  expect(screen.queryByTestId(DROPPED_IMAGES_NOTICE_TEST_ID), "找回图片全部删光后提示消失").toBeNull();
});
