// 推送回执怎么改订阅的状态；建表、读写和撤设备在 sqlite-push-subscriptions.test.ts。
import { expect, it } from "vitest";
import { PUSH_DEVICE, PUSH_ENDPOINTS, createPushDatabase, createSubscribedPushStore, pairPushDevice, subscribePush } from "../testing/web-push-test-fixture.ts";
import type { RecordPushDeliveryReceiptInput } from "./sqlite-push-subscriptions.ts";

const { apple: APPLE, appleRenewed: APPLE_RENEWED } = PUSH_ENDPOINTS;
const HTTP_STATUS = { ok: 201, failed: 503, expired: 410 } as const;

/** 一条回执；不给 endpoint 就是按设备更新的旧式回执。 */
function receipt(status: keyof typeof HTTP_STATUS, attemptedAt: string, endpoint?: string): RecordPushDeliveryReceiptInput {
  const httpStatus = HTTP_STATUS[status];
  return {
    deviceId: PUSH_DEVICE, status, attemptedAt, httpStatus,
    ...(status === "ok" ? {} : { errorCode: `http_${String(httpStatus)}` }),
    ...(endpoint === undefined ? {} : { endpoint }),
  };
}

it("不带地址的回执按设备更新：failed 递增连续失败，ok 清零并记下成功时间，跨重开保持", () => {
  const db = createPushDatabase();
  const first = db.open();
  pairPushDevice(first);
  subscribePush(first, { endpoint: APPLE });
  expect(first.recordPushDeliveryReceipt(receipt("failed", "2026-12-20T10:00:00.000Z"))).toMatchObject({
    endpoint: APPLE, lastPushStatus: "failed", lastPushAt: "2026-12-20T10:00:00.000Z", lastSuccessAt: null, consecutiveFailures: 1,
  });
  first.recordPushDeliveryReceipt(receipt("failed", "2026-12-20T10:05:00.000Z"));

  const second = db.open();
  expect(second.getPushSubscription(PUSH_DEVICE)).toMatchObject({
    lastPushStatus: "failed", lastPushAt: "2026-12-20T10:05:00.000Z", consecutiveFailures: 2, lastHttpStatus: 503, lastErrorCode: "http_503",
  });
  second.recordPushDeliveryReceipt(receipt("ok", "2026-12-20T10:10:00.000Z"));

  expect(db.open().getPushSubscription(PUSH_DEVICE)).toMatchObject({
    lastPushStatus: "ok", lastPushAt: "2026-12-20T10:10:00.000Z", lastSuccessAt: "2026-12-20T10:10:00.000Z",
    consecutiveFailures: 0, lastHttpStatus: 201, lastErrorCode: null,
  });
});

it("expired 后不可再发，状态和时间跨重开保留；重新订阅后恢复可发", () => {
  const db = createPushDatabase();
  const first = db.open();
  pairPushDevice(first);
  subscribePush(first, { endpoint: APPLE });
  first.recordPushDeliveryReceipt(receipt("ok", "2026-12-20T10:00:00.000Z"));
  const expired = first.recordPushDeliveryReceipt(receipt("expired", "2026-12-20T11:00:00.000Z"));
  expect(expired).toMatchObject({ subscribed: false, endpoint: null, keys: null, lastPushStatus: "expired", lastPushAt: "2026-12-20T11:00:00.000Z" });

  const second = db.open();
  expect(second.getPushSubscription(PUSH_DEVICE)).toEqual(expired);
  expect(subscribePush(second, { endpoint: APPLE_RENEWED })).toMatchObject({ endpoint: APPLE_RENEWED, subscribed: true });
});

it("地址对得上的 ok 回执正常更新", () => {
  const store = createSubscribedPushStore({ endpoint: APPLE });
  expect(store.recordPushDeliveryReceipt(receipt("ok", "2026-12-20T10:05:00.000Z", APPLE))).toMatchObject({
    endpoint: APPLE, subscribed: true, lastPushStatus: "ok", lastSuccessAt: "2026-12-20T10:05:00.000Z",
    lastHttpStatus: 201, lastErrorCode: null, consecutiveFailures: 0,
  });
});

it.each([
  ["failed", { subscribed: true, endpoint: APPLE, lastHttpStatus: 503, lastErrorCode: "http_503" }],
  ["expired", { subscribed: false, endpoint: null, lastHttpStatus: 410, lastErrorCode: "http_410" }],
] as const)("%s 之后重新订阅，上次的状态、错误和失败次数全清", (status, recorded) => {
  const store = createSubscribedPushStore({ endpoint: APPLE });
  expect(store.recordPushDeliveryReceipt(receipt(status, "2026-12-20T10:05:00.000Z", APPLE))).toMatchObject({
    ...recorded, lastPushStatus: status, consecutiveFailures: 1,
  });
  expect(subscribePush(store, { endpoint: APPLE_RENEWED })).toMatchObject({
    endpoint: APPLE_RENEWED, subscribed: true, lastPushStatus: null, lastHttpStatus: null, lastErrorCode: null, consecutiveFailures: 0,
  });
});

it.each(["expired", "failed", "ok"] as const)("换了订阅以后，旧地址迟到的 %s 回执不生效，新订阅一个字段不变", (status) => {
  const store = createSubscribedPushStore({ endpoint: APPLE });
  const renewed = subscribePush(store, { endpoint: APPLE_RENEWED });
  expect(store.recordPushDeliveryReceipt(receipt(status, "2026-12-20T10:05:00.000Z", APPLE))).toBeNull();
  expect(store.getPushSubscription(PUSH_DEVICE)).toEqual(renewed);
});
