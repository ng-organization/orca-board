// @vitest-environment happy-dom
// 真机异步时序：跨线程 Service Worker 版本握手（双回话口子、慢一拍不误报 legacy、旧版超时回退、controllerchange 换新）、
// 空参数重开页面即取一次 Cache Storage 待取去处（过期或无记录不误跳）、IndexedDB 异步读凭证空档内不丢站内跳转消息、
// 以及 401 清掉凭证时一并作废排队去处与 Cache Storage 待取记录。
import { ORPCError } from "@orpc/client";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import {
  SwClientControlMessageSchema,
  SwVersionReplyMessageSchema,
  buildSwVersionQueryMessage,
  buildSwVersionReplyMessage,
} from "../../alerts/service-worker-alert-cache.ts";
import { createBrowserCredentialStore, type CredentialStore } from "../../pairing/shell/auth.ts";
import { writeTokenToIndexedDb } from "../../pairing/shell/indexed-db-credentials.ts";
import { createMemoryStorage } from "../conversation/board-conversation-test-fixture.ts";
import {
  flushCrossThreadMessages,
  installFakePushEnvironment,
  setDocumentVisibility,
  type ServiceWorkerMessageForward,
} from "./board-alerts-browser-test-fixture.ts";
import { boardSnapshot, type AgentSpec, type ProjectSpec } from "./board-alerts-data-test-fixture.ts";
import {
  makeAlertQuestion,
  mountConnectedAlertScene,
  renderAlertsBoard,
  resetBoardBetweenTests,
  tap,
} from "./board-alerts-render-test-fixture.tsx";
import {
  createAlertsFakeServer,
  readLatestPresenceSwVersion,
  readOpenedAlertReports,
  readPresenceSwVersions,
} from "./board-alerts-server-test-fixture.ts";
import {
  BOARD_ORIGIN,
  bootConnectedServiceWorker,
  createFakeCacheStorage,
  createFakeIndexedDb,
  shownNavigateUrl,
  type BootedServiceWorker,
  type ShownAlertRecord,
} from "./board-alerts-service-worker-test-fixture.ts";

const SCHEDULE_PROJ: ProjectSpec = { id: "local:m1:1111111111111111", name: "排期工作台" };
const THEME_PROJ: ProjectSpec = { id: "local:m1:2222222222222222", name: "深色主题升级" };
const CLAUDE_PLANNER: AgentSpec = { id: "m1:claude-a101", name: "排期主控助手", project: SCHEDULE_PROJ, status: "idle", provider: "claude_code" };
const CODEX_CHECKER: AgentSpec = { id: "m1:codex-b202", name: "脚本巡检工人", project: SCHEDULE_PROJ, status: "new_reply", provider: "codex" };
const AGY_REVIEWER: AgentSpec = { id: "m1:agy-c303", name: "对比度核验工人", project: THEME_PROJ, status: "waiting", provider: "agy" };
const ALL_AGENTS = [CLAUDE_PLANNER, CODEX_CHECKER, AGY_REVIEWER] as const;

const CLAUDE_QID = "q:planask00001";
const AGY_EARLIER_QID = "q:themecmd0001";
const AGY_ALERTED_QID = "q:themeask0002";
const REAL_SW_VERSION_RE = /^(?!legacy$|unsupported$)\S+$/u;

function buildPendingQuestion(
  spec: AgentSpec, id: string, questionNumber: number,
  extra: Record<string, unknown>,
) {
  return makeAlertQuestion({
    id, questionNumber, source: "observed", answerableOnBoard: true,
    agentId: spec.id, agentName: spec.name, provider: spec.provider ?? "claude_code",
    machineCode: "m1", machineLabel: null, projectId: spec.project.id, projectName: spec.project.name,
    isWorkerRole: false, askedAt: "2026-12-20T09:00:00.000Z", ...extra,
  });
}
const CLAUDE_ASK_QUESTION = buildPendingQuestion(CLAUDE_PLANNER, CLAUDE_QID, 1, {
  source: "hook", kind: "ask_user",
  askUser: { items: [{ header: "排期批次", question: "这批排期先发周三场还是周五场？", multiSelect: false, allowFreeText: true, options: [{ label: "先发周三场" }, { label: "周五场一起发" }] }] },
});
const AGY_EARLIER_RUN_APPROVAL = buildPendingQuestion(AGY_REVIEWER, AGY_EARLIER_QID, 2, {
  kind: "approval",
  approval: { toolName: "run_command", summary: "运行对比度扫描", command: "pnpm run check:contrast", inputPreview: "{\"CommandLine\":\"pnpm run check:contrast\"}", suggestions: [] },
});
const AGY_ASK_QUESTION = buildPendingQuestion(AGY_REVIEWER, AGY_ALERTED_QID, 3, {
  kind: "ask_user", askedAt: "2026-12-20T09:03:00.000Z",
  askUser: { items: [{ question: "卡片边框对比度已达标，先发预演还是直接合并？", multiSelect: false, allowFreeText: true, options: [{ label: "先发预演" }, { label: "直接合并" }] }] },
});

