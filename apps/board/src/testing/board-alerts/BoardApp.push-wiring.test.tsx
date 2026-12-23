// @vitest-environment happy-dom
// 推送接进看板以后，整页才看得到的行为（ADR 0016「怎么推」「推送断了要能发现」）。订阅、上报、角标各自的规则由 alerts/ 下的单模块测试管。
// - iPhone 主屏幕独立窗口里还没给过提醒权限时，看板给「开启提醒」按钮；手指点按时 Notification.requestPermission 必须在
//   这一下点按的同步调用栈里发起（不能先 await 网络请求）；不在主屏幕里的 Safari 只给添加到主屏幕的引导；
// - 打开看板核对订阅、收到换钥重订，两件事串行互斥，出错接住；
// - 未处理总数同步到主屏幕角标，页面标题仍归看板的双语标题管；
// - 切后台、切回来立即上报并马上重连，不出黄条红条；切后台那次上报带 keepalive，iOS 冻住网页也发得出去；
// - 收到推送失效时出提示，只有本机失效才给「重新开启提醒」。
// 对外约定（data-testid）：推送失效提示 `push-delivery-alert`；黄条 `offline-notice`、红条 `error-banner`。
import { ReportPresenceInputSchema, SubscribePushInputSchema } from "@orca-board/contract";
import { t } from "@orca-board/i18n";
import { act, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { beforeEach, expect, it, onTestFinished } from "vitest";
import {
  installFakePushEnvironment, lastSubscribeKey, setDocumentVisibility, type DeviceKind, type FakePushEnvironment,
} from "./board-alerts-browser-test-fixture.ts";
import { HAN_RE, findForbiddenWords, stripNames, visibleCopyOf } from "./board-alerts-copy-test-fixture.ts";
import {
  VAPID_KEY_NEW, VAPID_KEY_OLD, agentStatusEvent, boardSnapshot, pushDeliveryAlertEvent,
  vapidKeyBytes, vapidRotatedEvent, type AgentSpec, type ProjectSpec,
} from "./board-alerts-data-test-fixture.ts";
import { renderAlertsBoard, resetBoardBetweenTests, tap } from "./board-alerts-render-test-fixture.tsx";
import { CURRENT_DEVICE_ID, createAlertsFakeServer, type AlertsFakeServer } from "./board-alerts-server-test-fixture.ts";
import { switchBoardLocale } from "../sidebar-tabs/open-board-page-test-fixture.ts";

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

resetBoardBetweenTests();
beforeEach(() => { document.title = ""; });

/** 起看板，等三个项目都出来（没加到主屏幕的 iPhone 停在引导页，不等）。 */
async function openBoard(device: DeviceKind, permission: NotificationPermission, options: {
  readonly locale?: "zh-CN" | "en";
  readonly server?: AlertsFakeServer;
  readonly prepare?: (env: FakePushEnvironment) => void;
} = {}) {
  const env = installFakePushEnvironment({ device, permission });
  const server = options.server ?? createAlertsFakeServer();
  options.prepare?.(env);
  const { feed } = renderAlertsBoard({ server, device, locale: options.locale ?? "zh-CN", snapshot: boardSnapshot(SNAPSHOT_AGENTS) });
  if (device !== "iphone_safari") await expectBoardShown();
  return { env, server, feed };
}

async function expectBoardShown(): Promise<void> {
  await waitFor(() => { expect(screen.getAllByTestId(/^project-section-/u).length).toBe(3); });
}

/** 让已排队的 Promise 回调跑完（不按毫秒等）。 */
async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let round = 0; round < 10; round += 1) await Promise.resolve();
  });
}

/** 事件按顺序处理：等后推的一条状态变化画到界面上，前面那条事件的处理就已经开始了。 */
async function waitForRowStatus(spec: AgentSpec, status: string): Promise<void> {
  await waitFor(() => { expect(screen.getByTestId(`agent-row-${spec.id}`).getAttribute("data-agent-status")).toBe(status); });
}

