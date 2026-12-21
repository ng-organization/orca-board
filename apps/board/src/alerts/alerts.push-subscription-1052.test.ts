import {
  ALLOWED_PUSH_ENDPOINT_HOSTS, DEFAULT_VAPID_SUBJECT, GetPushConfigOutputSchema, SubscribePushInputSchema,
  SubscribePushOutputSchema, type SubscribePushInput,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";

// 验收 #1052 标准 2（点按同步申请权限）与标准 3（每次打开核对权限、公钥与换钥重订）。
// 被测模块 apps/board/src/alerts/push-subscription.ts，约定导出（测试只按这些名字黑盒调用）：
//   urlBase64ToUint8Array(base64url: string): Uint8Array
//   requestPushPermissionAndSubscribe(deps: {
//     requestPermission(): Promise<"granted" | "denied" | "default">;     // 页面里接 Notification.requestPermission
//     getPushConfig(): Promise<GetPushConfigOutput>;                       // alerts.getPushConfig
//     pushManager: PushManager;                                            // 浏览器原生 PushManager（测试给的是实现了原生接口的替身）
//     subscribePush(input: SubscribePushInput): Promise<unknown>;          // alerts.subscribePush
//     clientKind: "mobile" | "desktop";
//   }): Promise<{ status: "subscribed" | "denied" | "default" }>
//   reconcilePushSubscription(deps: {
//     permission: "granted" | "denied" | "default";                       // 页面里接 Notification.permission
//     requiresHomeScreenGuide: boolean;                                    // 照 pairing/exchange/device-environment.ts
//     pushManager: PushManager | null;                                     // null = 当前环境不支持推送
//     getPushConfig; subscribePush; clientKind;                            // 同上
//     forcedVapidPublicKey?: string;                                       // SSE vapid_rotated 带来的新公钥，优先于 getPushConfig
//   }): Promise<{ status: "subscribed" | "denied" | "default" | "unsupported" | "needs_home_screen" }>
// reconcile 绝不调 requestPermission：测试既传入探针，也替换浏览器全局的权限接口一起盯着。
// pushManager 替身照浏览器行为：已有订阅的公钥和这次 subscribe 的公钥不同时，必须先 unsubscribe，否则 subscribe 会拒绝。

type AlertPermission = "granted" | "denied" | "default";

const loadSubscription = () => import("./push-subscription.ts");

afterEach(() => {
  vi.unstubAllGlobals();
});

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function makeKeyBytes(seed: number, length = 65): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (seed * 53 + i * 29 + 4) % 256;
  return bytes;
}

function bytesOf(key: BufferSource | string | null | undefined): number[] | null {
  if (key === null || key === undefined || typeof key === "string") return null;
  if (key instanceof ArrayBuffer) return [...new Uint8Array(key)];
  return [...new Uint8Array(key.buffer, key.byteOffset, key.byteLength)];
}

const OLD_KEY = makeKeyBytes(1);
const NEW_KEY = makeKeyBytes(2);
const ROTATED_KEY = makeKeyBytes(3);
const OLD_ENDPOINT = "https://web.push.apple.com/QOldDeviceToken01";

class FakePushSubscription implements PushSubscription {
  readonly endpoint: string;
  readonly expirationTime: EpochTimeStamp | null = null;
  readonly options: PushSubscriptionOptions;
  private readonly p256dh: Uint8Array<ArrayBuffer>;
  private readonly auth: Uint8Array<ArrayBuffer>;
  private readonly onUnsubscribe: (subscription: FakePushSubscription) => void;

  constructor(endpoint: string, serverKey: Uint8Array<ArrayBuffer>, onUnsubscribe: (subscription: FakePushSubscription) => void) {
    this.endpoint = endpoint;
    this.options = { applicationServerKey: serverKey.slice().buffer, userVisibleOnly: true };
    this.p256dh = makeKeyBytes(endpoint.length + 11);
    this.auth = makeKeyBytes(endpoint.length + 13, 16);
    this.onUnsubscribe = onUnsubscribe;
  }

  getKey(name: PushEncryptionKeyName): ArrayBuffer | null {
    return (name === "p256dh" ? this.p256dh : this.auth).slice().buffer;
  }

  toJSON(): PushSubscriptionJSON {
    return { endpoint: this.endpoint, expirationTime: null, keys: { p256dh: toBase64Url(this.p256dh), auth: toBase64Url(this.auth) } };
  }

