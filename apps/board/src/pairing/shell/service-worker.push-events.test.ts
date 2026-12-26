// @vitest-environment happy-dom
import { AgentIdSchema, QuestionIdSchema } from "@orca-board/contract";
import { t } from "@orca-board/i18n";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { expect, it, onTestFinished } from "vitest";
import { flushCrossThreadMessages, installFakePushEnvironment, setDocumentVisibility, type DeviceKind } from "../../testing/board-alerts/board-alerts-browser-test-fixture.ts";
import { boardSnapshot, type AgentSpec, type ProjectSpec } from "../../testing/board-alerts/board-alerts-data-test-fixture.ts";
import { makeAlertQuestion, mountConnectedAlertScene, renderAlertsBoard, resetBoardBetweenTests, tap } from "../../testing/board-alerts/board-alerts-render-test-fixture.tsx";
import { createAlertsFakeServer } from "../../testing/board-alerts/board-alerts-server-test-fixture.ts";
import {
  BOARD_ORIGIN, alertTarget, bootConnectedServiceWorker, createFakeCacheStorage, createFakeIndexedDb, shownNavigateUrl,
  type BootedServiceWorker, type FakeIndexedDb,
} from "../../testing/board-alerts/board-alerts-service-worker-test-fixture.ts";
import { SHELL_CACHE_PREFIX } from "./shell-assets.ts";

// service-worker.ts 在全局里接上推送、点开提醒、主屏幕独立应用（navigator.standalone === true）与未发草稿状态持久记忆、以及前台自动换新版。

resetBoardBetweenTests();

const FACTORY: ProjectSpec = { id: "local:m1:aaaaaaaaaaaaaaaa", name: "社交内容工厂" };
const CLAUDE_AGENT: AgentSpec = { id: AgentIdSchema.parse("m1:claude-7f3a"), name: "总控助手", project: FACTORY, status: "idle", provider: "claude_code" };
const CODEX_AGENT: AgentSpec = { id: AgentIdSchema.parse("m1:codex-9b2c"), name: "迁移执行工人", project: FACTORY, status: "idle", provider: "codex" };
const AGY_AGENT: AgentSpec = { id: AgentIdSchema.parse("m1:agy-4e1d"), name: "夜间配色工人", project: FACTORY, status: "idle", provider: "agy" };
const QUESTION_ID = QuestionIdSchema.parse("q:askperm0001");

const AI_ALERT_CASES = [
  { label: "Claude（AskUserQuestion 等你回答）", agentId: CLAUDE_AGENT.id, focus: "waiting", questionId: QUESTION_ID, url: `/?agent=${encodeURIComponent(CLAUDE_AGENT.id)}&focus=waiting&question=${encodeURIComponent(QUESTION_ID)}` },
  { label: "Codex（exec_command 出错）", agentId: CODEX_AGENT.id, focus: "error", questionId: null, url: `/?agent=${encodeURIComponent(CODEX_AGENT.id)}&focus=error` },
  { label: "Antigravity（ask_question 待查看）", agentId: AGY_AGENT.id, focus: "new_reply", questionId: null, url: `/?agent=${encodeURIComponent(AGY_AGENT.id)}&focus=new_reply` },
] as const;

const ASK_DRAFT_Q = makeAlertQuestion({
  id: QUESTION_ID, questionNumber: 1, source: "hook", answerableOnBoard: true, kind: "ask_user",
  agentId: CLAUDE_AGENT.id, agentName: CLAUDE_AGENT.name, provider: "claude_code", machineCode: "m1", machineLabel: null,
  projectId: FACTORY.id, projectName: FACTORY.name, isWorkerRole: false, askedAt: "2026-12-20T09:00:00.000Z",
  askUser: { items: [{ header: "方案", question: "现在合入吗？", multiSelect: false, allowFreeText: true, options: [{ label: "现在合入" }, { label: "稍后" }] }] },
});

