// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as RegisterModule from "./register-service-worker.ts";

// 验收 #843 AC3：注册成功后切回页面检查新版 Service Worker，失败静默，监听不叠加、可取消。
// 契约（工单「提供清理订阅的返回值」）：startBoardServiceWorkerRegistration() 的返回值是取消订阅函数。
// 每条用例重新加载模块，避免模块里的注册状态串到下一条。

let mod: typeof RegisterModule;
const pendingCleanups: Array<() => void> = [];

interface NodeProcessLike {
  on(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
  off(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
}

function isNodeProcessLike(value: unknown): value is NodeProcessLike {
  return typeof value === "object" && value !== null && "on" in value && typeof value.on === "function" &&
    "off" in value && typeof value.off === "function";
}

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  Object.defineProperty(document, "hidden", { configurable: true, value: state === "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
}

function returnToForegroundViaVisibility(): void {
  setDocumentVisibility("hidden");
  setDocumentVisibility("visible");
}

/** 让出一整轮事件循环（不是按毫秒等）：之前排队的微任务全部跑完，Node 也已上报未处理的 Promise 拒绝。 */
function drainEventLoopTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

function isCleanup(value: unknown): value is () => void {
  return typeof value === "function";
}

function startRegistration(): unknown {
  const start: () => unknown = mod.startBoardServiceWorkerRegistration;
  const handle = start();
  if (isCleanup(handle)) pendingCleanups.push(handle);
  return handle;
}

function stubDefaultContainer(registration: unknown): { release(): void } {
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const registered = gate.then(() => registration);
  vi.stubGlobal("navigator", {
    serviceWorker: {
      controller: null,
      ready: registered,
      register: () => registered,
      getRegistration: () => registered,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
  });
  return { release };
}

function stubRegisteredContainer(registration: unknown): void {
  stubDefaultContainer(registration).release();
}

async function settleRegistration(): Promise<void> {
  await vi.waitFor(() => { expect(mod.getLastServiceWorkerRegistrationOutcome()?.ok).toBe(true); });
  await drainEventLoopTurn();
}

function captureUncaught(): { readonly errors: unknown[]; stop(): void } {
  const errors: unknown[] = [];
  const onRejection = (reason: unknown): void => { errors.push(reason); };
  const onWindowError = (event: Event): void => { errors.push(event instanceof ErrorEvent ? event.message : event.type); };
  const nodeProcess: unknown = Reflect.get(globalThis, "process");
  if (!isNodeProcessLike(nodeProcess)) throw new Error("test runner must expose process.on/off");
  nodeProcess.on("unhandledRejection", onRejection);
  window.addEventListener("error", onWindowError);
  return {
    errors,
    stop() {
      nodeProcess.off("unhandledRejection", onRejection);
      window.removeEventListener("error", onWindowError);
    },
  };
}

beforeEach(async () => {
  vi.resetModules();
  mod = await import("./register-service-worker.ts");
});

afterEach(() => {
  for (const cleanup of pendingCleanups.splice(0)) cleanup();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  vi.unstubAllGlobals();
});

it("AC3：注册成功后从后台切回页面（visibilitychange hidden→visible）会调用 registration.update()", async () => {
  const update = vi.fn(() => Promise.resolve());
  stubRegisteredContainer({ installing: null, waiting: null, active: {}, update });
  startRegistration();
  await settleRegistration();
  const before = update.mock.calls.length;

  returnToForegroundViaVisibility();

  await vi.waitFor(() => { expect(update.mock.calls.length - before).toBe(1); });
});

it("AC3：注册成功后收到 pageshow（从往返缓存回到页面）也会调用 registration.update()", async () => {
  const update = vi.fn(() => Promise.resolve());
  stubRegisteredContainer({ installing: null, waiting: null, active: {}, update });
  startRegistration();
  await settleRegistration();
  const before = update.mock.calls.length;

  window.dispatchEvent(new Event("pageshow"));

  await vi.waitFor(() => { expect(update.mock.calls.length - before).toBe(1); });
});

it("AC3：registration 没有 update() 时切回页面不报错、不产生未处理异常，注册结果仍是成功", async () => {
  const capture = captureUncaught();
  stubRegisteredContainer({ installing: null, waiting: null, active: {} });
  startRegistration();
  await settleRegistration();

  returnToForegroundViaVisibility();
  window.dispatchEvent(new Event("pageshow"));
  await drainEventLoopTurn();
  capture.stop();

  expect(capture.errors).toEqual([]);
  expect(mod.getLastServiceWorkerRegistrationOutcome()).toMatchObject({ ok: true });
});

it.each([
  { label: "update() 同步抛错", update: (): Promise<void> => { throw new Error("update-sync-failure"); } },
  { label: "update() 返回 rejected Promise", update: (): Promise<void> => Promise.reject(new Error("update-async-failure")) },
])("AC3：$label 时静默：不产生未处理异常，注册结果仍成功，下次切回页面照常再检查", async ({ update: impl }) => {
  const capture = captureUncaught();
  // 不用 vi.fn 包：它会给返回的 Promise 挂处理器记录结果，把「没人接住的拒绝」掩盖掉。
  let calls = 0;
  const update = (): Promise<void> => {
    calls += 1;
    return impl();
  };
  stubRegisteredContainer({ installing: null, waiting: null, active: {}, update });
  startRegistration();
  await settleRegistration();
  const before = calls;

  returnToForegroundViaVisibility();
  await vi.waitFor(() => { expect(calls - before).toBe(1); });
  await drainEventLoopTurn();
  returnToForegroundViaVisibility();
  await vi.waitFor(() => { expect(calls - before).toBe(2); });
  await drainEventLoopTurn();
  capture.stop();

  expect(capture.errors).toEqual([]);
  expect(mod.getLastServiceWorkerRegistrationOutcome()).toMatchObject({ ok: true });
});

it("AC3：重复调用 startBoardServiceWorkerRegistration（同一时刻连调、注册完成后再调）不叠加监听，切回页面只调一次 update()", async () => {
  const update = vi.fn(() => Promise.resolve());
  stubRegisteredContainer({ installing: null, waiting: null, active: {}, update });
  startRegistration();
  startRegistration();
  await settleRegistration();
  startRegistration();
  await drainEventLoopTurn();
  const before = update.mock.calls.length;

  returnToForegroundViaVisibility();
  await vi.waitFor(() => { expect(update.mock.calls.length - before).toBeGreaterThanOrEqual(1); });
  await drainEventLoopTurn();

  expect(update.mock.calls.length - before).toBe(1);
});

it("AC3：注册完成后调用返回的取消函数，之后切回页面（visibilitychange 与 pageshow）都不再调用 update()", async () => {
  const update = vi.fn(() => Promise.resolve());
  stubRegisteredContainer({ installing: null, waiting: null, active: {}, update });
  const handle = startRegistration();
  await settleRegistration();
  expect(handle).toBeTypeOf("function");
  const before = update.mock.calls.length;

  for (const cleanup of pendingCleanups.splice(0)) cleanup();
  returnToForegroundViaVisibility();
  window.dispatchEvent(new Event("pageshow"));
  await drainEventLoopTurn();

  expect(update.mock.calls.length - before).toBe(0);
});

it("AC3：注册还没完成就调用取消函数，注册完成后切回页面也不调用 update()", async () => {
  const update = vi.fn(() => Promise.resolve());
  const container = stubDefaultContainer({ installing: null, waiting: null, active: {}, update });
  const handle = startRegistration();
  expect(handle).toBeTypeOf("function");
  for (const cleanup of pendingCleanups.splice(0)) cleanup();

  container.release();
  await settleRegistration();
  returnToForegroundViaVisibility();
  window.dispatchEvent(new Event("pageshow"));
  await drainEventLoopTurn();

  expect(update).not.toHaveBeenCalled();
});
