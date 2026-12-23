// 官方向量取自 RFC 8291 Appendix A（公开数据，按片段拼起来）；VAPID 签名按 RFC 8292 独立验。
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { createBrowserKeyPair, createBrowserKeys, createVapidKeys, type BrowserKeyPair } from "../testing/web-push-test-fixture.ts";
import {
  createVapidAuthorizationHeader,
  encryptWebPushPayload,
  type CreateVapidAuthorizationHeaderInput,
  type EncryptWebPushPayloadInput,
} from "./web-push-crypto.ts";

const fromParts = (parts: readonly string[]): Buffer => Buffer.from(parts.join(""), "base64url");

/** RFC 8291 Appendix A：明文、应用服务器密钥对、浏览器公钥与 16 字节共享值、salt，以及完整消息体。 */
const RFC8291 = {
  text: fromParts(["V2hlbiBJIGdyb3cgdXAsIEkg", "d2FudCB0byBiZSBhIHdhdGVybWVsb24"]),
  asD: fromParts(["yfWPiYE-n46HLnH0", "KqZOF1fJJU3MYrct", "3AELtAQ-oRw"]),
  asQ: fromParts(["BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIg", "Dll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"]),
  uaQ: ["BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx", "aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"].join(""),
  uaShared16: ["BTBZMqHH6r4T", "ts7J_aSIgg"].join(""),
  salt: fromParts(["DGv6ra1nlYgD", "CS1FRnbzlw"]),
  message: fromParts([
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlml",
    "MoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4M",
    "qgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  ]),
};

it("RFC 8291 Appendix A 官方向量：加密输出与标准密文 144 字节逐字节一致", () => {
  const out = encryptWebPushPayload({
    plaintext: RFC8291.text,
    p256dh: RFC8291.uaQ,
    auth: RFC8291.uaShared16,
    salt: RFC8291.salt,
    asPrivateKey: RFC8291.asD,
    asPublicKey: RFC8291.asQ,
    recordSize: 4096,
  });
  expect(out).toHaveLength(144);
  expect(out.toString("base64url")).toBe(RFC8291.message.toString("base64url"));
});

/** 浏览器那一侧：照 RFC 8291 第 3.4 节用私钥独立解开单记录消息，返回去掉末尾 0x02 的明文。 */
function decryptAsBrowser(message: Buffer, browser: BrowserKeyPair): string {
  const [salt, senderPublic, record] = [message.subarray(0, 16), message.subarray(21, 86), message.subarray(86)];
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(browser.privateKey);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), Buffer.from(browser.p256dh, "base64url"), senderPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdh.computeSecret(senderPublic), Buffer.from(browser.auth, "base64url"), keyInfo, 32));
  const derive = (info: string, bytes: number): Buffer => Buffer.from(hkdfSync("sha256", ikm, salt, `Content-Encoding: ${info}\0`, bytes));
  const decipher = createDecipheriv("aes-128-gcm", derive("aes128gcm", 16), derive("nonce", 12));
  decipher.setAuthTag(record.subarray(-16));
  const padded = Buffer.concat([decipher.update(record.subarray(0, -16)), decipher.final()]);
  expect(padded.at(-1)).toBe(0x02);
  return padded.subarray(0, -1).toString("utf8");
}

it("不给 salt 和临时私钥时自己生成：消息头和长度合规，浏览器用自己的私钥解得开", () => {
  const browser = createBrowserKeyPair();
  const plaintext = Buffer.from('{"title":"hello"}', "utf8");
  const encrypted = encryptWebPushPayload({ plaintext, p256dh: browser.p256dh, auth: browser.auth });
  expect(encrypted).toHaveLength(86 + plaintext.length + 1 + 16);
  expect([encrypted.readUInt32BE(16), encrypted.readUInt8(20), encrypted.readUInt8(21)]).toEqual([4096, 65, 0x04]);
  expect(decryptAsBrowser(encrypted, browser)).toBe('{"title":"hello"}');
});

const BAD_ENCRYPT_INPUTS: readonly { readonly label: string; readonly override: Partial<EncryptWebPushPayloadInput>; readonly message: RegExp }[] = [
  { label: "recordSize 太小", override: { recordSize: 10 }, message: /recordSize/u },
  { label: "salt 不是 16 字节", override: { salt: randomBytes(8) }, message: /salt/u },
];

it.each(BAD_ENCRYPT_INPUTS)("$label时拒绝加密", ({ override, message }) => {
  expect(() => encryptWebPushPayload({ plaintext: Buffer.from("a"), ...createBrowserKeys(), ...override })).toThrow(message);
});

const decodeSegment = <T>(segment: string, schema: z.ZodType<T>): T =>
  parseJson(Buffer.from(segment, "base64url").toString("utf8"), schema);

const ClaimsShape = z.object({ aud: z.string(), sub: z.string(), exp: z.number().int() });

function verifyEs256(publicKey: string, signingInput: string, signature: Buffer): boolean {
  const point = Buffer.from(publicKey, "base64url");
  const key = createPublicKey({
    key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") },
    format: "jwk",
  });
  return verify("sha256", Buffer.from(signingInput), { key, dsaEncoding: "ieee-p1363" }, signature);
}

/** 拆开 `vapid t=<jwt>, k=<公钥>`，验过签名，返回 JWT 头、声明和 k。 */
function openAuthorization(input: CreateVapidAuthorizationHeaderInput): { readonly header: unknown; readonly claims: z.infer<typeof ClaimsShape>; readonly k: string } {
  const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/u.exec(createVapidAuthorizationHeader(input));
  const [, head = "", body = "", signature = "", k = ""] = match ?? [];
  const rawSignature = Buffer.from(signature, "base64url");
  expect(rawSignature).toHaveLength(64);
  expect(verifyEs256(input.publicKey, `${head}.${body}`, rawSignature)).toBe(true);
  return { header: decodeSegment(head, z.unknown()), claims: decodeSegment(body, ClaimsShape), k };
}

it.each([
  ["https://web.push.apple.com/QGuYw2m0vB7xVqS1Lm9a", "https://web.push.apple.com"],
  ["https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bH?x=1", "https://fcm.googleapis.com"],
])("发往 %s 的 VAPID 头：ES256 签名验得过，aud 是 %s，默认有效期不超过 12 小时", (endpoint, origin) => {
  const vapid = createVapidKeys();
  const startedAt = Math.floor(Date.now() / 1000);
  const { header, claims, k } = openAuthorization({ endpoint, ...vapid });
  const finishedAt = Math.ceil(Date.now() / 1000);

  expect(k).toBe(vapid.publicKey);
  expect(header).toEqual({ typ: "JWT", alg: "ES256" });
  expect(claims).toMatchObject({ aud: origin, sub: vapid.subject });
  expect(claims.exp).toBeGreaterThan(startedAt);
  expect(claims.exp).toBeLessThanOrEqual(finishedAt + 12 * 60 * 60);
});

it("自己配的 subject 原样写进声明；要求的有效期超长时，exp 封顶在 12 小时", () => {
  const { claims } = openAuthorization({
    endpoint: "https://web.push.apple.com/abc", ...createVapidKeys(), subject: "https://orca-board.dev", ttlSeconds: 999_999, nowSeconds: 1_800_000_000,
  });
  expect(claims).toEqual({ aud: "https://web.push.apple.com", exp: 1_800_043_200, sub: "https://orca-board.dev" });
});