function setHappyDomOrigin(origin: string): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setUrl: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setURL") : undefined;
  if (typeof setUrl === "function") Reflect.apply(setUrl, api, [`${origin}/`]);
}

function makePushPayload(item: { readonly agentId: string; readonly focus: string; readonly questionId: string | null; readonly url: string }) {
  return {
    title: "orca-board", body: "状态有更新", tag: `agent:${item.agentId}`, url: item.url,
    kind: item.focus, merged: false, agentId: item.agentId, questionId: item.questionId,
    unreadCounts: { total: 2, waiting: 1, error: 0, newReply: 1 },
  };
}

/** 打开一次 `device` 设备的看板，让页面与 Service Worker #1 完成握手，随后把页面与 SW #1 都关掉，只留下持久的 CacheStorage 与 IndexedDB。 */
async function recordDeviceSessionThenKillSw(device: DeviceKind): Promise<{ readonly caches: CacheStorage; readonly indexedDb: FakeIndexedDb }> {
  setHappyDomOrigin(BOARD_ORIGIN);
  const caches = createFakeCacheStorage(BOARD_ORIGIN);
  const indexedDb = createFakeIndexedDb();
  const sw1 = await bootConnectedServiceWorker({ origin: BOARD_ORIGIN, caches, indexedDb, windowUrls: [`${BOARD_ORIGIN}/`] });
  const pendingFromPage: Promise<void>[] = [];
  installFakePushEnvironment({
    device, permission: "granted", caches, indexedDb,
    onServiceWorkerMessage: (msg) => { pendingFromPage.push(sw1.receivePageMessage({ data: msg.data, ports: msg.ports, reply: msg.reply })); },
  });
  const board = renderAlertsBoard({
    server: createAlertsFakeServer(), device, snapshot: boardSnapshot([CLAUDE_AGENT, CODEX_AGENT, AGY_AGENT]),
    locationHistory: { location: window.location, history: window.history },
  });
  if (device !== "iphone_safari") await waitFor(() => { expect(screen.getAllByTestId(/^project-section-/u)).toHaveLength(1); });
  await act(async () => { await flushCrossThreadMessages(); await Promise.all(pendingFromPage); });
  board.unmount();
  return { caches, indexedDb };
}

it("离线外壳的 install / activate / fetch 照旧挂着，push 与 notificationclick 也挂上", async () => {
  setHappyDomOrigin(BOARD_ORIGIN);
  const sw = await bootConnectedServiceWorker();

  expect([...sw.listeners.keys()]).toEqual(expect.arrayContaining(["install", "activate", "fetch", "push", "notificationclick"]));
});

it("push 事件（从没打开过主屏幕应用的全新 SW）：弹出提醒、按未处理总数设角标，且不带 navigate", async () => {
  setHappyDomOrigin(BOARD_ORIGIN);
  const sw = await bootConnectedServiceWorker();

  await sw.deliverPush(makePushPayload(AI_ALERT_CASES[2]));

  expect(sw.alerts).toMatchObject([{ title: "orca-board", options: { body: "状态有更新", tag: `agent:${AGY_AGENT.id}` } }]);
  expect(shownNavigateUrl(sw.alerts[0])).toBeUndefined();
  expect(sw.badgeCalls).toEqual([2]);
});

it.each([
  { label: "没有载荷", data: null },
  { label: "载荷读取时抛错", data: { text: () => { throw new TypeError("cannot decode push data"); } } },
])("push 事件$label：不抛错，仍弹一条兜底提醒", async ({ data }) => {
  setHappyDomOrigin(BOARD_ORIGIN);
  const sw = await bootConnectedServiceWorker();

  await sw.dispatch("push", { data });

  expect(sw.alerts).toHaveLength(1);
});