/** 登记到后台的订阅，按先后。 */
function registeredEndpoints(server: AlertsFakeServer): readonly string[] {
  return server.requestsTo("POST", SUBSCRIBE_PATH).map((r) => SubscribePushInputSchema.parse(r.body).endpoint);
}

function permissionAsks(env: FakePushEnvironment): number {
  return env.log.filter((step) => step === "requestPermission").length;
}

/** 手指点按，并断言 requestPermission 在这一下点按的同步派发里就被调了（React 处理完 click 之后，window 上的监听才跑）。 */
async function tapAsksPermissionSynchronously(env: FakePushEnvironment, button: HTMLElement): Promise<void> {
  const before = permissionAsks(env);
  let askedInsideTap = 0;
  const afterReact = (): void => { askedInsideTap = permissionAsks(env) - before; };
  window.addEventListener("click", afterReact, { once: true });
  await tap(userEvent.setup(), button);
  expect(askedInsideTap, "requestPermission 在点按的同步调用栈里发起，前面没有 await").toBe(1);
}

function zhTitle(waiting: number): string {
  const title = t("zh-CN", "board.page_title");
  return waiting > 0 ? t("zh-CN", "board.page_title_waiting", { count: waiting, title }) : title;
}

it("点按申请权限（iPhone 390×844 主屏幕，手指轻触）：看板给「开启提醒」，轻触时同步申请权限，同意后完成订阅", async () => {
  const { env, server } = await openBoard("iphone_standalone", "default");

  const button = await screen.findByRole("button", { name: "开启提醒" });
  expect(permissionAsks(env), "没点之前不自己弹权限申请").toBe(0);
  expect(findForbiddenWords(visibleCopyOf(button.parentElement ?? button)), "开启提醒一栏不出现禁用词").toEqual([]);

  await tapAsksPermissionSynchronously(env, button);
  await waitFor(() => { expect(registeredEndpoints(server), "同意后把订阅登记到后台").toEqual([env.currentSubscription()?.endpoint]); });
  expect(lastSubscribeKey(env), "用后台公钥订阅").toEqual(vapidKeyBytes(VAPID_KEY_OLD));
  expect(server.requestsTo("POST", SUBSCRIBE_PATH)[0]?.body).toMatchObject({ clientKind: "mobile" });
  await waitFor(() => { expect(screen.queryByRole("button", { name: "开启提醒" }), "开好以后按钮收起").toBeNull(); });
});

it("不在主屏幕的 iPhone Safari：只给「先添加到主屏幕」的引导，不弹权限申请、不订阅", async () => {
  const { env, server } = await openBoard("iphone_safari", "default");

  await waitFor(() => { expect(document.body.textContent).toContain(t("zh-CN", "board.pairing_a2hs_title")); });
  await flushMicrotasks();
  expect(screen.queryByRole("button", { name: "开启提醒" })).toBeNull();
  expect(env.log, "没申请权限，也没碰推送订阅").toEqual([]);
  expect(registeredEndpoints(server)).toEqual([]);
});

it("打开看板就按后台公钥订阅；这一轮还没完时来了换钥，等它完了再退掉旧的、用事件里的新公钥重订（后台接口这时还回旧公钥）", async () => {
  const server = createAlertsFakeServer();
  const firstRound = server.holdNext("POST", SUBSCRIBE_PATH);
  const { env, feed } = await openBoard("iphone_standalone", "granted", { server });

  await waitFor(() => { expect(registeredEndpoints(server), "打开看板就核对并订阅").toHaveLength(1); });
  expect(lastSubscribeKey(env), "按后台当前公钥订阅").toEqual(vapidKeyBytes(VAPID_KEY_OLD));
  expect(permissionAsks(env), "已有权限时打开核对不再弹申请").toBe(0);
  const oldEndpoint = env.currentSubscription()?.endpoint ?? "";
  const stepsWhileHeld = [...env.log];

  feed.push(vapidRotatedEvent(VAPID_KEY_NEW));
  feed.push(agentStatusEvent(TOPIC_PICKER, "error"));
  await waitForRowStatus(TOPIC_PICKER, "error");
  await flushMicrotasks();
  expect(env.log, "上一轮没完时换钥重订不并发开跑").toEqual(stepsWhileHeld);

  firstRound.release();
  await waitFor(() => { expect(registeredEndpoints(server), "新订阅登记到后台").toHaveLength(2); });
  expect(lastSubscribeKey(env), "换钥后用新公钥重订").toEqual(vapidKeyBytes(VAPID_KEY_NEW));
  expect(env.log, "旧公钥的订阅先退掉").toContain(`unsubscribe:${oldEndpoint}`);
  expect(registeredEndpoints(server)).toEqual([oldEndpoint, env.currentSubscription()?.endpoint]);
});