resetBoardBetweenTests();

const reportTestAsyncErr = (err: unknown): { readonly ok: false; readonly reason: string } => ({
  ok: false,
  reason: err instanceof Error ? err.message : String(err),
});

const alertPushPayload = (spec: AgentSpec, focus: "waiting" | "error" | "new_reply", questionId: string | null = null) => ({
  title: `${spec.name} · ${spec.project.name}`, body: "状态有更新", tag: `agent:${spec.id}`,
  url: `/?agent=${encodeURIComponent(spec.id)}&focus=${focus}${questionId !== null ? `&question=${encodeURIComponent(questionId)}` : ""}`,
  kind: focus, merged: false, agentId: spec.id, questionId, unreadCounts: { total: 2, waiting: 1, error: 0, newReply: 1 },
});

async function expectConversationOf(spec: AgentSpec): Promise<void> {
  await waitFor(() => {
    expect(screen.getByTestId("conversation-view").textContent, `已切到 ${spec.name} 的对话`).toContain(spec.name);
  });
}

async function expectOverviewWithoutOpenConversation(): Promise<void> {
  await waitFor(() => {
    expect(screen.getAllByTestId(/^project-section-/u)).toHaveLength(2);
  });
  expect(screen.queryByTestId("conversation-view"), "停在总览，没有误进任何对话").toBeNull();
}

async function tapSwitchToAgent(spec: AgentSpec): Promise<void> {
  const user = userEvent.setup();
  const drawerBtn = screen.queryByTestId("mobile-drawer-trigger");
  if (drawerBtn !== null) await tap(user, drawerBtn);
  const scope = drawerBtn !== null ? await screen.findByRole("dialog") : document.body;
  const toggle = (await within(scope).findByTestId(`project-row-${spec.project.id}`)).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await tap(user, toggle);
  await tap(user, await within(scope).findByTestId(`agent-open-${spec.id}`));
  await expectConversationOf(spec);
}

function createGate(): { readonly promise: Promise<void>; release(): void } {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release: () => { release(); } };
}

function createGatedIndexedDbCredentialStore(base: CredentialStore, gate: Promise<void>): CredentialStore {
  return {
    read: () => base.read(),
    write: (token) => { base.write(token); },
    clear: () => { base.clear(); },
    hydrate: async () => {
      await gate;
      return base.hydrate !== undefined ? base.hydrate() : base.read();
    },
  };
}

function replyFixedSwVersion(version: string): (msg: ServiceWorkerMessageForward) => void {
  return (msg) => {
    const parsed = SwClientControlMessageSchema.safeParse(msg.data);
    if (!parsed.success || parsed.data.type !== "orca:get-sw-version") return;
    const reply = buildSwVersionReplyMessage(version);
    if (msg.ports[0] !== undefined) msg.ports[0].postMessage(reply);
    else msg.reply(reply);
  };
}

/** 页面和 Service Worker 的超时改走假时钟：机器被堵住多久它都只走一小步，不会抢在回话前面到点。 */
function useLoadProofClock(): void {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  onTestFinished(() => { vi.useRealTimers(); });
}

/** 慢一拍：比页面愿意等的 400 毫秒短，按假时钟拨过去。 */
const SLOW_SW_REPLY_MS = 300;