it.each(["iphone_standalone", "ipad_standalone"] as const)(
  "主屏幕应用（%s）打开过一次且没有未发内容时，Service Worker 被系统杀掉重起，三种 AI 的单条推送都带同源完整 navigate 地址，合成提醒带首页，外站地址不放行",
  async (device) => {
    const surviving = await recordDeviceSessionThenKillSw(device);
    const sw2 = await bootConnectedServiceWorker({ origin: BOARD_ORIGIN, ...surviving });

    for (const [idx, sample] of AI_ALERT_CASES.entries()) {
      await sw2.deliverPush(makePushPayload(sample));
      const shown = sw2.alerts[idx];
      expect(shownNavigateUrl(shown), `${device} 上 ${sample.label} 带完整同源 navigate`).toBe(
        new URL(sample.url, BOARD_ORIGIN).href,
      );
    }

    await sw2.deliverPush({
      title: "2 个 AI 等你", body: "社交内容工厂 2", tag: "merged:waiting", url: "/",
      kind: "waiting", merged: true, agentId: null, questionId: null,
      unreadCounts: { total: 2, waiting: 2, error: 0, newReply: 0 },
    });
    expect(shownNavigateUrl(sw2.alerts[3]), "几个 AI 合成一条的提醒照旧开首页，带总览标记好和手动刷新分开").toBe(`${BOARD_ORIGIN}/?alert_overview=1`);

    await sw2.deliverPush({
      ...makePushPayload(AI_ALERT_CASES[0]),
      url: "https://evil.example/?agent=m1:claude-7f3a&focus=waiting",
    });
    expect(shownNavigateUrl(sw2.alerts[4]), "载荷里带外站地址时绝不把外站写进 navigate").toBe(`${BOARD_ORIGIN}/`);
  },
);

it("主屏幕应用（iphone_standalone）发话框里有未发文字时立即通知 SW（不用等切后台）：即使 SW 重起提醒也不带 navigate；清空后即使 SW 重起又恢复带 navigate", async () => {
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server: createAlertsFakeServer(),
    snapshot: boardSnapshot([CLAUDE_AGENT, CODEX_AGENT, AGY_AGENT]),
  });
  const user = userEvent.setup();
  const toggle = (await screen.findByTestId(`project-row-${FACTORY.id}`)).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await tap(user, toggle);
  await tap(user, await within(document.body).findByTestId(`agent-open-${CLAUDE_AGENT.id}`));
  const textarea = await screen.findByTestId("composer-textarea");
  fireEvent.change(textarea, { target: { value: "未发出的草稿留在内存里" } });
  await act(async () => { await flushCrossThreadMessages(); });

  await scene.restartSw();
  await scene.sw().deliverPush(makePushPayload(AI_ALERT_CASES[1]));
  expect(shownNavigateUrl(scene.sw().alerts[0]), "有未发内容时不带 navigate，免得系统把页面整个重开冲掉草稿").toBeUndefined();

  fireEvent.change(textarea, { target: { value: "" } });
  await act(async () => { await flushCrossThreadMessages(); });

  await scene.restartSw();
  await scene.sw().deliverPush(makePushPayload(AI_ALERT_CASES[1]));
  expect(shownNavigateUrl(scene.sw().alerts[0]), "清空未发内容后下一条提醒恢复带完整同源 navigate").toBe(
    new URL(AI_ALERT_CASES[1].url, BOARD_ORIGIN).href,
  );
});

