// 网页推送测试的共用夹具：钥匙、假推送服务、带订阅的 SQLite 存储。推送适配层和提醒服务的测试都用这一份。
//
//   const keys = createBrowserKeys();                              // 浏览器订阅里的 p256dh / auth
//   const browser = createBrowserKeyPair();                        // 同上，另带私钥，要解密收到的推送时用
//   const vapid = createVapidKeys();                               // 后台的 VAPID 钥匙对（带 subject）
//   const push = createFakePushService(429, "network-error", 201); // 按脚本依次回复，剩最后一条时一直重复它；至少写一条
//   createWebPushSender({ fetch: push.fetch, vapid });             // 接进被测代码；之后看 push.requests 里的真实请求
//   push.script(410);                                              // 中途换脚本，已记下的请求不清
//   const store = createSubscribedPushStore({ endpoint, keys });   // 内存库：设备已配对、已订阅
//   const db = createPushDatabase(); db.open();                    // 落盘的库：每次 open() 都先关掉上一次，等于重开
//
// 每次调用都给全新的对象，测试之间不共享状态；库和临时目录在当条测试结束时自动关掉、删掉（所以只能在测试里面调）。
// 请求时间取 Date.now()，配 vi.useFakeTimers 就是假时钟的时间。
import { createECDH, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_VAPID_SUBJECT, DeviceIdSchema, DeviceNameSchema, type DeviceId, type PushSubscriptionKeys } from "@orca-board/contract";
import { onTestFinished } from "vitest";
import type { StoredPushSubscription, UpsertPushSubscriptionInput } from "../adapters/sqlite-push-subscriptions.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import type { VapidKeys } from "../adapters/vapid-key-store.ts";
import type { PushFetchFn } from "../adapters/web-push-http.ts";

export const PUSH_DEVICE = DeviceIdSchema.parse("dev:pushfixture01");
export const PUSH_ENDPOINTS = {
  apple: "https://web.push.apple.com/QGuYw2m0vB7xVqS1Lm9a",
  appleRenewed: "https://web.push.apple.com/QGuYw2m0vB7xVqS1Lm9z",
  fcm: "https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bH",
  mozilla: "https://updates.push.services.mozilla.com/wpush/v2/gAAAAABk",
} as const;

export function createVapidKeys(): VapidKeys {
  const jwk = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x ?? "", "base64url"), Buffer.from(jwk.y ?? "", "base64url")]);
  return { publicKey: point.toString("base64url"), privateKey: jwk.d ?? "", subject: DEFAULT_VAPID_SUBJECT };
}

export interface BrowserKeyPair extends PushSubscriptionKeys {
  /** 32 字节 P-256 私钥，只留在测试里解密用；交给后台的订阅不带它。 */
  readonly privateKey: Buffer;
}

export function createBrowserKeyPair(): BrowserKeyPair {
  const ecdh = createECDH("prime256v1");
  const p256dh = ecdh.generateKeys().toString("base64url");
  return { p256dh, auth: randomBytes(16).toString("base64url"), privateKey: ecdh.getPrivateKey() };
}

export function createBrowserKeys(): PushSubscriptionKeys {
  const { p256dh, auth } = createBrowserKeyPair();
  return { p256dh, auth };
}

/** 状态码；带头的回复；连不上；抛 TimeoutError；一直挂着直到被掐断；或收到请求那一刻才算出状态码。 */
export type PushReply =
  | number
  | { readonly status: number; readonly headers: Readonly<Record<string, string>> }
  | "network-error"
  | "timeout-error"
  | "hang"
  | (() => number);

interface PushRequest {
  readonly url: string;
  readonly init: RequestInit;
  readonly atMs: number;
  /** 这个请求被 AbortSignal 掐断的时间；没被掐断为 null。 */
  abortedAtMs: number | null;
}

export interface FakePushService {
  readonly fetch: PushFetchFn;
  readonly requests: readonly PushRequest[];
  readonly script: (...replies: readonly PushReply[]) => void;
}

function hangUntilAborted(request: PushRequest): Promise<Response> {
  const signal = request.init.signal;
  if (signal === undefined || signal === null) return Promise.reject(new Error("push request has no AbortSignal"));
  const { promise, reject } = Promise.withResolvers<Response>();
  signal.addEventListener("abort", () => {
    request.abortedAtMs = Date.now();
    reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  }, { once: true });
  return promise;
}

function answer(reply: PushReply, request: PushRequest): Promise<Response> {
  if (reply === "hang") return hangUntilAborted(request);
  if (reply === "network-error") return Promise.reject(new TypeError("fetch failed"));
  if (reply === "timeout-error") return Promise.reject(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
  if (typeof reply === "object") return Promise.resolve(new Response(null, reply));
  return Promise.resolve(new Response(null, { status: typeof reply === "function" ? reply() : reply }));
}

/** 漏写脚本当场就抛：等到发请求时才抛，会被发送器当成网络错误去重试，看不出是漏写。 */
function requireScript(replies: readonly PushReply[]): readonly [PushReply, ...PushReply[]] {
  const [first, ...rest] = replies;
  if (first === undefined) throw new Error("createFakePushService / script needs at least one scripted reply, e.g. createFakePushService(201)");
  return [first, ...rest];
}

export function createFakePushService(...replies: readonly PushReply[]): FakePushService {
  const requests: PushRequest[] = [];
  let queue = requireScript(replies);
  return {
    requests,
    script: (...next) => { queue = requireScript(next); },
    fetch: (url, init) => {
      const request: PushRequest = { url, init, atMs: Date.now(), abortedAtMs: null };
      requests.push(request);
      const [reply, ...rest] = queue;
      if (rest.length > 0) queue = requireScript(rest);
      return answer(reply, request);
    },
  };
}

export function pairPushDevice(store: StoragePort, deviceId: DeviceId = PUSH_DEVICE): void {
  store.savePairedDevice({
    deviceId,
    tokenHash: `hash_${deviceId}`,
    name: DeviceNameSchema.parse(`Device ${deviceId.slice(4)}`),
    pairedAt: "2026-12-20T09:00:00.000Z",
  });
}

/** 给已配对的设备写一条订阅；没给的字段用现造的合法值。 */
export function subscribePush(store: StoragePort, input: Partial<UpsertPushSubscriptionInput> & { readonly endpoint: string }): StoredPushSubscription {
  return store.upsertPushSubscription({
    deviceId: PUSH_DEVICE,
    keys: createBrowserKeys(),
    vapidPublicKey: createVapidKeys().publicKey,
    clientKind: "mobile",
    nowIso: "2026-12-20T09:01:00.000Z",
    ...input,
  });
}

export function createSubscribedPushStore(input: Parameters<typeof subscribePush>[1]): StoragePort {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  onTestFinished(() => { store.close(); });
  pairPushDevice(store, input.deviceId);
  subscribePush(store, input);
  return store;
}

export interface PushDatabase {
  readonly dbFile: string;
  readonly open: (options?: Pick<Parameters<typeof createSqliteStore>[0], "migrations">) => StoragePort;
  readonly close: () => void;
}

export function createPushDatabase(): PushDatabase {
  const dir = mkdtempSync(join(tmpdir(), "orca-push-db-"));
  const dbFile = join(dir, "orca-board.sqlite");
  let current: StoragePort | null = null;
  const close = (): void => {
    current?.close();
    current = null;
  };
  onTestFinished(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dbFile,
    close,
    open: (options = {}) => {
      close();
      current = createSqliteStore({ dbFile, backupsDir: join(dir, "backups"), ...options });
      return current;
    },
  };
}