it("跨线程夹具校对：回给发话方（event.source）和回给消息带来的端口（event.ports[0]）都支持，且回话都在下一轮宏任务以后才到", async () => {
  const sw = await bootConnectedServiceWorker({ origin: BOARD_ORIGIN, windowUrls: [`${BOARD_ORIGIN}/`] });
  installFakePushEnvironment({
    device: "iphone_standalone", permission: "granted",
    onServiceWorkerMessage: (msg) => {
      sw.receivePageMessage({ data: msg.data, ports: msg.ports, reply: msg.reply }).catch(reportTestAsyncErr);
    },
  });
  const controller = z.object({ postMessage: z.custom<(msg: unknown, transfer?: readonly MessagePort[]) => void>((v) => typeof v === "function") })
    .parse(Reflect.get(navigator.serviceWorker, "controller"));

  const sourceReplies: string[] = [];
  navigator.serviceWorker.addEventListener("message", (ev) => {
    const parsed = SwVersionReplyMessageSchema.safeParse(Reflect.get(ev, "data"));
    if (parsed.success) sourceReplies.push(parsed.data.swVersion);
  });
  controller.postMessage(buildSwVersionQueryMessage());
  await Promise.resolve();
  await Promise.resolve();
  expect(sourceReplies, "微任务内不会提前收到发话方回话").toEqual([]);
  await flushCrossThreadMessages();
  expect(sourceReplies).toHaveLength(1);
  expect(sourceReplies[0] ?? "").toMatch(REAL_SW_VERSION_RE);

  const portReplies: string[] = [];
  const channel = new MessageChannel();
  channel.port1.addEventListener("message", (ev) => {
    const parsed = SwVersionReplyMessageSchema.safeParse(ev.data);
    if (parsed.success) portReplies.push(parsed.data.swVersion);
  });
  channel.port1.start();
  controller.postMessage(buildSwVersionQueryMessage(), [channel.port2]);
  await Promise.resolve();
  await Promise.resolve();
  expect(portReplies, "微任务内不会提前收到端口回话").toEqual([]);
  await flushCrossThreadMessages();
  channel.port1.close();
  expect(portReplies).toEqual(sourceReplies);
});

it("新版 Service Worker 回话慢一拍时：在线上报与点开记录带的都是真版本号，从头到尾不发一次 legacy", async () => {
  useLoadProofClock();
  const server = createAlertsFakeServer();
  server.setQuestions([CLAUDE_ASK_QUESTION]);
  const coldUrl = `/?agent=${encodeURIComponent(CLAUDE_PLANNER.id)}&focus=waiting&question=${encodeURIComponent(CLAUDE_QID)}`;
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(ALL_AGENTS), initialUrl: coldUrl,
  });
  const heldVersionReplies: (() => void)[] = [];
  scene.env.setServiceWorkerMessageHandler((msg) => {
    const deliver = (): void => {
      scene.sw().receivePageMessage({ data: msg.data, ports: msg.ports, reply: msg.reply, clientUrl: window.location.href })
        .catch(reportTestAsyncErr);
    };
    const parsed = SwClientControlMessageSchema.safeParse(msg.data);
    if (parsed.success && parsed.data.type === "orca:get-sw-version") heldVersionReplies.push(deliver);
    else flushCrossThreadMessages(1).then(deliver).catch(reportTestAsyncErr);
  });

  await waitFor(() => { expect(heldVersionReplies, "页面已发出版本查询").toHaveLength(1); });
  await act(async () => { await vi.advanceTimersByTimeAsync(SLOW_SW_REPLY_MS); });
  expect(readPresenceSwVersions(server), "慢回话还没到前不提前报 legacy").not.toContain("legacy");
  for (const reply of heldVersionReplies) reply();

  await expectConversationOf(CLAUDE_PLANNER);
  await screen.findByTestId(`ask-user-dock-${CLAUDE_QID}`);
  await act(async () => { await flushCrossThreadMessages(); });

  await scene.sw().deliverPush(alertPushPayload(CODEX_CHECKER, "new_reply"));
  await scene.sw().clickAlertAt(0);
  await expectConversationOf(CODEX_CHECKER);

  await waitFor(() => {
    expect(readPresenceSwVersions(server).length, "收到 SW 回话后发出在线上报").toBeGreaterThan(0);
    expect(readOpenedAlertReports(server)).toHaveLength(2);
  });
  const presenceVersions = readPresenceSwVersions(server);
  expect(presenceVersions, "在线上报从头到尾不发一次 legacy").not.toContain("legacy");
  for (const version of presenceVersions) {
    expect(version ?? "").toMatch(REAL_SW_VERSION_RE);
  }
  const openedReports = readOpenedAlertReports(server);
  expect(openedReports.map((r) => ({ agentId: r.agentId, route: r.route }))).toEqual([
    { agentId: CLAUDE_PLANNER.id, route: "url" },
    { agentId: CODEX_CHECKER.id, route: "message" },
  ]);
  expect(openedReports[0]?.swVersion ?? "", "第一条点开记录（url）不发 legacy").toMatch(REAL_SW_VERSION_RE);
  expect(openedReports[1]?.swVersion ?? "", "第二条点开记录（message）不发 legacy").toMatch(REAL_SW_VERSION_RE);
});