  unsubscribe(): Promise<boolean> {
    this.onUnsubscribe(this);
    return Promise.resolve(true);
  }
}

class FakePushManager implements PushManager {
  current: FakePushSubscription | null = null;
  readonly subscribeOptions: PushSubscriptionOptionsInit[] = [];
  private readonly order: string[];
  private created = 0;

  constructor(order: string[], existingKey: Uint8Array<ArrayBuffer> | null) {
    this.order = order;
    if (existingKey !== null) this.current = this.makeSubscription(OLD_ENDPOINT, existingKey);
  }

  getSubscription(): Promise<PushSubscription | null> {
    this.order.push("getSubscription");
    return Promise.resolve(this.current);
  }

  permissionState(): Promise<PermissionState> {
    return Promise.resolve("granted");
  }

  subscribe(options?: PushSubscriptionOptionsInit): Promise<PushSubscription> {
    this.order.push("subscribe");
    this.subscribeOptions.push(options ?? {});
    const requested = bytesOf(options?.applicationServerKey);
    if (requested === null) return Promise.reject(new DOMException("applicationServerKey required", "InvalidAccessError"));
    if (this.current !== null) {
      const sameKey = JSON.stringify(bytesOf(this.current.options.applicationServerKey)) === JSON.stringify(requested);
      return sameKey ? Promise.resolve(this.current) : Promise.reject(new DOMException("key mismatch", "InvalidStateError"));
    }
    this.created += 1;
    this.current = this.makeSubscription(`https://web.push.apple.com/QNewDeviceToken0${String(this.created)}`, new Uint8Array(requested));
    return Promise.resolve(this.current);
  }

  private makeSubscription(endpoint: string, key: Uint8Array<ArrayBuffer>): FakePushSubscription {
    return new FakePushSubscription(endpoint, key, (subscription) => {
      this.order.push(`unsubscribe:${subscription.endpoint}`);
      if (this.current === subscription) this.current = null;
    });
  }
}

function createFakes(params: { readonly grant?: AlertPermission; readonly existingKey: Uint8Array<ArrayBuffer> | null; readonly backendKey: Uint8Array }) {
  const order: string[] = [];
  const pushManager = new FakePushManager(order, params.existingKey);
  const requestPermission = vi.fn(() => { order.push("requestPermission"); return Promise.resolve<AlertPermission>(params.grant ?? "granted"); });
  const getPushConfig = vi.fn(() => {
    order.push("getPushConfig");
    return Promise.resolve(GetPushConfigOutputSchema.parse({
      vapidPublicKey: toBase64Url(params.backendKey), subject: DEFAULT_VAPID_SUBJECT, allowedEndpointHosts: [...ALLOWED_PUSH_ENDPOINT_HOSTS],
    }));
  });
  const subscribePush = vi.fn((input: SubscribePushInput) => {
    order.push(`subscribePush:${input.endpoint}`);
    return Promise.resolve(SubscribePushOutputSchema.parse({
      deviceId: "dev:iphone0001", subscribedAt: "2026-12-20T08:00:00.000Z", vapidPublicKey: toBase64Url(params.backendKey),
    }));
  });
  return { order, pushManager, requestPermission, getPushConfig, subscribePush, clientKind: "mobile" as const };
}

function stubGlobalPermission(permission: AlertPermission) {
  const globalRequest = vi.fn(() => Promise.resolve<AlertPermission>("granted"));
  vi.stubGlobal("Notification", { permission, requestPermission: globalRequest });
  return globalRequest;
}

function lastSubscribeKey(manager: FakePushManager): number[] | null {
  return bytesOf(manager.subscribeOptions.at(-1)?.applicationServerKey);
}

it("AC2 公钥解码：urlBase64ToUint8Array 认 base64url 的 - 与 _ 且不需要补 =", async () => {
  const { urlBase64ToUint8Array } = await loadSubscription();

  expect([...urlBase64ToUint8Array("-_8")]).toEqual([251, 255]);
  expect([...urlBase64ToUint8Array("AQID")]).toEqual([1, 2, 3]);
  const decoded = urlBase64ToUint8Array(toBase64Url(NEW_KEY));
  expect(decoded).toBeInstanceOf(Uint8Array);
  expect([...decoded]).toEqual([...NEW_KEY]);
});

