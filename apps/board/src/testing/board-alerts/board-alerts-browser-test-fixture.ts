// 提醒测试共用：假浏览器推送环境，整个看板只有这一份。照浏览器的规矩存真状态，测试查状态和先后，不数替身被调了几次：
// - 推送订阅：记着当前订阅；公钥不同又没先退订时 subscribe 会拒绝，不带公钥、不肯每条都弹（userVisibleOnly）也拒绝；
// - Notification 权限、navigator.serviceWorker（拿 registration、跟 Service Worker 双向通信）、主屏幕角标与同源 CacheStorage；
// - iPhone / iPad 主屏幕独立窗口、安卓主屏幕窗口、Safari 标签页、电脑浏览器都跟 deviceEnvironment 说法一致。
import { onTestFinished, vi } from "vitest";
import type { PairingEnvironmentInput } from "../../pairing/exchange/device-environment.ts";
import { bytesOf, encodeBase64Url, toKeyBytes, vapidKeyBytes } from "./board-alerts-data-test-fixture.ts";
import { createFakeCacheStorage, createFakeIndexedDb, type FakeIndexedDb } from "./board-alerts-service-worker-test-fixture.ts";

export type DeviceKind = "iphone_standalone" | "ipad_standalone" | "android_standalone" | "iphone_safari" | "desktop";

const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1";
const IPAD_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15";
const ANDROID_CHROME_UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const MAC_CHROME_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function deviceEnvironmentFor(kind: DeviceKind): PairingEnvironmentInput {
  switch (kind) {
    case "desktop": return { userAgent: MAC_CHROME_UA, platform: "MacIntel", maxTouchPoints: 0, navigatorStandalone: false, displayModeStandalone: false };
    case "ipad_standalone": return { userAgent: IPAD_UA, platform: "MacIntel", maxTouchPoints: 5, navigatorStandalone: true, displayModeStandalone: true };
    case "android_standalone": return { userAgent: ANDROID_CHROME_UA, platform: "Linux armv8l", maxTouchPoints: 5, displayModeStandalone: true };
    case "iphone_standalone": return { userAgent: IPHONE_UA, platform: "iPhone", maxTouchPoints: 5, navigatorStandalone: true, displayModeStandalone: true };
    case "iphone_safari": return { userAgent: IPHONE_UA, platform: "iPhone", maxTouchPoints: 5, navigatorStandalone: false, displayModeStandalone: false };
  }
}

export interface FakePushManager {
  readonly pushManager: PushManager;
  readonly subscribeOptions: readonly PushSubscriptionOptionsInit[];
  currentSubscription(): PushSubscription | null;
  failNextSubscribe(error: DOMException): void;
}

function sameBytes(left: readonly number[] | null, right: readonly number[]): boolean {
  return left?.length === right.length && right.every((byte, index) => left[index] === byte);
}