it("复用版本更新同一个未发内容判断：只有图片、引用或答题自由回答草稿时立即通知 SW 禁带 navigate，移除后立即恢复", async () => {
  const user = userEvent.setup();
  const server = createAlertsFakeServer();
  server.setConversationReply(CLAUDE_AGENT.id, "Plan verified:\n```ts\nconst ok = true;\n```");
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot([CLAUDE_AGENT, CODEX_AGENT, AGY_AGENT]),
  });
  const toggle = (await screen.findByTestId(`project-row-${FACTORY.id}`)).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await tap(user, toggle);
  await tap(user, await screen.findByTestId(`agent-open-${CLAUDE_AGENT.id}`));
  const reply = await screen.findByTestId("block-assistant-b-reply");
  const codexPush = makePushPayload(AI_ALERT_CASES[1]);
  const codexUrl = new URL(codexPush.url, BOARD_ORIGIN).href;

  fireEvent.change(screen.getByTestId("composer-image-input"), { target: { files: [new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "draft.png", { type: "image/png" })] } });
  const imgStrip = await screen.findByTestId("composer-image-strip");
  await act(async () => { await flushCrossThreadMessages(); });
  await scene.sw().deliverPush(codexPush);
  expect(shownNavigateUrl(scene.sw().alerts[0]), "只有未发图片时也不带 navigate").toBeUndefined();
  await tap(user, within(imgStrip).getByRole("button", { name: t("zh-CN", "conversation.composer_remove_image_aria", { name: "draft.png" }) }));
  await waitFor(() => { expect(screen.queryByTestId("composer-image-strip")).toBeNull(); });
  await act(async () => { await flushCrossThreadMessages(); });
  await scene.sw().deliverPush(codexPush);
  expect(shownNavigateUrl(scene.sw().alerts[1])).toBe(codexUrl);

  await tap(user, within(reply).getByRole("button", { name: t("zh-CN", "conversation.quote_code_block_aria") }));
  const quoteStrip = await screen.findByTestId("composer-quote-strip");
  await act(async () => { await flushCrossThreadMessages(); });
  await scene.sw().deliverPush(codexPush);
  expect(shownNavigateUrl(scene.sw().alerts[2]), "只有未发引用时也不带 navigate").toBeUndefined();
  await tap(user, within(quoteStrip).getByRole("button", { name: t("zh-CN", "conversation.composer_remove_quote_aria") }));
  await waitFor(() => { expect(screen.queryByTestId("composer-quote-strip")).toBeNull(); });
  await act(async () => { await flushCrossThreadMessages(); });
  await scene.sw().deliverPush(codexPush);
  expect(shownNavigateUrl(scene.sw().alerts[3])).toBe(codexUrl);

  server.setQuestions([ASK_DRAFT_Q]);
  scene.reopenAtUrl(`/?agent=${encodeURIComponent(CLAUDE_AGENT.id)}&focus=waiting&question=${encodeURIComponent(QUESTION_ID)}`);
  const askBox = within(await screen.findByTestId(`ask-user-dock-${QUESTION_ID}`)).getByRole("textbox");
  fireEvent.change(askBox, { target: { value: "先保留现状" } });
  await act(async () => { await flushCrossThreadMessages(); });
  await scene.sw().deliverPush(codexPush);
  expect(shownNavigateUrl(scene.sw().alerts[4]), "提问卡里有未提交自由回答草稿时也不带 navigate").toBeUndefined();
  fireEvent.change(askBox, { target: { value: "" } });
  await act(async () => { await flushCrossThreadMessages(); });
  await scene.sw().deliverPush(codexPush);
  expect(shownNavigateUrl(scene.sw().alerts[5])).toBe(codexUrl);
});

it.each(["desktop", "android_standalone", "iphone_safari"] as const)(
  "非 iOS/iPadOS 主屏幕应用（%s，navigator.standalone 不为 true）：即使打开过看板、SW 重起后收到推送，提醒也一律不带 navigate",
  async (device) => {
    const surviving = await recordDeviceSessionThenKillSw(device);
    const sw2 = await bootConnectedServiceWorker({ origin: BOARD_ORIGIN, ...surviving });

    for (const [idx, sample] of AI_ALERT_CASES.entries()) {
      await sw2.deliverPush(makePushPayload(sample));
      expect(shownNavigateUrl(sw2.alerts[idx]), `${device} 一律不带 navigate`).toBeUndefined();
    }
  },
);

it("notificationclick 事件，没有打开的窗口：关掉提醒，新开看板窗口去那个 AI", async () => {
  setHappyDomOrigin(BOARD_ORIGIN);
  const sw = await bootConnectedServiceWorker();
  await sw.deliverPush(makePushPayload(AI_ALERT_CASES[2]));

  await sw.clickAlertAt(0);

  expect(sw.log).toEqual(["close", "openWindow"]);
  expect(sw.openedUrls.map(alertTarget)).toEqual([{
    origin: BOARD_ORIGIN, pathname: "/", agent: AGY_AGENT.id, focus: "new_reply", question: null,
  }]);
});

