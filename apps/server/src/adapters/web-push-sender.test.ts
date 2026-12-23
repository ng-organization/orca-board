import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  PUSH_DEVICE,
  PUSH_ENDPOINTS,
  createBrowserKeys,
  createFakePushService,
  createSubscribedPushStore,
  createVapidKeys,
  subscribePush,
  type FakePushService,
} from "../testing/web-push-test-fixture.ts";
import type { StoragePort } from "./sqlite-store.ts";
import {
  DEFAULT_CONSECUTIVE_FAILURE_ALERT_THRESHOLD,
  DEFAULT_INITIAL_BACKOFF_MS,
  DEFAULT_MAX_BACKOFF_MS,
  DEFAULT_PUSH_EXPIRATION_MS,
  DEFAULT_PUSH_REQUEST_TIMEOUT_MS,
  createPushDeliveryCoordinator,
  createWebPushSender,
  type PushDeliveryAlert,
  type PushDeliveryCoordinator,
  type PushDeliveryCoordinatorOptions,
  type PushReceiptStore,
  type PushUrgency,
  type WebPushJob,
  type WebPushSendResult,
  type WebPushSender,
  type WebPushSenderOptions,
} from "./web-push-sender.ts";

const T0 = Date.parse("2026-12-20T10:00:00.000Z");
const FIVE_MINUTES = 5 * 60_000;
// 传进来的时钟，故意跟系统时间（假时钟的 T0）差一小时。
const INJECTED_NOW = T0 + 60 * 60_000;
const VAPID = createVapidKeys();
const KEYS = createBrowserKeys();
const { apple: APPLE, appleRenewed: APPLE_RENEWED, fcm: FCM } = PUSH_ENDPOINTS;

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});

afterEach(() => {
  vi.useRealTimers();
});

/** 退避等待不真等：把假时钟往前拨，立刻返回。 */
function skipAhead(ms: number): Promise<void> {
  vi.setSystemTime(Date.now() + ms);
  return Promise.resolve();
}

function openSender(push: FakePushService, options: Partial<WebPushSenderOptions> = {}): { readonly sender: WebPushSender; readonly alerts: PushDeliveryAlert[] } {
  const alerts: PushDeliveryAlert[] = [];
  const sender = createWebPushSender({
    fetch: push.fetch, vapid: VAPID, sleep: skipAhead, onDeliveryAlert: (alert) => { alerts.push(alert); }, ...options,
  });
  return { sender, alerts };
}

function jobFor(endpoint: string, extra: Partial<WebPushJob> = {}): WebPushJob {
  return { deviceId: PUSH_DEVICE, endpoint, keys: KEYS, payload: '{"title":"Claude · orca-board · 等你批准"}', ...extra };
}

function subscribedStore(): StoragePort {
  return createSubscribedPushStore({ endpoint: APPLE, keys: KEYS, vapidPublicKey: VAPID.publicKey });
}

const gaps = (push: FakePushService): number[] => push.requests.slice(1).map((request, i) => request.atMs - (push.requests[i]?.atMs ?? Number.NaN));
const targets = (push: FakePushService): unknown[] => push.requests.map(({ url, init }) => [url, init.redirect]);

it("默认值：5 分钟过期、单次 15 秒超时、退避 1 秒起 60 秒封顶、连续失败 3 次告警", () => {
  expect({
    expiration: DEFAULT_PUSH_EXPIRATION_MS,
    timeout: DEFAULT_PUSH_REQUEST_TIMEOUT_MS,
    initialBackoff: DEFAULT_INITIAL_BACKOFF_MS,
    maxBackoff: DEFAULT_MAX_BACKOFF_MS,
    alertThreshold: DEFAULT_CONSECUTIVE_FAILURE_ALERT_THRESHOLD,
  }).toEqual({ expiration: 300_000, timeout: 15_000, initialBackoff: 1_000, maxBackoff: 60_000, alertThreshold: 3 });
});

it("请求带剩余秒数的 TTL、Urgency、Topic、aes128gcm 和 AbortSignal，不跟随跳转；201 判 ok", async () => {
  const push = createFakePushService(201);
  const urgency: PushUrgency = "high";
  const result = await openSender(push).sender.send(jobFor(APPLE, { expiresAtMs: T0 + 45_000, urgency, topic: "agent-1" }));
  expect(result).toEqual({ status: "ok", httpStatus: 201, errorCode: null, attempts: 1 });
  expect(targets(push)).toEqual([[APPLE, "manual"]]);
  expect(push.requests[0]?.init.signal).toBeInstanceOf(AbortSignal);
  expect(push.requests[0]?.init.headers).toMatchObject({
    "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "45", Urgency: "high", Topic: "agent-1",
  });
});