it("旧版 Service Worker 从不回话时：过一个有限的等待后照样上报 legacy，页面不卡住、点开记录不丢", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  onTestFinished(() => { vi.useRealTimers(); });
  const server = createAlertsFakeServer();
  server.setQuestions([CLAUDE_ASK_QUESTION]);
  const env = installFakePushEnvironment({ device: "iphone_standalone", permission: "granted" });
  const coldPath = `/?agent=${encodeURIComponent(CLAUDE_PLANNER.id)}&focus=waiting&question=${encodeURIComponent(CLAUDE_QID)}`;
  renderAlertsBoard({
    server, device: "iphone_standalone", snapshot: boardSnapshot(ALL_AGENTS), baseUrl: BOARD_ORIGIN,
    locationHistory: {
      location: { pathname: "/", search: coldPath.slice(1), hash: "" },
      history: { replaceState: () => undefined },
    },
  });

  await expectConversationOf(CLAUDE_PLANNER);
  await screen.findByTestId(`ask-user-dock-${CLAUDE_QID}`);
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });

  act(() => {
    env.postFromServiceWorker({
      type: "orca:navigate-alert", url: `/?agent=${encodeURIComponent(CODEX_CHECKER.id)}&focus=new_reply`,
      agentId: CODEX_CHECKER.id, focus: "new_reply", questionId: null, clickId: "click-legacy-sw-1",
    });
  });
  await expectConversationOf(CODEX_CHECKER);
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });

  await waitFor(() => {
    expect(readLatestPresenceSwVersion(server), "有限等待后在线上报回退为 legacy").toBe("legacy");
    expect(readOpenedAlertReports(server)).toHaveLength(2);
  });
  expect(readOpenedAlertReports(server)).toMatchObject([
    { agentId: CLAUDE_PLANNER.id, route: "url", swVersion: "legacy" },
    { agentId: CODEX_CHECKER.id, route: "message", swVersion: "legacy" },
  ]);
});

