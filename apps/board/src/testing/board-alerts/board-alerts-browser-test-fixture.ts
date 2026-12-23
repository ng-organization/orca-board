// 提醒测试共用：假浏览器推送环境，整个看板只有这一份。照浏览器的规矩存真状态，测试查状态和先后，不数替身被调了几次：
// - 推送订阅：记着当前订阅；公钥不同又没先退订时 subscribe 会拒绝，不带公钥、不肯每条都弹（userVisibleOnly）也拒绝；
// - Notification 权限、navigator.serviceWorker（拿 registration、收 Service Worker 发来的消息）、主屏幕角标；
// - iPhone 主屏幕独立窗口：navigator 和 display-mode 都对齐，跟传给 BoardApp 的 deviceEnvironment 说法一致。
import { onTestFinished, vi } from "vitest";
import type { PairingEnvironmentInput } from "../../pairing/exchange/device-environment.ts";
import { bytesOf, encodeBase64Url, toKeyBytes, vapidKeyBytes } from "./board-alerts-data-test-fixture.ts";

export type DeviceKind = "iphone_standalone" | "iphone_safari" | "desktop";

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
const MAC_CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function deviceEnvironmentFor(kind: DeviceKind): PairingEnvironmentInput {
  if (kind === "desktop") {
    return { userAgent: MAC_CHROME_UA, platform: "MacIntel", maxTouchPoints: 0, navigatorStandalone: false, displayModeStandalone: false };
  }
  const standalone = kind === "iphone_standalone";
  return { userAgent: IPHONE_UA, platform: "iPhone", maxTouchPoints: 5, navigatorStandalone: standalone, displayModeStandalone: standalone };
}

// ---------- 推送订阅 ----------

export interface FakePushManager {
  readonly pushManager: PushManager;
  /** 每次 subscribe 收到的参数，成功失败都记。 */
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

/** 最后一次 subscribe 用的公钥字节。 */
export function lastSubscribeKey(fake: Pick<FakePushManager, "subscribeOptions">): readonly number[] | null {
  return toKeyBytes(fake.subscribeOptions.at(-1)?.applicationServerKey);
}

// ---------- 整个页面 ----------

export interface FakePushEnvironment extends FakePushManager {
  /** 按先后记下 requestPermission 和推送订阅的每一步。 */
  readonly log: readonly string[];
  /** 主屏幕图标上现在的数字，没有角标是 0。 */
  badge(): number;
  postFromServiceWorker(data: unknown): void;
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

/** 只在这条测试里换上假环境，测试结束自动还原。 */
export function installFakePushEnvironment(options: {
  readonly device: DeviceKind;
  readonly permission: NotificationPermission;
}): FakePushEnvironment {
  const log: string[] = [];
  const push = createFakePushManager(log);
  let permission = options.permission;
  let badge = 0;
  // 全局名写成键名，跟产品代码里一样是标识符，不是给人看的文字。
  const globals = {
    Notification: {
      get permission() { return permission; },
      requestPermission: () => { log.push("requestPermission"); permission = "granted"; return Promise.resolve(permission); },
    },
  };
  for (const [name, value] of Object.entries(globals)) vi.stubGlobal(name, value);
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const registration = { pushManager: push.pushManager };
  const serviceWorker = Object.assign(new EventTarget(), {
    ready: Promise.resolve(registration), getRegistration: () => Promise.resolve(registration),
  });
  const env = deviceEnvironmentFor(options.device);
  const navigatorFields = {
    serviceWorker,
    setAppBadge: (count: number) => { badge = count; return Promise.resolve(); },
    clearAppBadge: () => { badge = 0; return Promise.resolve(); },
    userAgent: env.userAgent, platform: env.platform, maxTouchPoints: env.maxTouchPoints, standalone: env.navigatorStandalone,
  };
  for (const [key, value] of Object.entries(navigatorFields)) defineOwn(navigator, key, value);
  defineOwn(window, "matchMedia", matchMediaFor(env.displayModeStandalone === true));
  return {
    ...push, log, badge: () => badge,
    postFromServiceWorker: (data) => { serviceWorker.dispatchEvent(new MessageEvent("message", { data })); },
  };
}

/** 切后台 / 切回来。`notify: false` 只摆好状态、不发 visibilitychange。 */
export function setDocumentVisibility(state: DocumentVisibilityState, notify = true): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  Object.defineProperty(document, "hidden", { configurable: true, value: state === "hidden" });
  if (notify) document.dispatchEvent(new Event("visibilitychange"));
}

// ---------- 漏接的拒绝 ----------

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
    const { port1, port2 } = new MessageChannel();
    await new Promise<void>((resolve) => {
      port1.addEventListener("message", () => { resolve(); }, { once: true });
      port1.start();
      port2.postMessage(0);
    });
    port1.close();
    return reasons;
  };
}
