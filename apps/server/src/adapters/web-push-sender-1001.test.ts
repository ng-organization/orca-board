// #1001 验收测试（标准 3）：发送器发送前防 SSRF、禁重定向、退避重试带过期时间、回执落库与告警。
//
// 被测模块 apps/server/src/adapters/web-push-sender.ts 在工人动手前还不存在，按拼接出来的路径在运行时加载。
// 约定的导出与入参（照此实现，测试一字不改应全绿）：
//   createWebPushSender(options) → { send(job), deliver(job) }
//     options = {
//       fetch: (url: string, init: RequestInit) => Promise<Response>;  // 测试注入的假 fetch，绝不发真实请求
//       vapid: { publicKey: string; privateKey: string; subject: string };  // 同一对象里也以 vapidKeys 名字传一份
//       now?: () => number;                     // 毫秒时间戳；测试开着 vi.useFakeTimers，实现直接用 Date.now() 也一样
//       sleep?: (ms: number) => Promise<void>;  // 退避等待；不用它时请用全局 setTimeout（假时钟会推进它）
//       store?: Pick<StoragePort, "recordPushDeliveryReceipt">;  // deliver 写回执用，测试传真的内存 SQLite 存储
//       onDeliveryAlert?: (alert: { deviceId: string; reason: "expired" | "consecutive_failures"; consecutiveFailures: number }) => void;
//     }
//     过期时间（5 分钟）、连续失败阈值（3 次）都用默认值，测试不传。
//   job = { deviceId; endpoint; keys: { p256dh; auth }; payload: string }（同一对象里也带 subscription: { endpoint, keys }）
//   send(job) → Promise<{ status: "ok" | "expired" | "failed"; ... }>：只管加密、发送与重试，不写库；
//     非白名单 endpoint 判 failed 或直接拒绝都算拦下。
//   deliver(job)（也认 deliverAndRecord / sendAndRecord）→ 同上；每次结束经 store.recordPushDeliveryReceipt({ deviceId, endpoint, status, ... })
//     写一次回执；结果为 expired、或回执返回的 consecutiveFailures 达到 3 时调 onDeliveryAlert。
//   也认另一种拆法：createWebPushSender 只给 send，另导出 createPushDeliveryCoordinator({ sender, store, onDeliveryAlert }) → { deliver(job) }。
import { createECDH, generateKeyPairSync, randomBytes } from "node:crypto";
import { DeviceIdSchema, DeviceNameSchema } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createSqliteStore, type StoragePort } from "./sqlite-store.ts";

const SENDER_MODULE = ["./", "web-push-sender", ".ts"].join("");
const DELIVER_NAMES = ["deliver", "deliverAndRecord", "sendAndRecord"] as const;
const T0 = Date.parse("2026-12-20T10:00:00.000Z");
const FIVE_MINUTES = 5 * 60_000;
const DEVICE = DeviceIdSchema.parse("dev:push1001phone");
const APPLE = "https://web.push.apple.com/QGuYw2m0vB7xVqS1Lm9a";
const APPLE_NEW = "https://web.push.apple.com/QGuYw2m0vB7xVqS1Lm9z";
const FCM = "https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bH";

const vapidJwk = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" });
const VAPID = {
  publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(vapidJwk.x ?? "", "base64url"), Buffer.from(vapidJwk.y ?? "", "base64url")]).toString("base64url"),
  privateKey: vapidJwk.d ?? "",
  subject: "https://github.com/ng-technology-llc/orca-board",
};
const browserEcdh = createECDH("prime256v1");
const UA_KEYS = { p256dh: browserEcdh.generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url") };

const openStores: StoragePort[] = [];

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});

afterEach(() => {
  vi.useRealTimers();
  for (const store of openStores.splice(0)) store.close();
});