it("打开时订阅失败不弄坏看板，之后收到换钥还能重订成功", async () => {
  const { env, server, feed } = await openBoard("iphone_standalone", "granted", {
    prepare: (fakeEnv) => { fakeEnv.failNextSubscribe(new DOMException("push service unavailable", "AbortError")); },
  });
  await waitFor(() => { expect(env.subscribeOptions, "打开时试过订阅").toHaveLength(1); });
  await flushMicrotasks();
  expect(env.currentSubscription(), "这次没订上").toBeNull();
  await expectBoardShown();

  feed.push(vapidRotatedEvent(VAPID_KEY_NEW));
  await waitFor(() => { expect(registeredEndpoints(server), "失败过一次以后互斥没卡死，换钥照样重订").toEqual([env.currentSubscription()?.endpoint]); });
  expect(lastSubscribeKey(env)).toEqual(vapidKeyBytes(VAPID_KEY_NEW));
});

it("角标跟着未处理总数变，页面标题一直是看板的双语标题", async () => {
  const { env, feed } = await openBoard("iphone_standalone", "granted");
  const expectBadgeAndTitle = async (badge: number, title: string, why: string): Promise<void> => {
    await waitFor(() => { expect(env.badge(), why).toBe(badge); });
    await flushMicrotasks();
    expect(document.title, why).toBe(title);
  };

  await expectBadgeAndTitle(3, zhTitle(1), "等你 1 + 待查看 1 + 出错 1；标题只写等你的个数");
  feed.push(agentStatusEvent(COORDINATOR, "idle"));
  await expectBadgeAndTitle(2, zhTitle(0), "没人等你时标题回到中文原标题，不被改成写死的英文");
  feed.push(agentStatusEvent(COVER_ARTIST, "idle"));
  feed.push(agentStatusEvent(STYLIST, "working"));
  await expectBadgeAndTitle(0, zhTitle(0), "全处理完清掉角标");

  const user = userEvent.setup();
  await switchBoardLocale((el) => tap(user, el));
  await waitFor(() => { expect(document.title, "切到英文后标题走英文词典").toBe(t("en", "board.page_title")); });
  feed.push(agentStatusEvent(API_WORKER, "error"));
  await expectBadgeAndTitle(1, t("en", "board.page_title"), "出错不算进标题里的等你数，标题仍是英文原标题");
});

