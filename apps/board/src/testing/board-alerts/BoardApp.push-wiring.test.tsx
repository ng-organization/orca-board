// @vitest-environment happy-dom
// #1084 验收标准 3：把 #1052 的推送底层接进看板（ADR 0016「怎么推」「推送断了要能发现」，#1052 审查转交 #85 的 5 条要点）。
// - iPhone 主屏幕独立窗口里还没给过提醒权限时，看板给「开启提醒」按钮；手指点按时 Notification.requestPermission 必须在
//   这一下点按的同步调用栈里发起（不能先 await 网络请求），同意后完成订阅（alerts.subscribePush）；不在主屏幕里的 Safari 只给添加到主屏幕的引导；
// - 每次打开看板核对订阅，收到 SSE vapid_rotated 换钥重订；两件事串行互斥，出错接住，不产生未处理的拒绝；
// - 未处理总数（等你 + 待查看 + 出错）变化时同步 navigator.setAppBadge / clearAppBadge，页面标题仍归 BoardApp 的双语标题管；
// - 切后台立即报 visible:false，切回来立即报 visible:true、马上重连，不同时出黄条红条（iphone-pitfalls 坑 #6）；pagehide / pageshow 同理；
// - 收到 SSE push_delivery_alert（订阅失效或连续失败）时出提示，iPhone 上给「重新开启提醒」，点按同样同步申请权限再重订；
// - SW 收到坏载荷时的兜底提醒走 @orca-board/i18n 双语词典。
// 对外约定（data-testid）：推送失效提示 `push-delivery-alert`；黄条 `offline-notice`、红条 `error-banner` 沿用现有名字。
import { SubscribePushInputSchema } from "@orca-board/contract";
import { enMessages, enShellRecovery, t, zhCnMessages, zhCnShellRecovery } from "@orca-board/i18n";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServiceWorkerPushHandlers, type AlertDisplayOptions } from "../../alerts/service-worker-push.ts";
import {
  installFakePushEnvironment, lastKeyPassedToSubscribe, type DeviceKind, type FakePushEnvironment,
} from "./board-alerts-browser-test-fixture.ts";
import { HAN_RE, forbiddenWordFinder, stripNames, visibleCopyOf } from "./board-alerts-copy-test-fixture.ts";
import {
  VAPID_KEY_NEW, VAPID_KEY_OLD, agentStatusEvent, boardSnapshot, pushDeliveryAlertEvent, resetEventSeq,
  vapidKeyBytes, vapidRotatedEvent, type AgentSpec, type ProjectSpec,
} from "./board-alerts-data-test-fixture.ts";
import { renderAlertsBoard, setViewport, tap } from "./board-alerts-render-test-fixture.tsx";
import { CURRENT_DEVICE_ID, createAlertsFakeServer, type AlertsFakeServer } from "./board-alerts-server-test-fixture.ts";

const FACTORY: ProjectSpec = { id: "local:m1:aaaaaaaaaaaaaaaa", name: "社交内容工厂" };
const REBUILD: ProjectSpec = { id: "local:m1:bbbbbbbbbbbbbbbb", name: "看板重构" };
const FAMILY: ProjectSpec = { id: "local:m1:cccccccccccccccc", name: "家庭任务平台" };
const COORDINATOR: AgentSpec = { id: "m1:t1", name: "总控助手", project: FACTORY, status: "waiting" };
const TOPIC_PICKER: AgentSpec = { id: "m1:t2", name: "选题整理工人", project: FACTORY, status: "working" };
const COVER_ARTIST: AgentSpec = { id: "m1:t3", name: "封面出图工人", project: FACTORY, status: "new_reply" };
const STYLIST: AgentSpec = { id: "m1:t5", name: "样式工人", project: REBUILD, status: "error" };
const API_WORKER: AgentSpec = { id: "m1:t6", name: "接口工人", project: REBUILD, status: "idle" };
const SCHEDULER: AgentSpec = { id: "m1:t8", name: "日程同步工人", project: FAMILY, status: "idle" };
const SNAPSHOT_AGENTS = [COORDINATOR, TOPIC_PICKER, COVER_ARTIST, STYLIST, API_WORKER, SCHEDULER];
const OWNER_IPHONE = "交办人的 iPhone";
const LIVING_IPAD = "客厅 iPad";
const SUBSCRIBE_PATH = "/api/alerts/push/subscribe";
const findForbidden = forbiddenWordFinder([["前", "台"], ["有新", "回复"], ["在干", "活"], ["空", "着"], ["不报", "状态"]].map((parts) => parts.join("")));