function storeWithSubscription(endpoint: string): StoragePort {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  openStores.push(store);
  store.savePairedDevice({ deviceId: DEVICE, tokenHash: "hash_push1001", name: DeviceNameSchema.parse("Push Phone"), pairedAt: "2026-12-20T09:00:00.000Z" });
  resubscribe(store, endpoint);
  return store;
}

function resubscribe(store: StoragePort, endpoint: string): void {
  store.upsertPushSubscription({ deviceId: DEVICE, endpoint, keys: UA_KEYS, vapidPublicKey: VAPID.publicKey, clientKind: "mobile", nowIso: new Date().toISOString() });
}

function jobFor(endpoint: string): Record<string, unknown> {
  return { deviceId: DEVICE, endpoint, keys: UA_KEYS, subscription: { endpoint, keys: UA_KEYS }, payload: '{"title":"Claude · orca-board · 等你批准"}' };
}

type Reply = number | { readonly status: number; readonly headers: Record<string, string> } | "network-error" | (() => Response);

interface FetchCall {
  readonly url: string;
  readonly redirect: unknown;
  readonly at: number;
}

interface FakePush {
  script: Reply[];
  readonly calls: FetchCall[];
  readonly fetch: (input: unknown, init?: unknown) => Promise<Response>;
}

function respond(reply: Reply | undefined): Promise<Response> {
  if (reply === undefined || reply === "network-error") return Promise.reject(new TypeError("fetch failed"));
  if (typeof reply === "function") return Promise.resolve(reply());
  return Promise.resolve(new Response(null, typeof reply === "number" ? { status: reply } : reply));
}

/** 假推送服务：按脚本依次回复，脚本只剩最后一条时一直重复它；记下每次请求的地址、redirect 与假时钟时间。 */
function fakePush(...script: Reply[]): FakePush {
  const calls: FetchCall[] = [];
  const fake: FakePush = {
    script,
    calls,
    fetch: (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input instanceof Request ? input.url : "";
      const fromInit: unknown = typeof init === "object" && init !== null ? Reflect.get(init, "redirect") : undefined;
      calls.push({ url, redirect: fromInit ?? (input instanceof Request ? input.redirect : undefined), at: Date.now() });
      return respond(fake.script.length > 1 ? fake.script.shift() : fake.script[0]);
    },
  };
  return fake;
}

type LooseFn = (...args: unknown[]) => unknown;

function findMethod(target: unknown, names: readonly string[]): LooseFn | null {
  for (const name of names) {
    const fn: unknown = typeof target === "object" && target !== null ? Reflect.get(target, name) : undefined;
    if (typeof fn === "function") {
      return (...args) => {
        const out: unknown = Reflect.apply(fn, target, args);
        return out;
      };
    }
  }
  return null;
}

function mustMethod(target: unknown, names: readonly string[]): LooseFn {
  const fn = findMethod(target, names);
  if (fn === null) throw new Error(`找不到 ${names.join(" / ")}`);
  return fn;
}

interface Harness {
  readonly send: (job: unknown) => Promise<unknown>;
  readonly deliver: (job: unknown) => Promise<unknown>;
  readonly alerts: unknown[];
}

async function harness(fake: FakePush, store?: StoragePort): Promise<Harness> {
  const mod: unknown = await import(/* @vite-ignore */ SENDER_MODULE);
  const alerts: unknown[] = [];
  const shared = { store, onDeliveryAlert: (alert: unknown): void => { alerts.push(alert); } };
  // 注入的退避等待只把假时钟往前拨、立刻返回；实现若改用全局定时器，由 settle 推着假时钟走。
  const sleep = (ms: number): Promise<void> => {
    vi.setSystemTime(Date.now() + Math.max(0, ms));
    return Promise.resolve();
  };
  const sender: unknown = await mustMethod(mod, ["createWebPushSender"])({
    fetch: fake.fetch, vapid: VAPID, vapidKeys: VAPID, now: () => Date.now(), sleep, ...shared,
  });
  const resolveDeliver = async (): Promise<LooseFn> =>
    findMethod(sender, DELIVER_NAMES) ??
    mustMethod(await mustMethod(mod, ["createPushDeliveryCoordinator"])({ sender, ...shared }), DELIVER_NAMES);
  const send = mustMethod(sender, ["send"]);
  return {
    send: (job) => Promise.resolve().then(() => send(job)),
    deliver: async (job) => (await resolveDeliver())(job),
    alerts,
  };
}

