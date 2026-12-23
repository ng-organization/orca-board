// 交办人在用看板时不推手机：任一台设备页面可见且 2 分钟内动过就抑制。时间一律经 nowMs 传入，不用时钟。
import { expect, it } from "vitest";
import {
  DEFAULT_PRESENCE_ACTIVE_WINDOW_MS,
  createAlertPresenceTracker,
  type AlertPresenceTracker,
  type AlertPresenceTrackerOptions,
  type AlertSuppressionState,
  type ReportAlertPresenceInput,
} from "./alert-presence-tracker.ts";

const T0 = Date.parse("2026-12-20T08:00:00.000Z");
const LAPTOP = "dev:laptop0001";
const PHONE = "dev:phone00001";
const WINDOW = 120_000;
const NOT_SUPPRESSED: AlertSuppressionState = { pushSuppressed: false, suppressUntilMs: null };

function suppressedUntil(suppressUntilMs: number): AlertSuppressionState {
  return { pushSuppressed: true, suppressUntilMs };
}

function trackerWith(
  reports: readonly ReportAlertPresenceInput[],
  options?: AlertPresenceTrackerOptions,
): AlertPresenceTracker {
  const tracker = createAlertPresenceTracker(options);
  for (const report of reports) tracker.reportPresence(report);
  return tracker;
}

it("没有设备上报时不抑制", () => {
  expect(createAlertPresenceTracker().getSuppressionState(T0)).toEqual(NOT_SUPPRESSED);
});

it("设备可见上报后抑制 2 分钟，差 1 毫秒仍抑制，正好满 2 分钟就解除", () => {
  expect(DEFAULT_PRESENCE_ACTIVE_WINDOW_MS).toBe(WINDOW);
  const tracker = trackerWith([{ deviceId: LAPTOP, visible: true, nowMs: T0 }]);
  expect(tracker.getSuppressionState(T0)).toEqual(suppressedUntil(T0 + WINDOW));
  expect(tracker.getSuppressionState(T0 + WINDOW - 1)).toEqual(suppressedUntil(T0 + WINDOW));
  expect(tracker.getSuppressionState(T0 + WINDOW)).toEqual(NOT_SUPPRESSED);
});

it("多台设备时抑制到最晚活跃的一台满 2 分钟，旧设备再次上报能续期，全过期后解除", () => {
  const tracker = trackerWith([
    { deviceId: LAPTOP, visible: true, nowMs: T0 },
    { deviceId: PHONE, visible: true, nowMs: T0 + 60_000 },
  ]);
  expect(tracker.getSuppressionState(T0 + 150_000)).toEqual(suppressedUntil(T0 + 60_000 + WINDOW));
  tracker.reportPresence({ deviceId: LAPTOP, visible: true, nowMs: T0 + 100_000 });
  expect(tracker.getSuppressionState(T0 + 190_000)).toEqual(suppressedUntil(T0 + 100_000 + WINDOW));
  expect(tracker.getSuppressionState(T0 + 100_000 + WINDOW + 1)).toEqual(NOT_SUPPRESSED);
});

it.each<{ how: string; leave: (tracker: AlertPresenceTracker, deviceId: typeof LAPTOP | typeof PHONE) => void }>([
  { how: "切后台", leave: (tracker, deviceId) => { tracker.reportPresence({ deviceId, visible: false, nowMs: T0 + 2_000 }); } },
  { how: "被清理", leave: (tracker, deviceId) => { tracker.clearDevice(deviceId); } },
])("一台设备 $how 只退出它自己，最后一台也 $how 就立即解除", ({ leave }) => {
  const tracker = trackerWith([
    { deviceId: LAPTOP, visible: true, nowMs: T0 },
    { deviceId: PHONE, visible: true, nowMs: T0 + 1_000 },
  ]);
  leave(tracker, PHONE);
  expect(tracker.getSuppressionState(T0 + 2_000)).toEqual(suppressedUntil(T0 + WINDOW));
  leave(tracker, LAPTOP);
  expect(tracker.getSuppressionState(T0 + 2_000)).toEqual(NOT_SUPPRESSED);
});

it.each([
  { what: "ISO 字符串从真实操作时刻起算", interactedAt: new Date(T0 - 4_000).toISOString(), activeAt: T0 - 4_000 },
  { what: "未来的数字封顶到上报时刻", interactedAt: T0 + 99_000, activeAt: T0 },
  { what: "解析不了的退回上报时刻", interactedAt: "not-a-timestamp", activeAt: T0 },
])("interactedAt：$what，窗长可用 activeWindowMs 改", ({ interactedAt, activeAt }) => {
  const tracker = trackerWith([{ deviceId: PHONE, visible: true, interactedAt, nowMs: T0 }], { activeWindowMs: 10_000 });
  expect(tracker.getSuppressionState(T0)).toEqual(suppressedUntil(activeAt + 10_000));
});