/** `log` 按先后记下 getSubscription、subscribe、unsubscribe:<endpoint>；`existingKey` 是打开前就订好的那份用的公钥。 */
export function createFakePushManager(log: string[], existingKey: string | null = null): FakePushManager {
  const subscribeOptions: PushSubscriptionOptionsInit[] = [];
  let current: PushSubscription | null = null;
  let created = 0;
  let nextFailure: DOMException | null = null;

  const createSubscription = (keyBytes: readonly number[]): PushSubscription => {
    created += 1;
    const serial = created;
    const endpoint = `https://web.push.apple.com/QOrcaBoardFakeEndpoint${String(serial)}`;
    const keys = { p256dh: bytesOf(65, (i) => (i === 0 ? 4 : i * 3 + serial)), auth: bytesOf(16, (i) => i * 5 + serial) };
    const subscription: PushSubscription = {
      endpoint, expirationTime: null,
      options: { userVisibleOnly: true, applicationServerKey: Uint8Array.from(keyBytes).buffer },
      getKey: (name) => Uint8Array.from(keys[name]).buffer,
      toJSON: () => ({ endpoint, expirationTime: null, keys: { p256dh: encodeBase64Url(keys.p256dh), auth: encodeBase64Url(keys.auth) } }),
      unsubscribe: () => {
        log.push(`unsubscribe:${endpoint}`);
        if (current === subscription) current = null;
        return Promise.resolve(true);
      },
    };
    return subscription;
  };

  const subscribe = (options: PushSubscriptionOptionsInit = {}): Promise<PushSubscription> => {
    log.push("subscribe");
    subscribeOptions.push(options);
    const failure = nextFailure;
    nextFailure = null;
    if (failure !== null) return Promise.reject(failure);
    const requested = toKeyBytes(options.applicationServerKey);
    if (requested === null) return Promise.reject(new DOMException("applicationServerKey required", "InvalidAccessError"));
    if (options.userVisibleOnly !== true) return Promise.reject(new DOMException("userVisibleOnly required", "NotAllowedError"));
    if (current !== null && !sameBytes(toKeyBytes(current.options.applicationServerKey), requested)) {
      return Promise.reject(new DOMException("subscribed with another key", "InvalidStateError"));
    }
    current ??= createSubscription(requested);
    return Promise.resolve(current);
  };

  if (existingKey !== null) current = createSubscription(vapidKeyBytes(existingKey));
  return {
    pushManager: {
      getSubscription: () => { log.push("getSubscription"); return Promise.resolve(current); },
      permissionState: () => Promise.resolve("granted"),
      subscribe,
    },
    subscribeOptions,
    currentSubscription: () => current,
    failNextSubscribe: (error) => { nextFailure = error; },
  };
}

export function lastSubscribeKey(fake: Pick<FakePushManager, "subscribeOptions">): readonly number[] | null {
  return toKeyBytes(fake.subscribeOptions.at(-1)?.applicationServerKey);
}

interface CrossThreadReplyPort {
  postMessage(message: unknown): void;
}

export interface ServiceWorkerMessageForward {
  readonly data: unknown;
  readonly ports: readonly CrossThreadReplyPort[];
  readonly reply: (message: unknown) => void;
  readonly clientId?: string;
  readonly clientUrl?: string;
}

interface SwitchControllerOptions {
  readonly scriptUrl?: string;
  readonly onServiceWorkerMessage?: ((msg: ServiceWorkerMessageForward) => void) | null;
}

export interface FakePushEnvironment extends FakePushManager {
  readonly log: readonly string[];
  readonly caches: CacheStorage;
  readonly indexedDb: FakeIndexedDb;
  readonly pageToSwMessages: readonly unknown[];
  clearPageToSwMessages(): void;
  advanceWindowClient(): void;
  badge(): number;
  postFromServiceWorker(data: unknown): void;
  setServiceWorkerMessageHandler(handler: ((msg: ServiceWorkerMessageForward) => void) | null): void;
  setServiceWorkerScriptUrl(scriptUrl: string): void;
  switchServiceWorkerController(options?: SwitchControllerOptions): void;
}

function defineOwn(target: object, key: string, value: unknown): void {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  onTestFinished(() => {
    if (previous !== undefined) Object.defineProperty(target, key, previous);
    else Reflect.deleteProperty(target, key);
  });
}

function matchMediaFor(standalone: boolean): (query: string) => unknown {
  const original = window.matchMedia.bind(window);
  return (query) => query.includes("display-mode")
    ? Object.assign(new EventTarget(), { matches: standalone && query.includes("standalone"), media: query })
    : original(query);
}

function isReplyPortLike(item: unknown): item is CrossThreadReplyPort {
  return typeof item === "object" && item !== null && "postMessage" in item && typeof Reflect.get(item, "postMessage") === "function";
}

function extractMessagePorts(transferOrOptions: unknown): readonly CrossThreadReplyPort[] {
  const list: unknown = Array.isArray(transferOrOptions)
    ? transferOrOptions
    : typeof transferOrOptions === "object" && transferOrOptions !== null
      ? Reflect.get(transferOrOptions, "transfer")
      : undefined;
  return Array.isArray(list) ? list.filter(isReplyPortLike) : [];
}