it.each([
  "https://attacker.example.net/wpush/1",
  "http://fcm.googleapis.com/fcm/send/abc",
  "https://127.0.0.1:8443/push",
  "https://web.push.apple.com.attacker.net/x",
])("白名单外的地址 %s 在发送前拦下，一次都不发", async (endpoint) => {
  const push = createFakePushService(201);
  expect(await openSender(push).sender.send(jobFor(endpoint))).toEqual({ status: "failed", httpStatus: null, errorCode: "disallowed_endpoint", attempts: 0 });
  expect(push.requests).toHaveLength(0);
});

it.each([301, 302, 307, 308])("收到 %i 跳转直接判 failed，只发一次、不跟随", async (status) => {
  const push = createFakePushService({ status, headers: { location: "https://attacker.example.net/steal" } });
  expect(await openSender(push).sender.send(jobFor(APPLE))).toEqual({ status: "failed", httpStatus: status, errorCode: "redirect_blocked", attempts: 1 });
  expect(targets(push)).toEqual([[APPLE, "manual"]]);
});

it.each([
  { label: "秒数", retryAfter: "7", waitMs: 7_000 },
  { label: "HTTP 日期", retryAfter: new Date(T0 + 12_000).toUTCString(), waitMs: 12_000 },
])("429 带 Retry-After（$label）时等够再重试", async ({ retryAfter, waitMs }) => {
  const push = createFakePushService({ status: 429, headers: { "retry-after": retryAfter } }, 201);
  expect(await openSender(push).sender.send(jobFor(APPLE))).toMatchObject({ status: "ok", attempts: 2 });
  expect(gaps(push)).toEqual([waitMs]);
});

it("503、网络错误、TimeoutError 都按翻倍的间隔重试到成功，地址不变、每次都不跟随跳转", async () => {
  const push = createFakePushService(503, "network-error", "timeout-error", 201);
  expect(await openSender(push).sender.send(jobFor(FCM))).toMatchObject({ status: "ok", attempts: 4 });
  expect(targets(push)).toEqual(Array.from({ length: 4 }, () => [FCM, "manual"]));
  expect(gaps(push)).toEqual([1_000, 2_000, 4_000]);
});

it("一直 503 时在默认 5 分钟内停止重试并判 failed，之后不再发", async () => {
  const push = createFakePushService(503);
  expect(await openSender(push).sender.send(jobFor(APPLE))).toMatchObject({ status: "failed", httpStatus: 503, errorCode: "http_503" });
  const attempts = push.requests.length;
  expect(attempts).toBeGreaterThan(1);
  expect((push.requests.at(-1)?.atMs ?? Number.NaN) - T0).toBeLessThanOrEqual(FIVE_MINUTES);
  expect(Date.now() - T0).toBeLessThanOrEqual(FIVE_MINUTES);

  await vi.advanceTimersByTimeAsync(6 * FIVE_MINUTES);
  expect(push.requests).toHaveLength(attempts);
});

it("挂住的请求到单次超时就掐断，重试的那次最晚在过期时间掐断", async () => {
  const push = createFakePushService("hang");
  // 不注入 sleep：退避走默认的定时器，由假时钟推着走。
  const sender = createWebPushSender({ fetch: push.fetch, vapid: VAPID, expirationMs: 2_500, requestTimeoutMs: 1_500, initialBackoffMs: 100 });
  const pending = sender.send(jobFor(APPLE));
  await vi.runAllTimersAsync();
  expect(await pending).toEqual({ status: "failed", httpStatus: null, errorCode: "timeout", attempts: 2 });
  expect(push.requests.map(({ url, abortedAtMs }) => [url, (abortedAtMs ?? Number.NaN) - T0])).toEqual([[APPLE, 1_500], [APPLE, 2_500]]);
});

it("发之前就已过期的不发", async () => {
  const push = createFakePushService(201);
  expect(await openSender(push).sender.send(jobFor(APPLE, { expiresAtMs: T0 }))).toEqual({ status: "failed", httpStatus: null, errorCode: "expired_before_send", attempts: 0 });
  expect(push.requests).toHaveLength(0);
});

it.each([200, 201])("deliver 收到 %i 判 ok、只发一次，并把连续失败清零", async (status) => {
  const store = subscribedStore();
  const push = createFakePushService(400);
  const { sender } = openSender(push, { store });
  await sender.deliver(jobFor(APPLE));
  await sender.deliver(jobFor(APPLE));
  expect(store.getPushSubscription(PUSH_DEVICE)?.consecutiveFailures).toBe(2);

  push.script(status);
  expect(await sender.deliver(jobFor(APPLE))).toEqual({ status: "ok", httpStatus: status, errorCode: null, attempts: 1 });
  expect(push.requests).toHaveLength(3);
  expect(store.getPushSubscription(PUSH_DEVICE)).toMatchObject({ lastPushStatus: "ok", consecutiveFailures: 0 });
});

