// @vitest-environment happy-dom
import { ReportPresenceInputSchema, type ReportPresenceInput } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { setDocumentVisibility, watchUnhandledRejections } from "../testing/board-alerts/board-alerts-browser-test-fixture.ts";
import { createPresenceReporter } from "./presence-reporter.ts";

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-20T08:00:00.000Z") });
  setDocumentVisibility("visible", false);
});

afterEach(() => {
  vi.useRealTimers();
  setDocumentVisibility("visible", false);
});

/** 起一个上报器；`reports()` 是到现在为止报给后台的内容，逐条按合同校验。 */
async function startReporter(failure: "none" | "rejects" | "throws" = "none") {
  const inputs: ReportPresenceInput[] = [];
  const reporter = createPresenceReporter({
    reportPresence: (input) => {
      inputs.push(input);
      if (failure === "throws") throw new TypeError("Failed to fetch");
      return failure === "rejects" ? Promise.reject(new TypeError("Failed to fetch")) : Promise.resolve();
    },
  });
  onTestFinished(() => { reporter.stop(); });
  reporter.start();
  await vi.advanceTimersByTimeAsync(0);
  return { reporter, reports: () => inputs.map((input) => ReportPresenceInputSchema.parse(input)) };
}

function visibilities(reports: readonly ReportPresenceInput[]): readonly boolean[] {
  return reports.map((report) => report.visible);
}

it("页面可见时一启动就报 visible: true", async () => {
  const { reports } = await startReporter();

  expect(visibilities(reports())).toEqual([true]);
});

it("连续交互被节流：29 秒里 25 次交互最多发出两次上报", async () => {
  const { reporter, reports } = await startReporter();

  for (let second = 1; second <= 25; second += 1) {
    await vi.advanceTimersByTimeAsync(1_000);
    reporter.recordInteraction();
  }
  await vi.advanceTimersByTimeAsync(4_000);

  expect(reports().length).toBeLessThanOrEqual(2);
  expect(visibilities(reports())).not.toContain(false);
});

it("被节流的交互时间最晚 60 秒内随下一次上报带出（interactedAt 不早于交互时刻）", async () => {
  const { reporter, reports } = await startReporter();
  await vi.advanceTimersByTimeAsync(40_000);
  const interactedAtMs = Date.now();
  const before = reports().length;

  reporter.recordInteraction();
  await vi.advanceTimersByTimeAsync(60_000);

  const later = reports().slice(before);
  expect(later.some((report) => report.visible && report.interactedAt !== undefined && Date.parse(report.interactedAt) >= interactedAtMs)).toBe(true);
});

it("页面一直可见没有交互时，保活上报间隔不超过 60 秒", async () => {
  const { reports } = await startReporter();

  await vi.advanceTimersByTimeAsync(60_000);
  expect(reports().length).toBeGreaterThanOrEqual(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reports().length).toBeGreaterThanOrEqual(3);
  expect(visibilities(reports())).not.toContain(false);
});

it.each([
  { label: "切后台", leave: () => { setDocumentVisibility("hidden"); } },
  { label: "页面收起（pagehide）", leave: () => { window.dispatchEvent(new Event("pagehide")); } },
])("$label 立即报 visible: false", async ({ leave }) => {
  const { reports } = await startReporter();
  await vi.advanceTimersByTimeAsync(5_000);

  leave();
  await vi.advanceTimersByTimeAsync(0);

  expect(visibilities(reports())).toEqual([true, false]);
});

it.each([
  { label: "切后台以后", hideBeforeStart: false },
  { label: "启动时页面就隐藏着", hideBeforeStart: true },
])("$label，隐藏期间一直不报 visible: true", async ({ hideBeforeStart }) => {
  if (hideBeforeStart) setDocumentVisibility("hidden", false);
  const { reports } = await startReporter();
  const hiddenAt = hideBeforeStart ? 0 : reports().length;
  if (!hideBeforeStart) setDocumentVisibility("hidden");

  await vi.advanceTimersByTimeAsync(180_000);

  expect(visibilities(reports().slice(hiddenAt))).not.toContain(true);
});

it("切回可见立即报 visible: true，不受交互节流窗口拦着", async () => {
  const { reports } = await startReporter();
  await vi.advanceTimersByTimeAsync(2_000);
  setDocumentVisibility("hidden");
  await vi.advanceTimersByTimeAsync(1_000);

  setDocumentVisibility("visible");
  await vi.advanceTimersByTimeAsync(0);

  expect(visibilities(reports())).toEqual([true, false, true]);
});

it("从浏览器的往返缓存回来（pageshow 带 persisted）立即报 visible: true；普通加载的 pageshow 不多报", async () => {
  const { reports } = await startReporter();
  window.dispatchEvent(new Event("pagehide"));

  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
  await vi.advanceTimersByTimeAsync(0);
  expect(visibilities(reports())).toEqual([true, false]);

  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  await vi.advanceTimersByTimeAsync(0);
  expect(visibilities(reports())).toEqual([true, false, true]);
});

it("stop() 后不再上报，监听与计时器全部清掉", async () => {
  const { reporter, reports } = await startReporter();
  reporter.recordInteraction();

  reporter.stop();
  const afterStop = reports().length;
  expect(vi.getTimerCount()).toBe(0);

  setDocumentVisibility("hidden");
  setDocumentVisibility("visible");
  window.dispatchEvent(new Event("pagehide"));
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  reporter.recordInteraction();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(reports()).toHaveLength(afterStop);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  { label: "异步拒绝（网络断开）", failure: "rejects" },
  { label: "同步抛错", failure: "throws" },
] as const)("上报$label 时静默吞掉，不向外抛、不留未处理的拒绝", async ({ failure }) => {
  const unhandledRejections = watchUnhandledRejections();
  const { reporter, reports } = await startReporter(failure);

  reporter.recordInteraction();
  await vi.advanceTimersByTimeAsync(31_000);
  setDocumentVisibility("hidden");
  setDocumentVisibility("visible");
  window.dispatchEvent(new Event("pagehide"));
  await vi.advanceTimersByTimeAsync(120_000);

  expect(reports().length).toBeGreaterThanOrEqual(3);
  expect(await unhandledRejections()).toEqual([]);
});