it("控制权换给新版（controllerchange）以后：清掉旧版本缓存，之后的在线上报和点开记录都带新版本号", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  onTestFinished(() => { vi.useRealTimers(); });
  const server = createAlertsFakeServer();
  const caches = createFakeCacheStorage(BOARD_ORIGIN);
  const indexedDb = createFakeIndexedDb();
  const env = installFakePushEnvironment({ device: "iphone_standalone", permission: "granted", caches, indexedDb });
  renderAlertsBoard({
    server, device: "iphone_standalone", snapshot: boardSnapshot(ALL_AGENTS), baseUrl: BOARD_ORIGIN,
  });
  await expectOverviewWithoutOpenConversation();
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(readLatestPresenceSwVersion(server)).toBe("legacy");

  act(() => {
    env.switchServiceWorkerController({
      scriptUrl: `${BOARD_ORIGIN}/service-worker.js?v=prev`,
      onServiceWorkerMessage: replyFixedSwVersion("sw-0.0.0-prev"),
    });
  });
  await act(async () => { await flushCrossThreadMessages(); });
  await waitFor(() => { expect(readLatestPresenceSwVersion(server)).toBe("sw-0.0.0-prev"); });

  const nextSw = await bootConnectedServiceWorker({
    origin: BOARD_ORIGIN, caches, indexedDb, windowUrls: [`${BOARD_ORIGIN}/`],
    onWindowMessage: (message) => { env.postFromServiceWorker(message); },
  });
  act(() => {
    env.switchServiceWorkerController({
      scriptUrl: `${BOARD_ORIGIN}/service-worker.js`,
      onServiceWorkerMessage: (msg) => {
        nextSw.receivePageMessage({ data: msg.data, ports: msg.ports, reply: msg.reply }).catch(reportTestAsyncErr);
      },
    });
    env.postFromServiceWorker({
      type: "orca:navigate-alert", url: `/?agent=${encodeURIComponent(CODEX_CHECKER.id)}&focus=new_reply`,
      agentId: CODEX_CHECKER.id, focus: "new_reply", questionId: null, clickId: "click-after-claim-1",
    });
  });
  await expectConversationOf(CODEX_CHECKER);
  await act(async () => { await flushCrossThreadMessages(); });

  await waitFor(() => {
    expect(readLatestPresenceSwVersion(server)).not.toBe("sw-0.0.0-prev");
    expect(readOpenedAlertReports(server)).toHaveLength(1);
  });
  const upgradedVersion = readLatestPresenceSwVersion(server);
  expect(upgradedVersion ?? "", "controllerchange 后在线上报更新为新版本号").toMatch(REAL_SW_VERSION_RE);
  expect(upgradedVersion).not.toBe("sw-0.0.0-prev");
  expect(readOpenedAlertReports(server)[0]).toMatchObject({
    agentId: CODEX_CHECKER.id, route: "message", swVersion: upgradedVersion,
  });
});

it("重新打开页面时取一次待取去处：Cache Storage 里有没过期的待取记录且页面带着空参数新开，就绪后跳到那个对话与那道题，用过即作废", async () => {
  useLoadProofClock();
  const server = createAlertsFakeServer();
  server.setQuestions([AGY_EARLIER_RUN_APPROVAL, AGY_ASK_QUESTION]);
  const caches = createFakeCacheStorage(BOARD_ORIGIN);
  const indexedDb = createFakeIndexedDb();
  const closedSw = await bootConnectedServiceWorker({ origin: BOARD_ORIGIN, caches, indexedDb, windowUrls: [] });
  await closedSw.deliverPush(alertPushPayload(AGY_REVIEWER, "waiting", AGY_ALERTED_QID));
  await closedSw.clickAlertAt(0);

  await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(ALL_AGENTS),
    initialUrl: "/", caches, indexedDb,
  });

  await expectConversationOf(AGY_REVIEWER);
  await screen.findByTestId(`ask-user-dock-${AGY_ALERTED_QID}`);
  expect(screen.queryByTestId(`approval-dock-${AGY_EARLIER_QID}`), "停在提醒说的那道题上").toBeNull();
  await waitFor(() => {
    expect(readOpenedAlertReports(server)).toMatchObject([{ agentId: AGY_REVIEWER.id, route: "pickup" }]);
  });
  expect(readOpenedAlertReports(server)[0]?.swVersion ?? "").toMatch(REAL_SW_VERSION_RE);

  await tapSwitchToAgent(CLAUDE_PLANNER);
  act(() => { setDocumentVisibility("hidden"); setDocumentVisibility("visible"); });
  await act(async () => { await flushCrossThreadMessages(); });
  expect(screen.getByTestId("conversation-view").textContent, "记录已用掉，再切后台切回来不再重跳").toContain(CLAUDE_PLANNER.name);
  expect(readOpenedAlertReports(server)).toHaveLength(1);
});

