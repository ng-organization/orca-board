import { DeviceIdSchema } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { StoredPushSubscription } from "../adapters/sqlite-push-subscriptions.ts";
import { STALE_REMINDER_WINDOW_MS, computeDevicePushStatus, createAbortableSleep } from "./alerts-service-helpers.ts";

afterEach(() => { vi.useRealTimers(); });

const CREATED_AT = "2026-12-20T00:00:00.000Z";
const CREATED_MS = Date.parse(CREATED_AT);
const NEVER_SUCCEEDED: StoredPushSubscription = {
  deviceId: DeviceIdSchema.parse("dev:test-phone"),
  endpoint: "https://web.push.apple.com/sub1",
  keys: { p256dh: "BA1234567890123456", auth: "auth123456789012" },
  vapidPublicKey: "key-at-subscribe",
  clientKind: "mobile",
  subscribed: true,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  lastPushStatus: "failed",
  lastPushAt: "2026-12-20T01:00:00.000Z",
  lastSuccessAt: null,
  consecutiveFailures: 3,
  lastHttpStatus: 403,
  lastErrorCode: "http_403",
};

it("没有订阅记录时推送状态全为空值", () => {
  expect(computeDevicePushStatus(null, "key-at-subscribe", CREATED_MS)).toEqual({
    subscribed: false,
    vapidPublicKeyMatches: false,
    lastPushStatus: null,
    lastPushAt: null,
    lastSuccessAt: null,
    consecutiveFailures: 0,
    needsReenableAlert: false,
    staleReminderSuggested: false,
  });
});

it("订阅还在但登记时的钥匙已不是当前钥匙：算已订阅、钥匙不匹配；连续失败满 3 次要求重开", () => {
  expect(computeDevicePushStatus(NEVER_SUCCEEDED, "rotated-key", CREATED_MS)).toMatchObject({
    subscribed: true, vapidPublicKeyMatches: false, needsReenableAlert: true,
  });
  expect(computeDevicePushStatus({ ...NEVER_SUCCEEDED, consecutiveFailures: 2 }, "key-at-subscribe", CREATED_MS)).toMatchObject({
    subscribed: true, vapidPublicKeyMatches: true, needsReenableAlert: false,
  });
});

it("推送服务说订阅已失效（expired）：才失败 1 次也要求重开", () => {
  expect(computeDevicePushStatus({ ...NEVER_SUCCEEDED, lastPushStatus: "expired", consecutiveFailures: 1 }, "key-at-subscribe", CREATED_MS)).toMatchObject({
    lastPushStatus: "expired", consecutiveFailures: 1, needsReenableAlert: true,
  });
});

it("从没推成功过的，从登记时起刚好满 30 天提示，差 1 毫秒不提示", () => {
  const staleAt = (ageMs: number): boolean => computeDevicePushStatus(NEVER_SUCCEEDED, "key-at-subscribe", CREATED_MS + ageMs).staleReminderSuggested;
  expect(staleAt(STALE_REMINDER_WINDOW_MS - 1)).toBe(false);
  expect(staleAt(STALE_REMINDER_WINDOW_MS)).toBe(true);
});

it("可中止的等待：中止时立刻以 alerts_service_closed 报错，不留计时器；已中止的直接报错", async () => {
  vi.useFakeTimers();
  const shutdown = new AbortController();
  const waitBackoff = createAbortableSleep(shutdown.signal);
  const pending = waitBackoff(60_000);
  shutdown.abort();
  await expect(pending).rejects.toThrow("alerts_service_closed");
  await expect(waitBackoff(60_000)).rejects.toThrow("alerts_service_closed");
  expect(vi.getTimerCount()).toBe(0);
});