function scheduleCrossThread(task: () => void, isDisposed: () => boolean): void {
  const { port1, port2 } = new MessageChannel();
  port1.addEventListener("message", () => { port1.close(); port2.close(); if (!isDisposed()) task(); }, { once: true });
  port1.start();
  port2.postMessage(0);
}

function wrapReplyPort(rawPort: CrossThreadReplyPort, isDisposed: () => boolean): CrossThreadReplyPort {
  return { postMessage: (replyData: unknown) => { scheduleCrossThread(() => { rawPort.postMessage(replyData); }, isDisposed); } };
}

/** 让出几轮跨线程宏任务，等页面与 Service Worker 之间的双向消息落定。 */
export async function flushCrossThreadMessages(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    const { port1, port2 } = new MessageChannel();
    await new Promise<void>((resolve) => {
      port1.addEventListener("message", () => { resolve(); }, { once: true });
      port1.start();
      port2.postMessage(0);
    });
    port1.close();
    port2.close();
  }
}

function buildServiceWorkerBridge(
  pushManager: PushManager, initialScriptUrl: string,
  initialHandler: ((msg: ServiceWorkerMessageForward) => void) | null, isDisposed: () => boolean,
) {
  let onSwMessage = initialHandler;
  let scriptURL = initialScriptUrl;
  let clientSeq = 1;
  const pageToSwMessages: unknown[] = [];
  const serviceWorker = new EventTarget();
  const postFromSw = (data: unknown): void => { serviceWorker.dispatchEvent(new MessageEvent("message", { data })); };
  const crossThreadReply = (replyData: unknown): void => { scheduleCrossThread(() => { postFromSw(replyData); }, isDisposed); };
  const makeWorkerHandle = () => ({
    state: "activated", get scriptURL() { return scriptURL; },
    postMessage: (data: unknown, transferOrOptions?: unknown): void => {
      pageToSwMessages.push(data);
      const clientId = `window-client-${String(clientSeq)}`;
      const clientUrl = window.location.href;
      const ports = extractMessagePorts(transferOrOptions).map((p) => wrapReplyPort(p, isDisposed));
      scheduleCrossThread(() => { onSwMessage?.({ data, ports, reply: crossThreadReply, clientId, clientUrl }); }, isDisposed);
    },
    addEventListener: () => undefined, removeEventListener: () => undefined,
  });
  let activeWorker = makeWorkerHandle();
  const registration = {
    installing: null, waiting: null, get active() { return activeWorker; }, pushManager,
    update: () => Promise.resolve(registration),
  };
  Object.assign(serviceWorker, {
    controller: activeWorker, ready: Promise.resolve(registration), getRegistration: () => Promise.resolve(registration),
    register: (nextUrl: string) => { scriptURL = new URL(nextUrl, window.location.origin).toString(); return Promise.resolve(registration); },
  });
  return {
    serviceWorker, pageToSwMessages, postFromSw,
    advanceClient: () => { clientSeq += 1; },
    setHandler: (handler: ((msg: ServiceWorkerMessageForward) => void) | null) => { onSwMessage = handler; },
    setScriptUrl: (next: string) => { scriptURL = next; },
    switchController: (nextOpts?: SwitchControllerOptions) => {
      if (nextOpts?.scriptUrl !== undefined) scriptURL = nextOpts.scriptUrl;
      if (nextOpts !== undefined && "onServiceWorkerMessage" in nextOpts) onSwMessage = nextOpts.onServiceWorkerMessage ?? null;
      activeWorker = makeWorkerHandle();
      Object.assign(serviceWorker, { controller: activeWorker });
      serviceWorker.dispatchEvent(new Event("controllerchange"));
    },
  };
}