it("重新打开页面时没有待取记录、或记录已过期：直接点主屏幕图标带着空参数新开页面不跳", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  onTestFinished(() => { vi.useRealTimers(); });
  const freshServer = createAlertsFakeServer();
  await mountConnectedAlertScene({
    device: "iphone_standalone", server: freshServer, snapshot: boardSnapshot(ALL_AGENTS), initialUrl: "/",
  });
  await expectOverviewWithoutOpenConversation();
  expect(readOpenedAlertReports(freshServer)).toEqual([]);
  cleanup();

  const expiredServer = createAlertsFakeServer();
  const caches = createFakeCacheStorage(BOARD_ORIGIN);
  const indexedDb = createFakeIndexedDb();
  const closedSw = await bootConnectedServiceWorker({ origin: BOARD_ORIGIN, caches, indexedDb, windowUrls: [] });
  await closedSw.deliverPush(alertPushPayload(CODEX_CHECKER, "new_reply"));
  await closedSw.clickAlertAt(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });

  await mountConnectedAlertScene({
    device: "iphone_standalone", server: expiredServer, snapshot: boardSnapshot(ALL_AGENTS),
    initialUrl: "/", caches, indexedDb,
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(1_500); await flushCrossThreadMessages(); });
  await expectOverviewWithoutOpenConversation();
  expect(readOpenedAlertReports(expiredServer), "过期记录新开页面不跳、不记 alert_opened").toEqual([]);
});

it("凭证从 IndexedDB 异步读回的空档里送到 orca:navigate-alert：不丢消息，凭证和快照就绪后跳到那个对话与那道题", async () => {
  useLoadProofClock();
  const server = createAlertsFakeServer();
  server.setQuestions([AGY_EARLIER_RUN_APPROVAL, AGY_ASK_QUESTION]);
  const indexedDb = createFakeIndexedDb();
  await writeTokenToIndexedDb(indexedDb, "tok-owner");
  const hydrationGate = createGate();
  const asyncStore = createGatedIndexedDbCredentialStore(
    createBrowserCredentialStore({ storage: createMemoryStorage(), indexedDb }),
    hydrationGate.promise,
  );
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: null, initialUrl: "/",
    indexedDb, credentialStore: asyncStore,
  });
  expect(asyncStore.read(), "首帧凭证尚未从 IndexedDB 读回").toBeNull();

  act(() => {
    scene.env.postFromServiceWorker({
      type: "orca:navigate-alert",
      url: `/?agent=${encodeURIComponent(AGY_REVIEWER.id)}&focus=waiting&question=${encodeURIComponent(AGY_ALERTED_QID)}`,
      agentId: AGY_REVIEWER.id, focus: "waiting", questionId: AGY_ALERTED_QID, clickId: "click-during-idb-hydration-1",
    });
  });
  await act(async () => { await Promise.resolve(); });
  expect(asyncStore.read(), "消息到达时尚未完成凭证恢复").toBeNull();

  hydrationGate.release();
  await waitFor(() => { expect(asyncStore.read()).toBe("tok-owner"); });
  act(() => { scene.feed().push(boardSnapshot(ALL_AGENTS)); });

  await expectConversationOf(AGY_REVIEWER);
  await screen.findByTestId(`ask-user-dock-${AGY_ALERTED_QID}`);
  expect(screen.queryByTestId(`approval-dock-${AGY_EARLIER_QID}`)).toBeNull();
  await waitFor(() => {
    expect(readOpenedAlertReports(server)).toMatchObject([{ agentId: AGY_REVIEWER.id, route: "message" }]);
  });
  expect(readOpenedAlertReports(server)[0]?.swVersion ?? "").toMatch(REAL_SW_VERSION_RE);
});

it("401 清掉凭证时：快照到达前排队没跳成的去处作废，重新配对后不被拉到旧提醒的对话", async () => {
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: null, initialUrl: "/",
  });
  await waitFor(() => { expect(scene.feed().connectCount, "旧凭证已连上事件流但快照尚未到达").toBe(1); });

  act(() => {
    scene.env.postFromServiceWorker({
      type: "orca:navigate-alert", url: `/?agent=${encodeURIComponent(CODEX_CHECKER.id)}&focus=new_reply`,
      agentId: CODEX_CHECKER.id, focus: "new_reply", questionId: null, clickId: "click-queued-before-401",
    });
    scene.feed().failCurrent(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" }));
  });
  await screen.findByTestId("auth-required");

  act(() => {
    window.location.hash = "#code=otc_reauth_queued_401";
    window.dispatchEvent(new Event("hashchange"));
  });
  await waitFor(() => { expect(scene.feed().connectCount, "重新配对后建立新会话事件流").toBe(2); });
  act(() => { scene.feed().push(boardSnapshot(ALL_AGENTS)); });

  await expectOverviewWithoutOpenConversation();
  expect(readOpenedAlertReports(server)).toEqual([]);
});