it("切后台立即报看不见，切回立即报看得见并马上重连，不出黄条红条；页面收起、从往返缓存回来也一样", async () => {
  onTestFinished(() => { setDocumentVisibility("visible", false); });
  const { server, feed } = await openBoard("iphone_standalone", "granted");
  const reports = () => server.requestsTo("POST", "/api/alerts/presence")
    .map((r) => ({ visible: ReportPresenceInputSchema.parse(r.body).visible, keepalive: r.keepalive }));
  const expectReport = async (visible: boolean, sentBefore: number, why: string): Promise<void> => {
    await waitFor(() => {
      expect(reports().slice(sentBefore), why).toContainEqual({ visible, keepalive: !visible });
    }, { timeout: 300 });
  };
  await expectReport(true, 0, "打开看板报看得见，普通请求不带 keepalive");

  let sent = reports().length;
  act(() => { setDocumentVisibility("hidden"); feed.dropNetwork(); });
  await expectReport(false, sent, "切后台立即报看不见，带 keepalive");
  const connectsWhileHidden = feed.connectCount;

  sent = reports().length;
  act(() => { feed.restore(); setDocumentVisibility("visible"); });
  await expectReport(true, sent, "切回来立即报看得见");
  await waitFor(() => { expect(feed.connectCount, "切回来马上重连").toBeGreaterThan(connectsWhileHidden); }, { timeout: 1000 });
  await flushMicrotasks();
  expect(screen.queryByTestId("offline-notice"), "切回来不出黄条").toBeNull();
  expect(screen.queryByTestId("error-banner"), "切回来不出红条").toBeNull();

  sent = reports().length;
  act(() => { window.dispatchEvent(new Event("pagehide")); });
  await expectReport(false, sent, "页面收起报看不见");
  sent = reports().length;
  act(() => { window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })); });
  await expectReport(true, sent, "从往返缓存回来报看得见");
});

it("本机推送失效（iPhone）：出提示和「重新开启提醒」，手指轻触同步申请权限后重订", async () => {
  const { env, server, feed } = await openBoard("iphone_standalone", "granted");
  await waitFor(() => { expect(registeredEndpoints(server)).toHaveLength(1); });

  feed.push(pushDeliveryAlertEvent({ deviceId: CURRENT_DEVICE_ID, deviceName: OWNER_IPHONE, reason: "expired", consecutiveFailures: 0 }));
  const banner = await screen.findByTestId("push-delivery-alert");
  expect(banner.textContent, "提示写明是哪台设备").toContain(OWNER_IPHONE);
  expect(findForbiddenWords(visibleCopyOf(banner)), "失效提示不出现禁用词").toEqual([]);

  await tapAsksPermissionSynchronously(env, within(banner).getByRole("button", { name: "重新开启提醒" }));
  await waitFor(() => { expect(registeredEndpoints(server), "重新开启后再登记一次订阅").toHaveLength(2); });
});

/** 看板收到「客厅 iPad 连续失败 3 次」，返回这条提示。 */
async function showOtherDeviceAlert(device: DeviceKind, locale: "zh-CN" | "en"): Promise<HTMLElement> {
  const { feed } = await openBoard(device, "default", { locale });
  feed.push(pushDeliveryAlertEvent({ deviceId: "dev:0194c0a1b2c30009", deviceName: LIVING_IPAD, reason: "consecutive_failures", consecutiveFailures: 3 }));
  const banner = await screen.findByTestId("push-delivery-alert");
  expect(banner.textContent, "提示写明是哪台设备").toContain(LIVING_IPAD);
  expect(findForbiddenWords(visibleCopyOf(banner)), "失效提示不出现禁用词").toEqual([]);
  return banner;
}

it("别的设备推送失效（电脑，中文）：提示写明设备名和怎么重新开启", async () => {
  expect(visibleCopyOf(await showOtherDeviceAlert("desktop", "zh-CN")), "中文提示里说怎么办").toMatch(/重新开启/u);
});

it("别的设备推送失效（电脑，英文）：提示走英文词典，除设备名外没有中文", async () => {
  const copy = visibleCopyOf(await showOtherDeviceAlert("desktop", "en"));
  expect(HAN_RE.test(stripNames(copy, [LIVING_IPAD])), "英文提示没有写死的中文").toBe(false);
  expect(copy, "英文提示说的是 alert").toMatch(/alert/iu);
});

it("别的设备推送失效（没开提醒的 iPhone）：提示照出，但不给「重新开启提醒」，免得以为点了能修好那台", async () => {
  const banner = await showOtherDeviceAlert("iphone_standalone", "zh-CN");
  expect(screen.getByRole("region", { name: t("zh-CN", "board.page_alert_region_aria") }).contains(banner), "提示在页面内提醒区里").toBe(true);
  expect(within(banner).queryByRole("button", { name: "重新开启提醒" })).toBeNull();
});