it("notificationclick 事件（电脑浏览器，看板已开着）：提醒不带 navigate，点提醒只聚焦并发消息，不多开窗口", async () => {
  const surviving = await recordDeviceSessionThenKillSw("desktop");
  const sw = await bootConnectedServiceWorker({ origin: BOARD_ORIGIN, ...surviving, windowUrls: [`${BOARD_ORIGIN}/`] });
  await sw.deliverPush(makePushPayload(AI_ALERT_CASES[0]));
  expect(shownNavigateUrl(sw.alerts[0])).toBeUndefined();

  await sw.clickAlertAt(0);

  expect(sw.log).toEqual(["close", "focus", "postMessage"]);
  expect(sw.openedUrls, "电脑浏览器不多开页").toEqual([]);
  expect(sw.windows[0]?.messages).toMatchObject([{
    type: "orca:navigate-alert", agentId: CLAUDE_AGENT.id, focus: "waiting", questionId: QUESTION_ID,
  }]);
});

function makeShellFetch(): (input: RequestInfo | URL) => Promise<Response> {
  const html = '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-v2.css" /></head><body><script type="module" src="/assets/index-v2.js"></script></body></html>';
  return (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const path = new URL(url, BOARD_ORIGIN).pathname;
    if (path === "/") return Promise.resolve(new Response(html, { status: 200, headers: { "content-type": "text/html" } }));
    return Promise.resolve(new Response("ok", { status: 200, headers: { "content-type": "text/javascript" } }));
  };
}

it("情形 11（现在就绿）：不用把看板彻底关掉，切回前台触发 update() 后新版 SW 经 skipWaiting + claim 接管并清掉旧壳缓存", async () => {
  onTestFinished(() => { setDocumentVisibility("visible", false); });
  setHappyDomOrigin(BOARD_ORIGIN);
  const caches = createFakeCacheStorage(BOARD_ORIGIN);
  const staleBucket = `${SHELL_CACHE_PREFIX}2026-12-01:/service-worker.js`;
  await (await caches.open(staleBucket)).put(`${BOARD_ORIGIN}/`, new Response("<h1>stale</h1>"));

  const state: { upgradedSw: BootedServiceWorker | null; updateCount: number } = { upgradedSw: null, updateCount: 0 };
  installFakePushEnvironment({ device: "iphone_standalone", permission: "granted", caches });
  const reg = await navigator.serviceWorker.getRegistration();
  if (reg !== undefined) {
    Object.defineProperty(reg, "update", {
      configurable: true,
      value: async () => {
        state.updateCount += 1;
        const nextSw = await bootConnectedServiceWorker({
          origin: BOARD_ORIGIN, caches, windowUrls: [`${BOARD_ORIGIN}/`], fetch: makeShellFetch(),
        });
        await nextSw.dispatch("install");
        await nextSw.dispatch("activate");
        state.upgradedSw = nextSw;
        return reg;
      },
    });
  }
  const board = renderAlertsBoard({
    server: createAlertsFakeServer(),
    device: "iphone_standalone",
    snapshot: boardSnapshot([CLAUDE_AGENT]),
    locationHistory: { location: window.location, history: window.history },
  });
  await waitFor(() => { expect(screen.getAllByTestId(/^project-section-/u)).toHaveLength(1); });

  act(() => { setDocumentVisibility("hidden"); setDocumentVisibility("visible"); });

  await waitFor(() => { expect(state.updateCount).toBe(1); });
  expect(state.upgradedSw?.log).toEqual(["skipWaiting", "claim"]);
  expect(await caches.has(staleBucket), "旧版外壳缓存被清掉").toBe(false);
  board.unmount();
});
