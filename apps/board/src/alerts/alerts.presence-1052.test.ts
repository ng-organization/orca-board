// @vitest-environment happy-dom
import {
  ReportPresenceInputSchema, ReportPresenceOutputSchema, type ReportPresenceInput, type ReportPresenceOutput,
} from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// 验收 #1052 标准 4（在用看板活跃上报）。角标与标题计数见同目录 alerts.badge-1052.test.ts。
// 被测模块 apps/board/src/alerts/presence-reporter.ts，约定导出（测试只按这些名字黑盒调用）：
//   createPresenceReporter(deps: { reportPresence(input: ReportPresenceInput): Promise<unknown> })
//     → { start(): void; stop(): void; recordInteraction(): void; handleVisibilityChange(): void }
//   自己监听 document 的 visibilitychange 与 window 的 pagehide（stop() 时全部摘掉）；计时用全局 setTimeout / setInterval / Date。
//   上报内容必须过 @orca-board/contract 的 ReportPresenceInputSchema（strict：{ visible, interactedAt? }，没有 lastInteractionAt）。
//   页面可见时 start 立即报 visible: true；交互节流（如 30 秒内不重复发），保活 ≤ 60 秒；隐藏或 pagehide 立即报 visible: false，
//   切回可见立即报 visible: true；网络错误静默；stop() 后不再上报、不留计时器。
// 这份在 happy-dom 里跑：模块没写出来之前，整份文件会在加载 ./presence-reporter.ts 时直接报“找不到模块”。

const START = new Date("2026-12-20T08:00:00.000Z");
const PRESENCE_OUTPUT = ReportPresenceOutputSchema.parse({
  serverTime: START.toISOString(), pushSuppressed: true, suppressUntil: null,
});

const loadPresence = () => import("./presence-reporter.ts");

const pendingStops: Array<() => void> = [];

function setVisibility(state: DocumentVisibilityState, dispatch = true): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  Object.defineProperty(document, "hidden", { configurable: true, value: state === "hidden" });
  if (dispatch) document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  setVisibility("visible", false);
});

afterEach(() => {
  for (const stop of pendingStops.splice(0)) stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setVisibility("visible", false);
});

// reportPresence 替身用普通函数而不是 vi.fn：vi.fn 会给返回的 Promise 挂上处理，掩盖实现漏接的拒绝。
function createReporterFakes(failure: "none" | "rejects" | "throws" = "none") {
  const inputs: unknown[] = [];
  const reportPresence = (input: ReportPresenceInput): Promise<ReportPresenceOutput> => {
    inputs.push(input);
    if (failure === "throws") throw new TypeError("Failed to fetch");
    return failure === "rejects" ? Promise.reject(new TypeError("Failed to fetch")) : Promise.resolve(PRESENCE_OUTPUT);
  };
  const reports = (): ReportPresenceInput[] => inputs.map((input) => ReportPresenceInputSchema.parse(input));
  return { reportPresence, reports, callCount: () => inputs.length };
}

async function startReporter(failure: "none" | "rejects" | "throws" = "none") {
  const { createPresenceReporter } = await loadPresence();
  const fakes = createReporterFakes(failure);
  const reporter = createPresenceReporter({ reportPresence: fakes.reportPresence });
  pendingStops.push(() => { reporter.stop(); });
  reporter.start();
  await vi.advanceTimersByTimeAsync(0);
  return { reporter, ...fakes };
}

it("AC4 活跃上报：页面可见时启动立即上报 visible: true，内容合 ReportPresenceInputSchema", async () => {
  const { reports } = await startReporter();

  expect(reports()).toHaveLength(1);
  expect(reports()[0]?.visible).toBe(true);
});

it("AC4 活跃上报：连续交互被节流，29 秒里 25 次交互最多发出两次上报", async () => {
  const { reporter, reports } = await startReporter();

  for (let second = 1; second <= 25; second += 1) {
    await vi.advanceTimersByTimeAsync(1_000);
    reporter.recordInteraction();
  }
  await vi.advanceTimersByTimeAsync(4_000);

  expect(reports().length).toBeLessThanOrEqual(2);
  expect(reports().every((input) => input.visible)).toBe(true);
});

it("AC4 活跃上报：被节流的交互时间最晚 60 秒内随下一次上报带出（interactedAt 不早于交互时刻）", async () => {
  const { reporter, reports } = await startReporter();
  await vi.advanceTimersByTimeAsync(40_000);
  const interactedAtMs = Date.now();
  const before = reports().length;

  reporter.recordInteraction();
  await vi.advanceTimersByTimeAsync(60_000);

  const later = reports().slice(before);
  expect(later.some((input) => input.visible && input.interactedAt !== undefined && Date.parse(input.interactedAt) >= interactedAtMs)).toBe(true);
});