/** 只在这条测试里换上假环境，测试结束自动还原。 */
export function installFakePushEnvironment(options: {
  readonly device: DeviceKind; readonly permission: NotificationPermission; readonly caches?: CacheStorage;
  readonly indexedDb?: FakeIndexedDb; readonly onServiceWorkerMessage?: (msg: ServiceWorkerMessageForward) => void; readonly scriptUrl?: string;
}): FakePushEnvironment {
  const log: string[] = [];
  const push = createFakePushManager(log);
  const caches = options.caches ?? createFakeCacheStorage(window.location.origin);
  const indexedDb = options.indexedDb ?? createFakeIndexedDb();
  let permission = options.permission;
  let badge = 0;
  let disposed = false;
  const globals = {
    Notification: {
      get permission() { return permission; },
      requestPermission: () => { log.push("requestPermission"); permission = "granted"; return Promise.resolve(permission); },
    },
    caches,
    indexedDB: indexedDb,
  };
  for (const [name, value] of Object.entries(globals)) vi.stubGlobal(name, value);
  onTestFinished(() => { disposed = true; vi.unstubAllGlobals(); });
  defineOwn(window, "MessageChannel", globalThis.MessageChannel);
  const initialUrl = options.scriptUrl ?? new URL("/service-worker.js", window.location.origin).toString();
  const bridge = buildServiceWorkerBridge(push.pushManager, initialUrl, options.onServiceWorkerMessage ?? null, () => disposed);
  const env = deviceEnvironmentFor(options.device);
  const navigatorFields: Record<string, unknown> = {
    serviceWorker: bridge.serviceWorker,
    setAppBadge: (count: number) => { badge = count; return Promise.resolve(); },
    clearAppBadge: () => { badge = 0; return Promise.resolve(); },
    userAgent: env.userAgent, platform: env.platform, maxTouchPoints: env.maxTouchPoints,
    standalone: env.navigatorStandalone,
  };
  for (const [key, value] of Object.entries(navigatorFields)) defineOwn(navigator, key, value);
  defineOwn(window, "matchMedia", matchMediaFor(env.displayModeStandalone === true));
  return {
    ...push, log, caches, indexedDb, pageToSwMessages: bridge.pageToSwMessages,
    clearPageToSwMessages: () => { bridge.pageToSwMessages.splice(0); },
    advanceWindowClient: bridge.advanceClient,
    badge: () => badge, postFromServiceWorker: bridge.postFromSw,
    setServiceWorkerMessageHandler: bridge.setHandler, setServiceWorkerScriptUrl: bridge.setScriptUrl,
    switchServiceWorkerController: bridge.switchController,
  };
}

/** 切后台 / 切回来。`notify: false` 只摆好状态、不发 visibilitychange。 */
export function setDocumentVisibility(state: DocumentVisibilityState, notify = true): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  Object.defineProperty(document, "hidden", { configurable: true, value: state === "hidden" });
  if (notify) document.dispatchEvent(new Event("visibilitychange"));
}

interface NodeProcessLike {
  on(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
  off(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
}

function isNodeProcessLike(value: unknown): value is NodeProcessLike {
  return typeof value === "object" && value !== null && "on" in value && typeof value.on === "function" &&
    "off" in value && typeof value.off === "function";
}

/** 从现在起收集没人接的 Promise 拒绝；返回的函数让出一个真正的宏任务（Node 这时才派发），再给出收到的全部原因。 */
export function watchUnhandledRejections(): () => Promise<readonly unknown[]> {
  const nodeProcess: unknown = Reflect.get(globalThis, "process");
  if (!isNodeProcessLike(nodeProcess)) throw new Error("test runner must expose process.on/off");
  const reasons: unknown[] = [];
  const listener = (reason: unknown): void => { reasons.push(reason); };
  nodeProcess.on("unhandledRejection", listener);
  onTestFinished(() => { nodeProcess.off("unhandledRejection", listener); });
  return async () => {
    await flushCrossThreadMessages(1);
    return reasons;
  };
}