type Settled = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: unknown };

/** 推着假时钟走，直到这次发送结束（退避等待全部由假时钟推进，不真等）。 */
async function settle(work: Promise<unknown>): Promise<unknown> {
  const state = { done: false };
  const tracked = work.then(
    (value: unknown): Settled => {
      state.done = true;
      return { ok: true, value };
    },
    (error: unknown): Settled => {
      state.done = true;
      return { ok: false, error };
    },
  );
  for (let step = 0; step < 2000 && !state.done; step += 1) await vi.advanceTimersToNextTimerAsync();
  const outcome = await tracked;
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

const ResultShape = z.object({ status: z.enum(["ok", "expired", "failed"]) });
const statusOf = (raw: unknown): string => ResultShape.parse(raw).status;
const gaps = (calls: readonly FetchCall[]): number[] => calls.slice(1).map((call, i) => call.at - (calls[i]?.at ?? call.at));
const AlertShape = z.object({ reason: z.string() });

it.each([
  "https://attacker.example.net/wpush/1",
  "http://fcm.googleapis.com/fcm/send/abc",
  "https://127.0.0.1:8443/push",
  "https://web.push.apple.com.attacker.net/x",
])("标准3：非白名单 endpoint %s 在发送前被拦下，假 fetch 一次都不调", async (endpoint) => {
  const fake = fakePush(201);
  const sender = await harness(fake);
  const outcome = await settle(sender.send(jobFor(endpoint))).then(statusOf, (error: unknown) =>
    `rejected: ${error instanceof Error ? error.message : typeof error}`,
  );
  expect(outcome).toMatch(/^(?:failed$|rejected: )/u);
  expect(fake.calls).toHaveLength(0);
});

it.each([301, 302, 307, 308])("标准3：fetch 带 redirect: \"manual\"，收到 %i 直接判 failed、只发一次、不跟随", async (status) => {
  const fake = fakePush({ status, headers: { location: "https://attacker.example.net/steal" } });
  const sender = await harness(fake);
  expect(statusOf(await settle(sender.send(jobFor(APPLE))))).toBe("failed");
  expect(fake.calls).toEqual([expect.objectContaining({ url: APPLE, redirect: "manual" })]);
});

it.each([200, 201])("标准3：deliver 收到 %i 判 ok、只发一次，并把连续失败清零", async (status) => {
  const store = storeWithSubscription(APPLE);
  const fake = fakePush(400);
  const sender = await harness(fake, store);
  await settle(sender.deliver(jobFor(APPLE)));
  await settle(sender.deliver(jobFor(APPLE)));
  expect(store.getPushSubscription(DEVICE)?.consecutiveFailures).toBe(2);

  fake.script = [status];
  const sentBefore = fake.calls.length;
  expect(statusOf(await settle(sender.deliver(jobFor(APPLE))))).toBe("ok");
  expect(fake.calls.length - sentBefore).toBe(1);
  expect(store.getPushSubscription(DEVICE)).toMatchObject({ lastPushStatus: "ok", consecutiveFailures: 0 });
});

it.each([404, 410])("标准3：deliver 收到 %i 判 expired、不重试，立刻发 expired 告警", async (status) => {
  const store = storeWithSubscription(APPLE);
  const fake = fakePush(status);
  const sender = await harness(fake, store);
  expect(statusOf(await settle(sender.deliver(jobFor(APPLE))))).toBe("expired");
  expect(fake.calls).toHaveLength(1);
  expect(sender.alerts).toContainEqual(expect.objectContaining({ deviceId: DEVICE, reason: "expired" }));
  expect(store.getPushSubscription(DEVICE)?.lastPushStatus).toBe("expired");
});

it("标准3：429 带 Retry-After 时至少等够 Retry-After 秒再重试，随后 201 判 ok", async () => {
  const fake = fakePush({ status: 429, headers: { "retry-after": "7" } }, 201);
  const sender = await harness(fake);
  expect(statusOf(await settle(sender.send(jobFor(APPLE))))).toBe("ok");
  expect(fake.calls).toHaveLength(2);
  expect(gaps(fake.calls)[0]).toBeGreaterThanOrEqual(7000);
});

it("标准3：503 与网络错误按退避重试直到成功，每次 fetch 都带 redirect: \"manual\"", async () => {
  const fake = fakePush(503, "network-error", 503, 201);
  const sender = await harness(fake);
  expect(statusOf(await settle(sender.send(jobFor(FCM))))).toBe("ok");
  expect(fake.calls.map((call) => [call.url, call.redirect])).toEqual(Array.from({ length: 4 }, () => [FCM, "manual"]));
  expect(gaps(fake.calls).every((gap) => gap > 0)).toBe(true);
});

it("标准3：一直 503 时在默认 5 分钟过期时间内停止重试并判 failed，之后不再发", async () => {
  const fake = fakePush(503);
  const sender = await harness(fake);
  expect(statusOf(await settle(sender.send(jobFor(APPLE))))).toBe("failed");
  expect(fake.calls.length).toBeGreaterThan(1);
  expect(Math.max(...fake.calls.map((call) => call.at)) - T0).toBeLessThanOrEqual(FIVE_MINUTES);
  expect(Date.now() - T0).toBeLessThanOrEqual(FIVE_MINUTES);

  const attempts = fake.calls.length;
  await vi.advanceTimersByTimeAsync(6 * FIVE_MINUTES);
  expect(fake.calls).toHaveLength(attempts);
});

it("标准3：deliver 连续失败到第 3 次时发 consecutive_failures 告警（consecutiveFailures 为 3）", async () => {
  const store = storeWithSubscription(APPLE);
  const sender = await harness(fakePush(400), store);
  const reasons = (): string[] => sender.alerts.map((alert) => AlertShape.parse(alert).reason);
  await settle(sender.deliver(jobFor(APPLE)));
  await settle(sender.deliver(jobFor(APPLE)));
  expect(reasons()).not.toContain("consecutive_failures");

  expect(statusOf(await settle(sender.deliver(jobFor(APPLE))))).toBe("failed");
  expect(sender.alerts).toContainEqual(
    expect.objectContaining({ deviceId: DEVICE, reason: "consecutive_failures", consecutiveFailures: 3 }),
  );
});

it("标准3：每次写回执都带 endpoint；旧地址迟到的 410 不破坏已换上的新订阅", async () => {
  const store = storeWithSubscription(APPLE);
  const receipts = vi.spyOn(store, "recordPushDeliveryReceipt");
  const lateGone = (): Response => {
    resubscribe(store, APPLE_NEW);
    return new Response(null, { status: 410 });
  };
  const sender = await harness(fakePush(lateGone, 201), store);

  await settle(sender.deliver(jobFor(APPLE)));
  expect(store.getPushSubscription(DEVICE)).toMatchObject({ endpoint: APPLE_NEW, subscribed: true, keys: UA_KEYS, lastPushStatus: null });

  expect(statusOf(await settle(sender.deliver(jobFor(APPLE_NEW))))).toBe("ok");
  expect(receipts.mock.calls.map(([input]) => [input.endpoint, input.status])).toEqual([
    [APPLE, "expired"],
    [APPLE_NEW, "ok"],
  ]);
  expect(store.getPushSubscription(DEVICE)).toMatchObject({ endpoint: APPLE_NEW, subscribed: true, lastPushStatus: "ok" });
});
