// #1032 验收预写夹具（二）：假推送服务。
// 后台经 `StartServerOptions.alerts.pushFetch` 发出的网页推送全落到这里，绝不出外网：
// - 每个请求原样记下（地址、头、加密体），回的状态码按地址预排（默认 201）；
// - 订阅方（手机浏览器）的 P-256 密钥对和 auth 在这里生成，按 RFC 8291（aes128gcm）独立解密；
// - `Authorization: vapid t=<JWT>, k=<公钥>` 按 RFC 8292 独立验签（ES256，IEEE P1363 签名）。
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { parseJson } from "@orca-board/contract";
import { expect } from "vitest";
import { z } from "zod";

const SALT_BYTES = 16;
const TAG_BYTES = 16;
const LAST_RECORD_DELIMITER = 0x02;

/** 一台订阅方（浏览器）的推送密钥：`p256dh`、`auth` 交给后台，私钥留在测试里解密用。 */
interface SubscriberKeys {
  readonly p256dh: string;
  readonly auth: string;
  readonly publicKey: Buffer;
  readonly privateKey: Buffer;
  readonly authSecret: Buffer;
}

function createSubscriberKeys(): SubscriberKeys {
  const ecdh = createECDH("prime256v1");
  const publicKey = ecdh.generateKeys();
  const authSecret = randomBytes(16);
  return {
    p256dh: publicKey.toString("base64url"),
    auth: authSecret.toString("base64url"),
    publicKey,
    privateKey: ecdh.getPrivateKey(),
    authSecret,
  };
}

/** 一条订阅：白名单推送服务上的地址 + 订阅方密钥。 */
export interface FakeSubscription {
  readonly endpoint: string;
  readonly keys: SubscriberKeys;
}

export function createSubscription(host: "web.push.apple.com" | "fcm.googleapis.com", label: string): FakeSubscription {
  const suffix = randomBytes(8).toString("hex");
  const path = host === "fcm.googleapis.com" ? `/fcm/send/${label}-${suffix}` : `/QA-${label}-${suffix}`;
  return { endpoint: `https://${host}${path}`, keys: createSubscriberKeys() };
}

/** `POST /alerts/push/subscribe` 的请求体。 */
export function subscribeBody(sub: FakeSubscription, clientKind?: "mobile" | "desktop"): Record<string, unknown> {
  return {
    endpoint: sub.endpoint,
    keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    ...(clientKind !== undefined ? { clientKind } : {}),
  };
}

/** RFC 8291 单记录解密：返回明文（去掉 0x02 分隔符和补零）。 */
function decryptAes128gcm(body: Buffer, keys: SubscriberKeys): string {
  const salt = body.subarray(0, SALT_BYTES);
  const recordSize = body.readUInt32BE(SALT_BYTES);
  const idLength = body.readUInt8(SALT_BYTES + 4);
  const senderPublic = body.subarray(SALT_BYTES + 5, SALT_BYTES + 5 + idLength);
  const record = body.subarray(SALT_BYTES + 5 + idLength);
  if (idLength !== 65 || record.length > recordSize || record.length <= TAG_BYTES) {
    throw new Error(`not a single-record aes128gcm body (idlen=${String(idLength)}, rs=${String(recordSize)}, record=${String(record.length)})`);
  }
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(keys.privateKey);
  const shared = ecdh.computeSecret(senderPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), keys.publicKey, senderPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, keys.authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - TAG_BYTES));
  const padded = Buffer.concat([decipher.update(record.subarray(0, record.length - TAG_BYTES)), decipher.final()]);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  if (padded[end] !== LAST_RECORD_DELIMITER) throw new Error("aes128gcm last-record delimiter 0x02 missing");
  return padded.subarray(0, end).toString("utf8");
}

const JwtHeaderSchema = z.object({ typ: z.literal("JWT"), alg: z.literal("ES256") });
const JwtClaimsSchema = z.object({ aud: z.string(), exp: z.number().int(), sub: z.string() });
export type VapidClaims = z.infer<typeof JwtClaimsSchema>;
const VAPID_HEADER_PATTERN = /^vapid t=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+), k=([A-Za-z0-9_-]+)$/u;