it("AC2 点按申请：权限申请在函数同步阶段第一步发起，早于 getPushConfig 和任何微任务", async () => {
  const { requestPushPermissionAndSubscribe } = await loadSubscription();
  const fake = createFakes({ existingKey: null, backendKey: NEW_KEY });
  let microtaskRan = false;
  const microtask = Promise.resolve().then(() => { microtaskRan = true; fake.order.push("microtask"); });

  const pending = requestPushPermissionAndSubscribe(fake);
  const syncOrder = [...fake.order];

  expect(microtaskRan).toBe(false);
  expect(syncOrder[0]).toBe("requestPermission");
  expect(syncOrder).not.toContain("getPushConfig");
  await microtask;
  await expect(pending).resolves.toMatchObject({ status: "subscribed" });
  expect(fake.order.indexOf("requestPermission")).toBeLessThan(fake.order.indexOf("microtask"));
  expect(fake.order.indexOf("requestPermission")).toBeLessThan(fake.order.indexOf("getPushConfig"));
});

it("AC2 点按申请：同意后按后端 VAPID 公钥订阅（userVisibleOnly），再把订阅登记到后端", async () => {
  const { requestPushPermissionAndSubscribe } = await loadSubscription();
  const fake = createFakes({ existingKey: null, backendKey: NEW_KEY });

  await requestPushPermissionAndSubscribe(fake);

  expect(fake.pushManager.subscribeOptions).toHaveLength(1);
  expect(fake.pushManager.subscribeOptions[0]?.userVisibleOnly).toBe(true);
  expect(fake.pushManager.subscribeOptions[0]?.applicationServerKey).toBeInstanceOf(Uint8Array);
  expect(lastSubscribeKey(fake.pushManager)).toEqual([...NEW_KEY]);
  expect(fake.subscribePush).toHaveBeenCalledTimes(1);
  const input = SubscribePushInputSchema.parse(fake.subscribePush.mock.calls[0]?.[0]);
  expect(input).toEqual({ endpoint: fake.pushManager.current?.endpoint, keys: fake.pushManager.current?.toJSON().keys, clientKind: "mobile" });
});

it.each(["denied", "default"] as const)("AC2 点按申请：权限结果为 %s 时直接返回该状态，不订阅也不登记", async (grant) => {
  const { requestPushPermissionAndSubscribe } = await loadSubscription();
  const fake = createFakes({ grant, existingKey: null, backendKey: NEW_KEY });

  await expect(requestPushPermissionAndSubscribe(fake)).resolves.toMatchObject({ status: grant });

  expect(fake.pushManager.subscribeOptions).toHaveLength(0);
  expect(fake.subscribePush).not.toHaveBeenCalled();
});

it("AC3 打开核对：环境不支持推送时返回 unsupported，不弹框、不订阅", async () => {
  const { reconcilePushSubscription } = await loadSubscription();
  const fake = createFakes({ existingKey: null, backendKey: NEW_KEY });
  const globalRequest = stubGlobalPermission("default");

  const result = await reconcilePushSubscription({ ...fake, permission: "default", requiresHomeScreenGuide: false, pushManager: null });

  expect(result).toMatchObject({ status: "unsupported" });
  expect(fake.requestPermission).not.toHaveBeenCalled();
  expect(globalRequest).not.toHaveBeenCalled();
  expect(fake.subscribePush).not.toHaveBeenCalled();
});

it("AC3 打开核对：iPhone 没加到主屏幕（Safari 里没有 PushManager）时返回 needs_home_screen，不抛错", async () => {
  const { reconcilePushSubscription } = await loadSubscription();
  const fake = createFakes({ existingKey: null, backendKey: NEW_KEY });
  const globalRequest = stubGlobalPermission("default");

  const result = await reconcilePushSubscription({ ...fake, permission: "default", requiresHomeScreenGuide: true, pushManager: null });

  expect(result).toMatchObject({ status: "needs_home_screen" });
  expect(fake.requestPermission).not.toHaveBeenCalled();
  expect(globalRequest).not.toHaveBeenCalled();
  expect(fake.subscribePush).not.toHaveBeenCalled();
});

it.each(["default", "denied"] as const)("AC3 打开核对：权限为 %s 时只回报状态，绝不自动弹权限框", async (permission) => {
  const { reconcilePushSubscription } = await loadSubscription();
  const fake = createFakes({ existingKey: null, backendKey: NEW_KEY });
  const globalRequest = stubGlobalPermission(permission);

  const result = await reconcilePushSubscription({ ...fake, permission, requiresHomeScreenGuide: false });

  expect(result).toMatchObject({ status: permission });
  expect(fake.requestPermission).not.toHaveBeenCalled();
  expect(globalRequest).not.toHaveBeenCalled();
  expect(fake.pushManager.subscribeOptions).toHaveLength(0);
  expect(fake.subscribePush).not.toHaveBeenCalled();
});