let pushEnv: FakePushEnvironment | null = null;

function install(device: DeviceKind, permission: NotificationPermission): FakePushEnvironment {
  pushEnv = installFakePushEnvironment({ device, permission });
  return pushEnv;
}

function renderBoard(server: AlertsFakeServer, device: DeviceKind, locale: "zh-CN" | "en" = "zh-CN") {
  return renderAlertsBoard({ server, device, locale, snapshot: boardSnapshot(SNAPSHOT_AGENTS) });
}

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  Object.defineProperty(document, "hidden", { configurable: true, value: state === "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
}

function resetDocumentVisibility(): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
}

/** 让已排队的 Promise 回调跑完（不按毫秒等）。 */
async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let round = 0; round < 10; round += 1) await Promise.resolve();
  });
}

async function waitForBoard(): Promise<void> {
  await waitFor(() => { expect(screen.getAllByTestId(/^project-section-/u).length).toBe(3); });
}

/** 事件按顺序处理：等后推的一条状态变化画到界面上，前面那条事件的处理就已经开始了。 */
async function waitForRowStatus(spec: AgentSpec, status: string): Promise<void> {
  await waitFor(() => { expect(screen.getByTestId(`agent-row-${spec.id}`).getAttribute("data-agent-status")).toBe(status); });
}

function subscribeBodies(server: AlertsFakeServer): readonly unknown[] {
  return server.requestsTo("POST", SUBSCRIBE_PATH).map((r) => r.body);
}

function presenceReports(server: AlertsFakeServer): readonly { readonly order: number; readonly visible: unknown }[] {
  return server.requestsTo("POST", "/api/alerts/presence").map((r) => {
    const visible: unknown = typeof r.body === "object" && r.body !== null ? Reflect.get(r.body, "visible") : undefined;
    return { order: r.order, visible };
  });
}

/** 手指点按，并记下 requestPermission 是不是在这一下点按的同步派发里就被调了（React 处理完 click 之后，window 上的监听才跑）。 */
async function tapAndCheckSyncPermission(env: FakePushEnvironment, button: HTMLElement): Promise<boolean> {
  const before = env.requestPermission.mock.calls.length;
  let calledInsideTap = false;
  const afterReact = (): void => { calledInsideTap = env.requestPermission.mock.calls.length > before; };
  window.addEventListener("click", afterReact);
  try {
    await tap(userEvent.setup(), button);
  } finally {
    window.removeEventListener("click", afterReact);
  }
  return calledInsideTap;
}

function zhTitle(waiting: number): string {
  const title = t("zh-CN", "board.page_title");
  return waiting > 0 ? t("zh-CN", "board.page_title_waiting", { count: waiting, title }) : title;
}