it.each([404, 410])("deliver 收到 %i 判 expired：不重试，记进库，立刻发一条 expired 告警", async (status) => {
  const store = subscribedStore();
  const push = createFakePushService(status);
  const { sender, alerts } = openSender(push, { store });
  expect((await sender.deliver(jobFor(APPLE))).status).toBe("expired");
  expect(push.requests).toHaveLength(1);
  expect(alerts).toEqual([{ deviceId: PUSH_DEVICE, reason: "expired", consecutiveFailures: 1 }]);
  expect(store.getPushSubscription(PUSH_DEVICE)?.lastPushStatus).toBe("expired");
});

it("没接存储时，410 照样发一条 expired 告警", async () => {
  const { sender, alerts } = openSender(createFakePushService(410));
  expect((await sender.deliver(jobFor(APPLE))).status).toBe("expired");
  expect(alerts).toEqual([{ deviceId: PUSH_DEVICE, reason: "expired", consecutiveFailures: 1 }]);
});

it("连续失败到第 3 次才发 consecutive_failures 告警", async () => {
  const { sender, alerts } = openSender(createFakePushService(400), { store: subscribedStore() });
  await sender.deliver(jobFor(APPLE));
  await sender.deliver(jobFor(APPLE));
  expect(alerts).toEqual([]);
  expect((await sender.deliver(jobFor(APPLE))).status).toBe("failed");
  expect(alerts).toEqual([{ deviceId: PUSH_DEVICE, reason: "consecutive_failures", consecutiveFailures: 3 }]);
});

it("传了 now 就只认它，不看系统时间：TTL 和回执时间都按它算", async () => {
  const store = subscribedStore();
  const push = createFakePushService(201);
  const { sender } = openSender(push, { store, now: () => INJECTED_NOW });
  expect((await sender.deliver(jobFor(APPLE, { expiresAtMs: INJECTED_NOW + 45_000 }))).status).toBe("ok");
  expect(push.requests[0]?.init.headers).toMatchObject({ TTL: "45" });
  expect(store.getPushSubscription(PUSH_DEVICE)?.lastPushAt).toBe(new Date(INJECTED_NOW).toISOString());
});

it("单独用投递协调器也能发、记回执，告警次数可配；403 不再重试", async () => {
  const store = subscribedStore();
  const alerts: PushDeliveryAlert[] = [];
  const options: PushDeliveryCoordinatorOptions = {
    sender: openSender(createFakePushService(503, "timeout-error", 403)).sender,
    store,
    now: () => INJECTED_NOW,
    consecutiveFailureAlertThreshold: 1,
    onDeliveryAlert: (alert) => { alerts.push(alert); },
  };
  const coordinator: PushDeliveryCoordinator = createPushDeliveryCoordinator(options);
  const result: WebPushSendResult = await coordinator.deliver(jobFor(APPLE));
  expect(result).toEqual({ status: "failed", httpStatus: 403, errorCode: "http_403", attempts: 3 });
  expect(store.getPushSubscription(PUSH_DEVICE)).toMatchObject({
    lastPushStatus: "failed", lastHttpStatus: 403, lastPushAt: new Date(INJECTED_NOW).toISOString(),
  });
  expect(alerts).toEqual([{ deviceId: PUSH_DEVICE, reason: "consecutive_failures", consecutiveFailures: 1 }]);
});

it("每次写回执都带地址：旧地址迟到的 410 不动已换上的新订阅，也不告警", async () => {
  const store = subscribedStore();
  const receipts: unknown[] = [];
  const recordingStore: PushReceiptStore = {
    recordPushDeliveryReceipt: (receipt) => {
      receipts.push([receipt.endpoint, receipt.status]);
      return store.recordPushDeliveryReceipt(receipt);
    },
  };
  const goneAfterRenewal = (): number => {
    subscribePush(store, { endpoint: APPLE_RENEWED, keys: KEYS });
    return 410;
  };
  const { sender, alerts } = openSender(createFakePushService(goneAfterRenewal, 201), { store: recordingStore });

  await sender.deliver(jobFor(APPLE));
  expect(store.getPushSubscription(PUSH_DEVICE)).toMatchObject({ endpoint: APPLE_RENEWED, subscribed: true, keys: KEYS, lastPushStatus: null });
  expect(alerts).toEqual([]);

  expect((await sender.deliver(jobFor(APPLE_RENEWED))).status).toBe("ok");
  expect(receipts).toEqual([[APPLE, "expired"], [APPLE_RENEWED, "ok"]]);
  expect(store.getPushSubscription(PUSH_DEVICE)).toMatchObject({ endpoint: APPLE_RENEWED, subscribed: true, lastPushStatus: "ok" });
});