it("AC3 打开核对：已授权且本地订阅公钥与后端一致时直接复用，只确保后端登记", async () => {
  const { reconcilePushSubscription } = await loadSubscription();
  const fake = createFakes({ existingKey: NEW_KEY, backendKey: NEW_KEY });
  stubGlobalPermission("granted");

  const result = await reconcilePushSubscription({ ...fake, permission: "granted", requiresHomeScreenGuide: false });

  expect(result).toMatchObject({ status: "subscribed" });
  expect(fake.order.some((step) => step.startsWith("unsubscribe:"))).toBe(false);
  expect(fake.pushManager.current?.endpoint).toBe(OLD_ENDPOINT);
  expect(fake.subscribePush).toHaveBeenCalledTimes(1);
  expect(fake.subscribePush.mock.calls[0]?.[0]).toMatchObject({ endpoint: OLD_ENDPOINT, keys: fake.pushManager.current?.toJSON().keys });
  expect(fake.requestPermission).not.toHaveBeenCalled();
});

it("AC3 打开核对：本地订阅公钥和后端 vapidPublicKey 不一致时先退订旧的，再按新公钥重订并重新登记", async () => {
  const { reconcilePushSubscription } = await loadSubscription();
  const fake = createFakes({ existingKey: OLD_KEY, backendKey: NEW_KEY });
  stubGlobalPermission("granted");

  const result = await reconcilePushSubscription({ ...fake, permission: "granted", requiresHomeScreenGuide: false });

  expect(result).toMatchObject({ status: "subscribed" });
  const unsubscribeAt = fake.order.indexOf(`unsubscribe:${OLD_ENDPOINT}`);
  expect(unsubscribeAt).toBeGreaterThanOrEqual(0);
  expect(unsubscribeAt).toBeLessThan(fake.order.lastIndexOf("subscribe"));
  expect(lastSubscribeKey(fake.pushManager)).toEqual([...NEW_KEY]);
  const newEndpoint = fake.pushManager.current?.endpoint;
  expect(newEndpoint).not.toBe(OLD_ENDPOINT);
  expect(fake.subscribePush.mock.calls.map(([input]) => input.endpoint)).toEqual([newEndpoint]);
  expect(SubscribePushInputSchema.safeParse(fake.subscribePush.mock.calls[0]?.[0]).success).toBe(true);
});

it("AC3 打开核对：已授权但本地没有订阅时按后端公钥新订并登记", async () => {
  const { reconcilePushSubscription } = await loadSubscription();
  const fake = createFakes({ existingKey: null, backendKey: NEW_KEY });
  stubGlobalPermission("granted");

  await expect(reconcilePushSubscription({ ...fake, permission: "granted", requiresHomeScreenGuide: false }))
    .resolves.toMatchObject({ status: "subscribed" });

  expect(lastSubscribeKey(fake.pushManager)).toEqual([...NEW_KEY]);
  expect(fake.subscribePush).toHaveBeenCalledTimes(1);
  expect(fake.requestPermission).not.toHaveBeenCalled();
});

it("AC3 换钥：收到 vapid_rotated 带来的新公钥时，以它为准先退订再重订，哪怕 getPushConfig 还是旧值", async () => {
  const { reconcilePushSubscription } = await loadSubscription();
  const fake = createFakes({ existingKey: NEW_KEY, backendKey: NEW_KEY });
  stubGlobalPermission("granted");

  const result = await reconcilePushSubscription({
    ...fake, permission: "granted", requiresHomeScreenGuide: false, forcedVapidPublicKey: toBase64Url(ROTATED_KEY),
  });

  expect(result).toMatchObject({ status: "subscribed" });
  expect(fake.order.indexOf(`unsubscribe:${OLD_ENDPOINT}`)).toBeLessThan(fake.order.lastIndexOf("subscribe"));
  expect(fake.order).toContain(`unsubscribe:${OLD_ENDPOINT}`);
  expect(lastSubscribeKey(fake.pushManager)).toEqual([...ROTATED_KEY]);
  expect(fake.subscribePush.mock.calls.map(([input]) => input.endpoint)).toEqual([fake.pushManager.current?.endpoint]);
});
