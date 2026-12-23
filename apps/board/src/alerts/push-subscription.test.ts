import {
  ALLOWED_PUSH_ENDPOINT_HOSTS, DEFAULT_VAPID_SUBJECT, GetPushConfigOutputSchema, SubscribePushInputSchema, type SubscribePushInput,
} from "@orca-board/contract";
import { expect, it, onTestFinished, vi } from "vitest";
import { createFakePushManager, lastSubscribeKey } from "../testing/board-alerts/board-alerts-browser-test-fixture.ts";
import {
  VAPID_KEY_NEW, VAPID_KEY_OLD, bytesOf, encodeBase64Url, vapidKeyBytes,
} from "../testing/board-alerts/board-alerts-data-test-fixture.ts";
import {
  reconcilePushSubscription, requestPushPermissionAndSubscribe, urlBase64ToUint8Array, type PushPermissionState,
} from "./push-subscription.ts";

const ROTATED_KEY = encodeBase64Url(bytesOf(65, (i) => (i === 0 ? 4 : i * 13 + 5)));

/** 假推送管理器加一个只记登记内容的后台；`log` 是全部动作的先后。浏览器的权限接口也换成探针：打开核对时谁都不许去弹框。 */
function createDeps(params: { readonly grant?: PushPermissionState; readonly existingKey?: string; readonly backendKey?: string } = {}) {
  const log: string[] = [];
  const registered: SubscribePushInput[] = [];
  const push = createFakePushManager(log, params.existingKey ?? null);
  const requestPermission = (): Promise<PushPermissionState> => {
    log.push("requestPermission");
    return Promise.resolve(params.grant ?? "granted");
  };
  vi.stubGlobal("Notification", { permission: "default", requestPermission });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const deps = {
    pushManager: push.pushManager, clientKind: "mobile" as const, requestPermission,
    getPushConfig: () => {
      log.push("getPushConfig");
      return Promise.resolve(GetPushConfigOutputSchema.parse({
        vapidPublicKey: params.backendKey ?? VAPID_KEY_NEW, subject: DEFAULT_VAPID_SUBJECT, allowedEndpointHosts: [...ALLOWED_PUSH_ENDPOINT_HOSTS],
      }));
    },
    subscribePush: (input: SubscribePushInput) => {
      log.push("subscribePush");
      registered.push(SubscribePushInputSchema.parse(input));
      return Promise.resolve();
    },
  };
  /** 浏览器里现在这份订阅该登记成什么样。 */
  const currentRegistration = () => {
    const current = push.currentSubscription();
    return { endpoint: current?.endpoint, keys: current?.toJSON().keys, clientKind: "mobile" };
  };
  return { deps, push, log, registered, currentRegistration };
}

it("公钥解码认 base64url 的 - 与 _，不需要补 =", () => {
  expect([...urlBase64ToUint8Array("-_8")]).toEqual([251, 255]);
  expect([...urlBase64ToUint8Array("AQID")]).toEqual([1, 2, 3]);
  expect([...urlBase64ToUint8Array(VAPID_KEY_NEW)]).toEqual(vapidKeyBytes(VAPID_KEY_NEW));
});

it("点按申请：权限申请在函数同步阶段第一步发起，早于取公钥和任何微任务", async () => {
  const { deps, log } = createDeps();

  const pending = requestPushPermissionAndSubscribe(deps);

  expect(log).toEqual(["requestPermission"]);
  await expect(pending).resolves.toMatchObject({ status: "subscribed" });
  expect(log.indexOf("getPushConfig")).toBeGreaterThan(0);
});

it("点按申请：同意后按后台公钥订阅（userVisibleOnly），再把订阅登记到后台", async () => {
  const { deps, push, registered, currentRegistration } = createDeps();

  await requestPushPermissionAndSubscribe(deps);

  expect(push.subscribeOptions).toHaveLength(1);
  expect(push.subscribeOptions[0]?.userVisibleOnly).toBe(true);
  expect(push.subscribeOptions[0]?.applicationServerKey).toBeInstanceOf(Uint8Array);
  expect(lastSubscribeKey(push)).toEqual(vapidKeyBytes(VAPID_KEY_NEW));
  expect(registered).toEqual([currentRegistration()]);
});