it("401 清掉凭证时：Cache Storage 里的待取记录一并作废，重新配对后进看板或切回前台都不跳旧提醒的对话", async () => {
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(ALL_AGENTS), initialUrl: "/",
    swOptions: { dropPostMessage: true },
  });
  await expectOverviewWithoutOpenConversation();

  act(() => { setDocumentVisibility("hidden"); });
  await scene.sw().deliverPush(alertPushPayload(AGY_REVIEWER, "waiting"));
  await scene.sw().clickAlertAt(0);
  act(() => {
    scene.feed().failCurrent(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" }));
  });
  await screen.findByTestId("auth-required");

  act(() => {
    setDocumentVisibility("visible", false);
    window.location.hash = "#code=otc_reauth_cache_401";
    window.dispatchEvent(new Event("hashchange"));
  });
  await waitFor(() => { expect(scene.feed().connectCount, "重新配对后建立新会话事件流").toBe(2); });
  act(() => { scene.feed().push(boardSnapshot(ALL_AGENTS)); });

  await expectOverviewWithoutOpenConversation();
  act(() => { setDocumentVisibility("hidden"); setDocumentVisibility("visible"); });
  await act(async () => { await flushCrossThreadMessages(); });
  expect(screen.queryByTestId("conversation-view"), "旧待取记录已在 401 时作废，切回前台也不跳").toBeNull();
  expect(readOpenedAlertReports(server)).toEqual([]);
});

it("待取去处取走即作废：页面整个重开（页面里记过的点按编号清零）以后、60 秒以内也不会再跳一次", async () => {
  const server = createAlertsFakeServer();
  server.setQuestions([AGY_ASK_QUESTION]);
  const caches = createFakeCacheStorage(BOARD_ORIGIN);
  const indexedDb = createFakeIndexedDb();
  const closedSw = await bootConnectedServiceWorker({ origin: BOARD_ORIGIN, caches, indexedDb, windowUrls: [] });
  await closedSw.deliverPush(alertPushPayload(AGY_REVIEWER, "waiting", AGY_ALERTED_QID));
  await closedSw.clickAlertAt(0);
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(ALL_AGENTS), initialUrl: "/", caches, indexedDb,
  });
  await expectConversationOf(AGY_REVIEWER);

  // 模拟整个重开的新页面，避免同一标签页的 sessionStorage 恢复上次打开的对话。
  window.sessionStorage.clear();
  scene.reopenAtUrl("/");
  await expectOverviewWithoutOpenConversation();
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  expect(screen.queryByTestId("conversation-view"), "记录上次已经取走，重开不再跳").toBeNull();
  expect(readOpenedAlertReports(server)).toHaveLength(1);
});

/** 通知中心：同一个 tag 只留最后一条，close() 收掉；后台脚本经 registration.getNotifications() 看到的就是这些。 */
function attachNotificationCenter(sw: BootedServiceWorker): () => readonly ShownAlertRecord[] {
  const closed = new Set<ShownAlertRecord>();
  const live = (): readonly ShownAlertRecord[] =>
    [...new Map(sw.alerts.map((alert) => [alert.options.tag, alert])).values()].filter((alert) => !closed.has(alert));
  const registration: unknown = Reflect.get(sw.scope, "registration");
  if (typeof registration !== "object" || registration === null) throw new Error("fake registration missing");
  Reflect.set(registration, "getNotifications", (filter?: { readonly tag?: string }) => Promise.resolve(
    live().filter((alert) => filter?.tag === undefined || alert.options.tag === filter.tag)
      .map((alert) => ({ ...alert.options, title: alert.title, close: () => { closed.add(alert); } })),
  ));
  return live;
}

/** 人在通知中心点这一条：带 navigate 的系统自己打开（只差 # 后面的不重开页面），不带的走 notificationclick。 */
async function tapInNotificationCenter(
  scene: Awaited<ReturnType<typeof mountConnectedAlertScene>>, alert: ShownAlertRecord,
): Promise<void> {
  act(() => { setDocumentVisibility("hidden"); });
  const navigate = shownNavigateUrl(alert);
  if (navigate === undefined) {
    await scene.sw().clickAlertAt(scene.sw().alerts.indexOf(alert));
    act(() => { setDocumentVisibility("visible"); });
    return;
  }
  const next = new URL(navigate);
  const now = new URL(window.location.href);
  const onlyHashDiffers = next.hash !== "" && `${next.origin}${next.pathname}${next.search}` === `${now.origin}${now.pathname}${now.search}`;
  if (!onlyHashDiffers) { scene.reopenAtUrl(navigate); return; }
  act(() => { window.location.hash = next.hash; setDocumentVisibility("visible"); });
}