beforeEach(() => {
  resetEventSeq();
  document.title = "";
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

afterEach(() => {
  cleanup();
  pushEnv?.restore();
  pushEnv = null;
  resetDocumentVisibility();
  setViewport(1024, 768);
});

it("标准 3 点按申请权限（iPhone 390×844 主屏幕，手指 tap）：看板给「开启提醒」，tap 时同步调 requestPermission，同意后完成订阅", async () => {
  const env = install("iphone_standalone", "default");
  const server = createAlertsFakeServer();
  renderBoard(server, "iphone_standalone");
  await waitForBoard();

  const button = await screen.findByRole("button", { name: "开启提醒" });
  expect(env.requestPermission, "没点之前不自己弹权限申请").not.toHaveBeenCalled();
  expect(findForbidden(visibleCopyOf(button.parentElement ?? button)), "开启提醒一栏不出现禁用词").toEqual([]);

  expect(await tapAndCheckSyncPermission(env, button), "requestPermission 在点按的同步调用栈里发起，前面没有 await").toBe(true);
  await waitFor(() => { expect(subscribeBodies(server).length, "同意后发 alerts.subscribePush").toBe(1); });
  expect(server.requestsTo("GET", "/api/alerts/push/config").length, "订阅前取后台公钥").toBeGreaterThan(0);
  expect(lastKeyPassedToSubscribe(env), "用后台公钥订阅").toEqual(vapidKeyBytes(VAPID_KEY_OLD));
  const body = SubscribePushInputSchema.parse(subscribeBodies(server)[0]);
  expect({ endpoint: body.endpoint, clientKind: body.clientKind }).toEqual({ endpoint: env.currentSubscription()?.endpoint, clientKind: "mobile" });
  await waitFor(() => { expect(screen.queryByRole("button", { name: "开启提醒" }), "开好以后按钮收起").toBeNull(); });
});

it("标准 3 不在主屏幕的 iPhone Safari：只给「先添加到主屏幕」的引导，不弹权限申请、不订阅", async () => {
  const env = install("iphone_safari", "default");
  const server = createAlertsFakeServer();
  renderBoard(server, "iphone_safari");

  await waitFor(() => { expect(document.body.textContent).toContain(t("zh-CN", "board.pairing_a2hs_title")); });
  await flushMicrotasks();
  expect(screen.queryByRole("button", { name: "开启提醒" })).toBeNull();
  expect(env.requestPermission).not.toHaveBeenCalled();
  expect(env.subscribe).not.toHaveBeenCalled();
  expect(subscribeBodies(server)).toEqual([]);
});

it("标准 3 每次打开核对 + 换钥重订（串行互斥）：打开即按后台公钥订阅；第一次还没完时来了 vapid_rotated，等它完了再用新公钥重订", async () => {
  const env = install("iphone_standalone", "granted");
  const server = createAlertsFakeServer();
  const firstPost = server.holdNext("POST", SUBSCRIBE_PATH);
  const { feed } = renderBoard(server, "iphone_standalone");
  await waitForBoard();

  await waitFor(() => { expect(subscribeBodies(server).length, "打开看板就核对并订阅").toBe(1); });
  expect(lastKeyPassedToSubscribe(env), "按后台当前公钥订阅").toEqual(vapidKeyBytes(VAPID_KEY_OLD));
  expect(env.requestPermission, "已有权限时打开核对不再弹申请").not.toHaveBeenCalled();
  const getSubscriptionCallsWhileHeld = env.getSubscription.mock.calls.length;

  server.setVapidKey(VAPID_KEY_NEW);
  feed.push(vapidRotatedEvent(VAPID_KEY_NEW));
  feed.push(agentStatusEvent(TOPIC_PICKER, "error"));
  await waitForRowStatus(TOPIC_PICKER, "error");
  await flushMicrotasks();
  expect(env.getSubscription.mock.calls.length, "上一轮没完时换钥重订不并发开跑").toBe(getSubscriptionCallsWhileHeld);
  expect(env.subscribe.mock.calls.length, "上一轮没完时不并发订阅").toBe(1);

  firstPost.release();
  await waitFor(() => { expect(lastKeyPassedToSubscribe(env), "换钥后用新公钥重订").toEqual(vapidKeyBytes(VAPID_KEY_NEW)); });
  await waitFor(() => {
    expect(SubscribePushInputSchema.parse(subscribeBodies(server).at(-1)).endpoint, "新订阅报给后台").toBe(env.currentSubscription()?.endpoint);
  });
  expect(env.log, "旧公钥的订阅先退掉").toContain("pushManager.unsubscribe");
});

it("标准 3 核对出错接住：打开时订阅失败不弄坏看板、不留未处理的拒绝，之后收到 vapid_rotated 还能重订成功", async () => {
  const env = install("iphone_standalone", "granted");
  env.subscribe.mockRejectedValueOnce(new DOMException("push service unavailable", "AbortError"));
  const server = createAlertsFakeServer();
  const { feed } = renderBoard(server, "iphone_standalone");
  await waitForBoard();
  await waitFor(() => { expect(env.subscribe, "打开时试过订阅").toHaveBeenCalledTimes(1); });
  await flushMicrotasks();
  expect(screen.getAllByTestId(/^project-section-/u).length, "看板照常显示").toBe(3);

  server.setVapidKey(VAPID_KEY_NEW);
  feed.push(vapidRotatedEvent(VAPID_KEY_NEW));
  await waitFor(() => { expect(subscribeBodies(server).length, "失败过一次以后互斥没卡死，换钥照样重订").toBeGreaterThan(0); });
  expect(lastKeyPassedToSubscribe(env)).toEqual(vapidKeyBytes(VAPID_KEY_NEW));
});

it("标准 3 角标与标题：未处理总数变化时同步 setAppBadge / clearAppBadge，页面标题一直是 BoardApp 的双语标题", async () => {
  const env = install("iphone_standalone", "granted");
  const { feed } = renderBoard(createAlertsFakeServer(), "iphone_standalone");
  await waitForBoard();

  await waitFor(() => { expect(env.setAppBadge, "等你 1 + 待查看 1 + 出错 1 = 3").toHaveBeenLastCalledWith(3); });
  await flushMicrotasks();
  expect(document.title, "角标同步后标题仍是「(等你数) orca-board 看板」").toBe(zhTitle(1));

  feed.push(agentStatusEvent(COORDINATOR, "idle"));
  await waitFor(() => { expect(env.setAppBadge).toHaveBeenLastCalledWith(2); });
  await flushMicrotasks();
  expect(document.title, "没人等你时标题回到中文原标题，不被改成写死的英文").toBe(zhTitle(0));

  feed.push(agentStatusEvent(COVER_ARTIST, "idle"));
  feed.push(agentStatusEvent(STYLIST, "working"));
  await waitFor(() => { expect(env.clearAppBadge, "全处理完清掉角标").toHaveBeenCalled(); });
  await flushMicrotasks();
  expect(document.title).toBe(zhTitle(0));

  await userEvent.setup().click(screen.getByTestId("locale-toggle"));
  await waitFor(() => { expect(document.title, "切到英文后标题走英文词典").toBe(t("en", "board.page_title")); });
  feed.push(agentStatusEvent(API_WORKER, "error"));
  await waitFor(() => { expect(env.setAppBadge).toHaveBeenLastCalledWith(1); });
  await flushMicrotasks();
  expect(document.title, "出错不算进标题里的等你数，标题仍是英文原标题").toBe(t("en", "board.page_title"));
});

it("标准 3 活跃上报与切后台恢复（iPhone 坑 #6）：隐藏立即报 visible:false，切回立即报 visible:true 并马上重连，不出黄条红条；pagehide / pageshow 同理", async () => {
  install("iphone_standalone", "granted");
  const server = createAlertsFakeServer();
  const { feed } = renderBoard(server, "iphone_standalone");
  await waitForBoard();
  await waitFor(() => { expect(presenceReports(server).at(-1)?.visible, "打开看板报页面可见").toBe(true); });

  act(() => {
    setDocumentVisibility("hidden");
    feed.dropNetwork();
  });
  await waitFor(() => { expect(presenceReports(server).at(-1)?.visible, "切后台立即报 visible:false").toBe(false); }, { timeout: 300 });
  const hiddenOrder = presenceReports(server).at(-1)?.order ?? 0;
  const connectsWhileHidden = feed.connectCount;

  act(() => {
    feed.restore();
    setDocumentVisibility("visible");
  });
  await waitFor(() => {
    expect(presenceReports(server).some((r) => r.order > hiddenOrder && r.visible === true), "切回来立即报 visible:true").toBe(true);
  }, { timeout: 300 });
  await waitFor(() => { expect(feed.connectCount, "切回来马上重连").toBeGreaterThan(connectsWhileHidden); }, { timeout: 1000 });
  await flushMicrotasks();
  expect(screen.queryByTestId("offline-notice"), "切回来不出黄条").toBeNull();
  expect(screen.queryByTestId("error-banner"), "切回来不出红条").toBeNull();

  act(() => { window.dispatchEvent(new Event("pagehide")); });
  await waitFor(() => { expect(presenceReports(server).at(-1)?.visible, "pagehide 报 visible:false").toBe(false); }, { timeout: 300 });
  const pagehideOrder = presenceReports(server).at(-1)?.order ?? 0;
  act(() => { window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })); });
  await waitFor(() => {
    expect(presenceReports(server).some((r) => r.order > pagehideOrder && r.visible === true), "从 bfcache 回来（pageshow persisted）报 visible:true").toBe(true);
  }, { timeout: 300 });
});

