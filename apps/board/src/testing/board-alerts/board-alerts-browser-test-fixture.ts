// #1084 验收测试共用：假浏览器推送环境。只模拟浏览器原生接口，不依赖工人内部写法：
// - 全局 Notification（Notification.permission / Notification.requestPermission）与 PushManager；
// - navigator.serviceWorker：ready / getRegistration 拿到 registration.pushManager；SW 发来的 postMessage 在它身上派发 message 事件；
// - navigator.setAppBadge / clearAppBadge；
// - iPhone 主屏幕独立窗口：BoardApp 现有的 deviceEnvironment 照传，另把 navigator.userAgent / platform / maxTouchPoints / standalone
//   与 matchMedia("(display-mode: standalone)") 对齐，读哪个都一样。
import { vi } from "vitest";
import type { PairingEnvironmentInput } from "../../pairing/exchange/device-environment.ts";
import { bytesOf, encodeBase64Url, toKeyBytes } from "./board-alerts-data-test-fixture.ts";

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

interface FakePushSubscription {
  readonly endpoint: string;
  readonly expirationTime: null;
  readonly options: { readonly userVisibleOnly: boolean; readonly applicationServerKey: ArrayBuffer };
  readonly keyBytes: readonly number[];
  getKey(name: string): ArrayBuffer | null;
  toJSON(): { endpoint: string; expirationTime: null; keys: { p256dh: string; auth: string } };
  unsubscribe(): Promise<boolean>;
}

export interface FakePushEnvironment {
  readonly log: string[];
  readonly requestPermission: ReturnType<typeof vi.fn<() => Promise<NotificationPermission>>>;
  readonly getSubscription: ReturnType<typeof vi.fn<() => Promise<FakePushSubscription | null>>>;
  readonly subscribe: ReturnType<typeof vi.fn<(options: unknown) => Promise<FakePushSubscription>>>;
  readonly setAppBadge: ReturnType<typeof vi.fn<(count?: number) => Promise<void>>>;
  readonly clearAppBadge: ReturnType<typeof vi.fn<() => Promise<void>>>;
  currentSubscription(): FakePushSubscription | null;
  postFromServiceWorker(data: unknown): void;
  restore(): void;
}

interface PushState {
  permission: NotificationPermission;
  current: FakePushSubscription | null;
  created: number;
  readonly log: string[];
}

function makeSubscription(state: PushState, keyBytes: readonly number[]): FakePushSubscription {
  state.created += 1;
  const serial = state.created;
  const endpoint = `https://web.push.apple.com/QOrcaBoardFakeEndpoint${String(serial)}`;
  const p256dh = bytesOf(65, (i) => (i === 0 ? 4 : i * 3 + serial));
  const auth = bytesOf(16, (i) => i * 5 + serial);
  const sub: FakePushSubscription = {
    endpoint, expirationTime: null, keyBytes,
    options: { userVisibleOnly: true, applicationServerKey: Uint8Array.from(keyBytes).buffer },
    getKey: (name) => (name === "p256dh" ? p256dh.slice().buffer : name === "auth" ? auth.slice().buffer : null),
    toJSON: () => ({ endpoint, expirationTime: null, keys: { p256dh: encodeBase64Url(p256dh), auth: encodeBase64Url(auth) } }),
    unsubscribe: () => {
      state.log.push("pushManager.unsubscribe");
      if (state.current === sub) state.current = null;
      return Promise.resolve(true);
    },
  };
  return sub;
}

function createPushManager(state: PushState) {
  const getSubscription = vi.fn<() => Promise<FakePushSubscription | null>>(() => {
    state.log.push("pushManager.getSubscription");
    return Promise.resolve(state.current);
  });
  const subscribe = vi.fn<(options: unknown) => Promise<FakePushSubscription>>((options) => {
    state.log.push("pushManager.subscribe");
    const raw: unknown = typeof options === "object" && options !== null ? Reflect.get(options, "applicationServerKey") : undefined;
    const sub = makeSubscription(state, toKeyBytes(raw) ?? []);
    state.current = sub;
    return Promise.resolve(sub);
  });
  const permissionState = (): Promise<string> => Promise.resolve(state.permission === "default" ? "prompt" : state.permission);
  return { getSubscription, subscribe, permissionState };
}