it("提醒弹出来时还没有草稿、之后才打了半句话：再点通知中心里那条提醒，进提醒说的对话，打了一半的字不能丢", async () => {
  useLoadProofClock();
  const draft = "**结论。**后文接着核对接口，全角标点：逗号、问号？还有 mixed 中英 text（括号）……";
  const server = createAlertsFakeServer();
  server.setQuestions([AGY_ASK_QUESTION]);
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, snapshot: boardSnapshot(ALL_AGENTS) });
  const liveAlerts = attachNotificationCenter(scene.sw());
  await tapSwitchToAgent(CLAUDE_PLANNER);
  act(() => { setDocumentVisibility("hidden"); });
  await scene.sw().deliverPush(alertPushPayload(AGY_REVIEWER, "waiting", AGY_ALERTED_QID));
  act(() => { setDocumentVisibility("visible"); });

  fireEvent.change(await screen.findByTestId("composer-textarea"), { target: { value: draft } });
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });
  const alert = liveAlerts().find((shown) => shown.options.tag === `agent:${AGY_REVIEWER.id}`);
  expect(alert, "提醒还在通知中心，点得到").toBeDefined();
  if (alert === undefined) return;
  await tapInNotificationCenter(scene, alert);

  await expectConversationOf(AGY_REVIEWER);
  await tapSwitchToAgent(CLAUDE_PLANNER);
  expect(await screen.findByTestId("composer-textarea"), "没发出去的字一字不差还在").toHaveProperty("value", draft);
});

it("不认识的 Service Worker 消息即使带齐全部跳转字段也不跳、不报、不占掉 clickId；紧接着真 orca:navigate-alert 照常跳转", async () => {
  const server = createAlertsFakeServer();
  server.setQuestions([CLAUDE_ASK_QUESTION, AGY_ASK_QUESTION]);
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(ALL_AGENTS), initialUrl: "/",
  });
  await expectOverviewWithoutOpenConversation();

  const sharedClickId = "click-shared-with-unrecognized-msg";
  const fullTargetFields = {
    url: `/?agent=${encodeURIComponent(CLAUDE_PLANNER.id)}&focus=waiting&question=${encodeURIComponent(CLAUDE_QID)}`,
    agentId: CLAUDE_PLANNER.id,
    focus: "waiting",
    questionId: CLAUDE_QID,
    clickId: sharedClickId,
  };
  act(() => {
    scene.env.postFromServiceWorker({ type: "orca:something-else", ...fullTargetFields });
    scene.env.postFromServiceWorker({ ...fullTargetFields });
    scene.env.postFromServiceWorker({ type: "", ...fullTargetFields });
  });
  await act(async () => { await flushCrossThreadMessages(); });
  await expectOverviewWithoutOpenConversation();
  expect(readOpenedAlertReports(server), "不认识的消息字段再全也不触发跳转和上报").toEqual([]);

  act(() => {
    scene.env.postFromServiceWorker({
      type: "orca:navigate-alert",
      url: `/?agent=${encodeURIComponent(AGY_REVIEWER.id)}&focus=waiting&question=${encodeURIComponent(AGY_ALERTED_QID)}`,
      agentId: AGY_REVIEWER.id,
      focus: "waiting",
      questionId: AGY_ALERTED_QID,
      clickId: sharedClickId,
    });
  });
  await expectConversationOf(AGY_REVIEWER);
  await screen.findByTestId(`ask-user-dock-${AGY_ALERTED_QID}`);
  expect(screen.getByTestId("conversation-view").textContent).not.toContain(CLAUDE_PLANNER.name);
  await waitFor(() => {
    expect(readOpenedAlertReports(server)).toMatchObject([{ agentId: AGY_REVIEWER.id, route: "message" }]);
  });
});