function decodeSegment<T>(segment: string, schema: z.ZodType<T>): T {
  return parseJson(Buffer.from(segment, "base64url").toString("utf8"), schema);
}

/** RFC 8292 验签：`k=` 是 65 字节未压缩 P-256 公钥，JWT 用它验得过，`aud` 是推送地址的 origin。 */
function verifyVapidAuthorization(header: string | null, endpoint: string): { readonly publicKey: string; readonly claims: VapidClaims } {
  const match = VAPID_HEADER_PATTERN.exec(header ?? "");
  const [, head, payload, signature, publicKey] = match ?? [];
  if (head === undefined || payload === undefined || signature === undefined || publicKey === undefined) {
    throw new Error(`Authorization is not "vapid t=<jwt>, k=<key>": ${String(header)}`);
  }
  decodeSegment(head, JwtHeaderSchema);
  const claims = decodeSegment(payload, JwtClaimsSchema);
  const point = Buffer.from(publicKey, "base64url");
  expect(point.length === 65 && point[0] === 0x04, "VAPID k= is a 65-byte uncompressed P-256 point").toBe(true);
  const key = createPublicKey({
    key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33, 65).toString("base64url") },
    format: "jwk",
  });
  const signed = verify("sha256", Buffer.from(`${head}.${payload}`, "utf8"), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
  expect(signed, "VAPID JWT signature verifies with the k= public key").toBe(true);
  expect(claims.aud, "VAPID aud is the push endpoint origin").toBe(new URL(endpoint).origin);
  return { publicKey, claims };
}

/** 锁屏载荷：至少有标题和正文；其余字段（tag、url、unreadCounts…）按需读。 */
const PushPayloadSchema = z.looseObject({ title: z.string().min(1), body: z.string().min(1), tag: z.string().optional(), url: z.string().optional() });
export type PushPayload = z.infer<typeof PushPayloadSchema>;

export interface ReceivedPush {
  readonly endpoint: string;
  readonly headers: Headers;
  readonly body: Buffer;
  readonly answeredStatus: number;
}

function bodyBytes(body: RequestInit["body"]): Buffer {
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  throw new Error(`push request body is not bytes: ${typeof body}`);
}

/** 假推送服务：记下每个请求，按地址预排的状态码回（默认 201 Created）。 */
export class PushInbox {
  readonly received: ReceivedPush[] = [];
  private readonly scripted = new Map<string, number[]>();

  /** 接下来 `count` 次发往 `endpoint` 的请求回 `status`。 */
  answerNext(endpoint: string, status: number, count = 1): void {
    const queue = this.scripted.get(endpoint) ?? [];
    for (let i = 0; i < count; i += 1) queue.push(status);
    this.scripted.set(endpoint, queue);
  }

  readonly fetch = (url: string, init: RequestInit): Promise<Response> => {
    const status = this.scripted.get(url)?.shift() ?? 201;
    this.received.push({ endpoint: url, headers: new Headers(init.headers), body: bodyBytes(init.body), answeredStatus: status });
    return Promise.resolve(new Response(null, { status }));
  };

  to(endpoint: string): readonly ReceivedPush[] {
    return this.received.filter((push) => push.endpoint === endpoint);
  }
}

/** 验一条推送请求的头（VAPID + aes128gcm），解密并读出载荷。 */
export function openPush(push: ReceivedPush, sub: FakeSubscription): { readonly plaintext: string; readonly payload: PushPayload; readonly vapidKey: string; readonly claims: VapidClaims } {
  expect(push.endpoint).toBe(sub.endpoint);
  expect(push.headers.get("content-encoding"), "Content-Encoding header").toBe("aes128gcm");
  expect(Number(push.headers.get("ttl")), "TTL header is a positive number of seconds").toBeGreaterThan(0);
  const vapid = verifyVapidAuthorization(push.headers.get("authorization"), sub.endpoint);
  const plaintext = decryptAes128gcm(push.body, sub.keys);
  return { plaintext, payload: parseJson(plaintext, PushPayloadSchema), vapidKey: vapid.publicKey, claims: vapid.claims };
}