function createServiceWorkerContainer(pushManager: ReturnType<typeof createPushManager>): EventTarget {
  const registration = {
    scope: "/", active: { state: "activated" }, installing: null, waiting: null, pushManager,
    update: () => Promise.resolve(), showNotification: () => Promise.resolve(),
  };
  return Object.assign(new EventTarget(), {
    controller: { state: "activated", postMessage: () => undefined },
    ready: Promise.resolve(registration),
    register: () => Promise.resolve(registration),
    getRegistration: () => Promise.resolve(registration),
    getRegistrations: () => Promise.resolve([registration]),
    startMessages: () => undefined,
  });
}

function defineOwn(target: object, key: string, value: unknown): () => void {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  return () => {
    if (previous !== undefined) Object.defineProperty(target, key, previous);
    else Reflect.deleteProperty(target, key);
  };
}

function standaloneAwareMatchMedia(standalone: boolean): (query: string) => unknown {
  const original = window.matchMedia.bind(window);
  return (query: string) => {
    if (!query.includes("display-mode")) return original(query);
    return Object.assign(new EventTarget(), {
      matches: standalone && query.includes("standalone"), media: query, onchange: null,
      addListener: () => undefined, removeListener: () => undefined,
    });
  };
}

/** 按对象字面量的键名挂全局替身（全局名写成键名，跟产品代码里一样是标识符）。 */
function stubGlobals(stubs: Readonly<Record<string, unknown>>): void {
  for (const [name, value] of Object.entries(stubs)) vi.stubGlobal(name, value);
}

function stubNotificationGlobals(state: PushState, requestPermission: () => Promise<NotificationPermission>): void {
  const notificationStub = Object.defineProperties(function NotificationStub(): void {
    state.log.push("NotificationStub.construct");
  }, {
    permission: { configurable: true, get: () => state.permission },
    requestPermission: { configurable: true, value: requestPermission },
  });
  const pushManagerStub = function PushManagerStub(): void {
    state.log.push("PushManagerStub.construct");
  };
  stubGlobals({ Notification: notificationStub, PushManager: pushManagerStub });
}

export function installFakePushEnvironment(options: {
  readonly device: DeviceKind;
  readonly permission: NotificationPermission;
}): FakePushEnvironment {
  const state: PushState = { permission: options.permission, current: null, created: 0, log: [] };
  const requestPermission = vi.fn<() => Promise<NotificationPermission>>(() => {
    state.log.push("Notification.requestPermission");
    state.permission = "granted";
    return Promise.resolve(state.permission);
  });
  stubNotificationGlobals(state, requestPermission);
  const pushManager = createPushManager(state);
  const serviceWorker = createServiceWorkerContainer(pushManager);
  const setAppBadge = vi.fn<(count?: number) => Promise<void>>(() => Promise.resolve());
  const clearAppBadge = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const env = deviceEnvironmentFor(options.device);
  const standalone = options.device === "iphone_standalone";
  const restorers = [
    defineOwn(navigator, "serviceWorker", serviceWorker),
    defineOwn(navigator, "setAppBadge", setAppBadge),
    defineOwn(navigator, "clearAppBadge", clearAppBadge),
    defineOwn(navigator, "userAgent", env.userAgent),
    defineOwn(navigator, "platform", env.platform),
    defineOwn(navigator, "maxTouchPoints", env.maxTouchPoints),
    defineOwn(navigator, "standalone", standalone),
    defineOwn(window, "matchMedia", standaloneAwareMatchMedia(standalone)),
  ];
  return {
    log: state.log, requestPermission, getSubscription: pushManager.getSubscription, subscribe: pushManager.subscribe,
    setAppBadge, clearAppBadge,
    currentSubscription: () => state.current,
    postFromServiceWorker: (data) => { serviceWorker.dispatchEvent(new MessageEvent("message", { data })); },
    restore: () => {
      for (const undo of restorers.reverse()) undo();
      vi.unstubAllGlobals();
    },
  };
}

/** pushManager.subscribe 最后一次收到的公钥字节。 */
export function lastKeyPassedToSubscribe(env: FakePushEnvironment): readonly number[] | null {
  const lastCall = env.subscribe.mock.calls.at(-1);
  if (lastCall === undefined) return null;
  const [options] = lastCall;
  const raw: unknown = typeof options === "object" && options !== null ? Reflect.get(options, "applicationServerKey") : undefined;
  return toKeyBytes(raw);
}