it("AC4 活跃上报：页面一直可见没有交互时，保活上报间隔不超过 60 秒", async () => {
  const { reports } = await startReporter();

  await vi.advanceTimersByTimeAsync(60_000);
  expect(reports().length).toBeGreaterThanOrEqual(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reports().length).toBeGreaterThanOrEqual(3);
  expect(reports().every((input) => input.visible)).toBe(true);
});

it("AC4 活跃上报：页面隐藏（visibilitychange → hidden）立即报 visible: false，隐藏期间不再报 visible: true", async () => {
  const { reports } = await startReporter();
  await vi.advanceTimersByTimeAsync(5_000);

  setVisibility("hidden");
  await vi.advanceTimersByTimeAsync(0);
  const hiddenAt = reports().length;
  expect(reports().at(-1)?.visible).toBe(false);

  await vi.advanceTimersByTimeAsync(180_000);
  expect(reports().slice(hiddenAt).some((input) => input.visible)).toBe(false);
});

it("AC4 活跃上报：pagehide 立即报 visible: false", async () => {
  const { reports } = await startReporter();

  window.dispatchEvent(new Event("pagehide"));
  await vi.advanceTimersByTimeAsync(0);

  expect(reports().at(-1)?.visible).toBe(false);
});

it("AC4 活跃上报：切回可见立即报 visible: true，不受交互节流窗口拦着", async () => {
  const { reports } = await startReporter();
  await vi.advanceTimersByTimeAsync(2_000);
  setVisibility("hidden");
  await vi.advanceTimersByTimeAsync(1_000);
  const beforeVisible = reports().length;

  setVisibility("visible");
  await vi.advanceTimersByTimeAsync(0);

  expect(reports().length).toBeGreaterThan(beforeVisible);
  expect(reports().at(-1)?.visible).toBe(true);
});

it("AC4 活跃上报：启动时页面已隐藏，不报 visible: true", async () => {
  setVisibility("hidden", false);
  const { reports } = await startReporter();

  await vi.advanceTimersByTimeAsync(90_000);

  expect(reports().some((input) => input.visible)).toBe(false);
});

it("AC4 活跃上报：stop() 后不再上报，监听与计时器全部清掉", async () => {
  const { reporter, reports } = await startReporter();
  reporter.recordInteraction();
  await vi.advanceTimersByTimeAsync(0);

  reporter.stop();
  await vi.advanceTimersByTimeAsync(0);
  const afterStop = reports().length;
  expect(vi.getTimerCount()).toBe(0);

  setVisibility("hidden");
  setVisibility("visible");
  window.dispatchEvent(new Event("pagehide"));
  reporter.recordInteraction();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(reports()).toHaveLength(afterStop);
  expect(vi.getTimerCount()).toBe(0);
});

function listenNodeRejections(listener: (reason: unknown) => void): () => void {
  const nodeProcess: unknown = Reflect.get(globalThis, "process");
  if (typeof nodeProcess !== "object" || nodeProcess === null) throw new Error("test runner must expose process");
  const on: unknown = Reflect.get(nodeProcess, "on");
  const off: unknown = Reflect.get(nodeProcess, "off");
  if (typeof on !== "function" || typeof off !== "function") throw new Error("test runner must expose process.on/off");
  Reflect.apply(on, nodeProcess, ["unhandledRejection", listener]);
  return () => { Reflect.apply(off, nodeProcess, ["unhandledRejection", listener]); };
}

async function yieldRealMacrotask(): Promise<void> {
  const { port1, port2 } = new MessageChannel();
  await new Promise<void>((resolve) => {
    port1.addEventListener("message", () => { resolve(); }, { once: true });
    port1.start();
    port2.postMessage(0);
  });
  port1.close();
}

it.each([
  { label: "异步拒绝（网络断开）", failure: "rejects" },
  { label: "同步抛错", failure: "throws" },
] as const)("AC4 活跃上报：上报$label 时静默吞掉，不向外抛、不留未处理的拒绝", async ({ failure }) => {
  const rejections: unknown[] = [];
  const stopListening = listenNodeRejections((reason) => { rejections.push(reason); });
  const { reporter, callCount } = await startReporter(failure);

  reporter.recordInteraction();
  await vi.advanceTimersByTimeAsync(31_000);
  reporter.recordInteraction();
  setVisibility("hidden");
  setVisibility("visible");
  window.dispatchEvent(new Event("pagehide"));
  await vi.advanceTimersByTimeAsync(120_000);
  reporter.stop();
  vi.useRealTimers();
  await yieldRealMacrotask();
  stopListening();

  expect(callCount()).toBeGreaterThanOrEqual(3);
  expect(rejections).toEqual([]);
});