it("标准 3 / 4 推送失效（iPhone）：收到 push_delivery_alert 后出提示和「重新开启提醒」，手指 tap 同步申请权限后重订", async () => {
  const env = install("iphone_standalone", "granted");
  const server = createAlertsFakeServer();
  const { feed } = renderBoard(server, "iphone_standalone");
  await waitForBoard();
  await waitFor(() => { expect(subscribeBodies(server).length).toBe(1); });

  feed.push(pushDeliveryAlertEvent({ deviceId: CURRENT_DEVICE_ID, deviceName: OWNER_IPHONE, reason: "expired", consecutiveFailures: 0 }));
  const banner = await screen.findByTestId("push-delivery-alert");
  expect(banner.textContent, "提示写明是哪台设备").toContain(OWNER_IPHONE);
  expect(findForbidden(visibleCopyOf(banner)), "失效提示不出现禁用词").toEqual([]);
  const reenable = within(banner).getByRole("button", { name: "重新开启提醒" });
  const subscribedBeforeTap = subscribeBodies(server).length;

  expect(await tapAndCheckSyncPermission(env, reenable), "重新开启也在点按的同步调用栈里申请权限").toBe(true);
  await waitFor(() => { expect(subscribeBodies(server).length, "重新开启后再报一次订阅").toBeGreaterThan(subscribedBeforeTap); });
});