it.each(["denied", "default"] as const)("点按申请：权限结果为 %s 时直接返回该状态，不订阅也不登记", async (grant) => {
  const { deps, push, registered } = createDeps({ grant });

  await expect(requestPushPermissionAndSubscribe(deps)).resolves.toMatchObject({ status: grant });

  expect(push.subscribeOptions).toEqual([]);
  expect(registered).toEqual([]);
});

it.each([
  { label: "环境不支持推送", permission: "default", requiresHomeScreenGuide: false, supported: false, status: "unsupported" },
  { label: "iPhone 没加到主屏幕（Safari 里没有 PushManager）", permission: "default", requiresHomeScreenGuide: true, supported: false, status: "needs_home_screen" },
  { label: "还没给过权限", permission: "default", requiresHomeScreenGuide: false, supported: true, status: "default" },
  { label: "权限被拒", permission: "denied", requiresHomeScreenGuide: false, supported: true, status: "denied" },
] as const)("打开核对：$label 时只回报 $status，绝不自动弹权限框，不订阅也不登记", async ({ permission, requiresHomeScreenGuide, supported, status }) => {
  const { deps, push, log, registered } = createDeps();

  const result = await reconcilePushSubscription({
    ...deps, permission, requiresHomeScreenGuide, pushManager: supported ? deps.pushManager : null,
  });

  expect(result).toMatchObject({ status });
  expect(log).not.toContain("requestPermission");
  expect(push.subscribeOptions).toEqual([]);
  expect(registered).toEqual([]);
});

const GRANTED = { permission: "granted", requiresHomeScreenGuide: false } as const;

it("打开核对：已授权且本地订阅公钥与后台一致时复用旧订阅，只确保后台登记", async () => {
  const { deps, push, log, registered, currentRegistration } = createDeps({ existingKey: VAPID_KEY_NEW });
  const before = push.currentSubscription();

  await expect(reconcilePushSubscription({ ...deps, ...GRANTED })).resolves.toMatchObject({ status: "subscribed" });

  expect(push.currentSubscription()).toBe(before);
  expect(registered).toEqual([currentRegistration()]);
  expect(log).not.toContain("requestPermission");
});

it("打开核对：已授权但本地没有订阅时按后台公钥新订并登记", async () => {
  const { deps, push, log, registered, currentRegistration } = createDeps();

  await expect(reconcilePushSubscription({ ...deps, ...GRANTED })).resolves.toMatchObject({ status: "subscribed" });

  expect(lastSubscribeKey(push)).toEqual(vapidKeyBytes(VAPID_KEY_NEW));
  expect(registered).toEqual([currentRegistration()]);
  expect(log).not.toContain("requestPermission");
});

it.each([
  { label: "本地公钥和后台不一致", existingKey: VAPID_KEY_OLD, rotatedKey: undefined, expectedKey: VAPID_KEY_NEW },
  { label: "换钥事件带来新公钥、后台接口还回旧值", existingKey: VAPID_KEY_NEW, rotatedKey: ROTATED_KEY, expectedKey: ROTATED_KEY },
])("$label：先退订旧的，再按新公钥重订，只登记新订阅", async ({ existingKey, rotatedKey, expectedKey }) => {
  const { deps, push, log, registered, currentRegistration } = createDeps({ existingKey });
  const oldEndpoint = push.currentSubscription()?.endpoint;

  const result = await reconcilePushSubscription({
    ...deps, ...GRANTED, ...(rotatedKey === undefined ? {} : { forcedVapidPublicKey: rotatedKey }),
  });

  expect(result).toMatchObject({ status: "subscribed" });
  const unsubscribedAt = log.indexOf(`unsubscribe:${oldEndpoint ?? ""}`);
  expect(unsubscribedAt).toBeGreaterThanOrEqual(0);
  expect(unsubscribedAt).toBeLessThan(log.lastIndexOf("subscribe"));
  expect(lastSubscribeKey(push)).toEqual(vapidKeyBytes(expectedKey));
  expect(push.currentSubscription()?.endpoint).not.toBe(oldEndpoint);
  expect(registered).toEqual([currentRegistration()]);
});