async function showDesktopDeliveryAlert(locale: "zh-CN" | "en"): Promise<string> {
  install("desktop", "default");
  const { feed } = renderBoard(createAlertsFakeServer(), "desktop", locale);
  await waitForBoard();
  feed.push(pushDeliveryAlertEvent({ deviceId: "dev:0194c0a1b2c30009", deviceName: LIVING_IPAD, reason: "consecutive_failures", consecutiveFailures: 3 }));
  const banner = await screen.findByTestId("push-delivery-alert");
  expect(banner.textContent, "提示写明是哪台设备").toContain(LIVING_IPAD);
  const copy = visibleCopyOf(banner);
  expect(findForbidden(copy), "失效提示不出现禁用词").toEqual([]);
  return copy;
}

it("标准 3 / 4 推送失效（电脑，中文）：别的设备连续失败 3 次时，电脑看板出提示写明设备名和怎么重新开启", async () => {
  expect(await showDesktopDeliveryAlert("zh-CN"), "中文提示里说怎么办").toMatch(/重新开启/u);
});

it("标准 3 / 4 推送失效（电脑，英文）：提示走英文词典，除设备名外没有中文", async () => {
  const copy = await showDesktopDeliveryAlert("en");
  expect(HAN_RE.test(stripNames(copy, [LIVING_IPAD])), "英文提示没有写死的中文").toBe(false);
  expect(copy, "英文提示说的是 alert").toMatch(/alert/iu);
});

function bilingualKeyIn(text: string): string | null {
  const zh: Readonly<Record<string, unknown>> = { ...zhCnMessages, ...zhCnShellRecovery };
  const en: Readonly<Record<string, unknown>> = { ...enMessages, ...enShellRecovery };
  for (const [key, zhValue] of Object.entries(zh)) {
    const enValue = en[key];
    if (typeof zhValue !== "string" || typeof enValue !== "string") continue;
    if (!HAN_RE.test(zhValue) || HAN_RE.test(enValue) || enValue.trim().length < 4) continue;
    if (text.includes(zhValue) && text.includes(enValue)) return key;
  }
  return null;
}

it("标准 3 SW 坏载荷兜底（#1052 审查第 2 条）：收到解不开的推送时，兜底提醒的文字中英两份都取自 @orca-board/i18n 词典", async () => {
  const showNotification = vi.fn<(title: string, options: AlertDisplayOptions) => Promise<void>>(() => Promise.resolve());
  const handlers = createServiceWorkerPushHandlers({
    origin: "https://board.example", showNotification,
    matchWindowClients: () => Promise.resolve([]), openWindow: () => Promise.resolve(null),
  });

  await handlers.handlePush("{not json");
  expect(showNotification).toHaveBeenCalledTimes(1);
  const [title, options] = showNotification.mock.calls[0] ?? ["", {}];
  const shown = `${title}\n${options.body ?? ""}`;
  expect(bilingualKeyIn(shown), `兜底提醒「${shown}」里同一条词条的中文和英文都在`).not.toBeNull();
  expect(findForbidden(shown), "兜底提醒不出现禁用词").toEqual([]);
});
