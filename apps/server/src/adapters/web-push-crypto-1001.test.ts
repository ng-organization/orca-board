// #1001 验收测试（标准 2）：RFC 8291 aes128gcm 内容加密与 RFC 8292 VAPID JWT 签名。
//
// 被测模块 apps/server/src/adapters/web-push-crypto.ts 在工人动手前还不存在，按拼接出来的路径在运行时加载。
// 约定的导出与入参（照此实现，测试一字不改应全绿）：
//   encryptWebPushPayload(input) → 完整 aes128gcm 消息体（86 字节头 + 密文）的 Uint8Array / Buffer，
//     或带 body 字段的对象；可为 Promise。
//     input = {
//       plaintext: Uint8Array;
//       p256dh: string; auth: string;          // 订阅里的无填充 base64url；同一对象里也带 keys: { p256dh, auth }
//       salt?: Uint8Array;                     // 16 字节，只给测试注入用，不给时随机生成
//       asPrivateKey?: Uint8Array;             // 32 字节，应用服务器临时私钥，只给测试注入用，不给时随机生成
//       asPublicKey?: Uint8Array;              // 65 字节，与 asPrivateKey 配对（实现也可以自己从私钥推）
//       recordSize?: number;                   // 头里的 rs，测试给 4096（RFC 8291 示例的值）
//     }
//   createVapidAuthorizationHeader(input) → "vapid t=<jwt>, k=<publicKey>" 字符串，或带 authorization 字段的对象；可为 Promise。
//     input = { endpoint: string; publicKey: string; privateKey: string; subject: string }
//       （同一对象里也带 vapid: { publicKey, privateKey, subject }）；aud 由实现从 endpoint 取规范 origin，exp 不超过 12 小时。
// 测试向量取自 RFC 8291 Appendix A（公开数据，按片段拼起来）。
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { DEFAULT_VAPID_SUBJECT, parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";

const CRYPTO_MODULE = ["./", "web-push-crypto", ".ts"].join("");

async function exported(name: string): Promise<(input: unknown) => Promise<unknown>> {
  const mod: unknown = await import(/* @vite-ignore */ CRYPTO_MODULE);
  const fn: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, name) : undefined;
  if (typeof fn !== "function") throw new Error(`web-push-crypto.ts 没有导出 ${name}`);
  return async (input) => {
    const out: unknown = await Reflect.apply(fn, undefined, [input]);
    return out;
  };
}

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

const BytesShape = z.union([
  z.instanceof(Uint8Array),
  z.instanceof(ArrayBuffer),
  z.object({ body: z.union([z.instanceof(Uint8Array), z.instanceof(ArrayBuffer)]) }),
]);

function bytesOf(raw: unknown): Buffer {
  const parsed = BytesShape.parse(raw);
  const bytes = parsed instanceof Uint8Array || parsed instanceof ArrayBuffer ? parsed : parsed.body;
  return Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes);
}

it("标准2：RFC 8291 Appendix A 官方测试向量加密输出与标准密文 144 字节逐字节一致", async () => {
  const encrypt = await exported("encryptWebPushPayload");
  expect(RFC8291.message).toHaveLength(144);
  const keys = { p256dh: RFC8291.uaQ, auth: RFC8291.uaShared16 };
  const out = bytesOf(
    await encrypt({
      plaintext: RFC8291.text,
      ...keys,
      keys,
      salt: RFC8291.salt,
      asPrivateKey: RFC8291.asD,
      asPublicKey: RFC8291.asQ,
      recordSize: 4096,
    }),
  );
  expect(out).toHaveLength(144);
  expect(out.toString("base64url")).toBe(RFC8291.message.toString("base64url"));
});

function vapidPair(): { readonly publicKey: string; readonly privateKey: string } {
  const jwk = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x ?? "", "base64url"), Buffer.from(jwk.y ?? "", "base64url")]);
  return { publicKey: point.toString("base64url"), privateKey: jwk.d ?? "" };
}

const HeaderShape = z.union([z.string(), z.object({ authorization: z.string() }), z.object({ Authorization: z.string() })]);

function headerText(raw: unknown): string {
  const parsed = HeaderShape.parse(raw);
  if (typeof parsed === "string") return parsed;
  return "authorization" in parsed ? parsed.authorization : parsed.Authorization;
}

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

const ENDPOINT_ORIGINS = [
  ["https://web.push.apple.com/QGuYw2m0vB7xVqS1Lm9a", "https://web.push.apple.com"],
  ["https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bH?x=1", "https://fcm.googleapis.com"],
] as const;

it.each(ENDPOINT_ORIGINS)(
  "标准2：%s 的 VAPID JWT 头为 {typ:JWT, alg:ES256}，aud 为 endpoint 的 origin、sub 为中性值、exp 在 12 小时内，P1363 ES256 签名用 VAPID 公钥验得过",
  async (endpoint, origin) => {
    const createHeader = await exported("createVapidAuthorizationHeader");
    const vapid = { ...vapidPair(), subject: DEFAULT_VAPID_SUBJECT };
    const startedAt = Math.floor(Date.now() / 1000);
    const header = headerText(await createHeader({ endpoint, ...vapid, vapid }));
    const finishedAt = Math.ceil(Date.now() / 1000);

    const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/u.exec(header);
    const [, head = "", body = "", signature = "", k = ""] = match ?? [];
    expect(match).not.toBeNull();
    expect(k).toBe(vapid.publicKey);
    expect(decodeSegment(head, z.record(z.string(), z.unknown()))).toEqual({ typ: "JWT", alg: "ES256" });

    const claims = decodeSegment(body, ClaimsShape);
    expect(claims.aud).toBe(origin);
    expect(claims.sub).toBe(DEFAULT_VAPID_SUBJECT);
    expect(claims.exp).toBeGreaterThan(startedAt);
    expect(claims.exp).toBeLessThanOrEqual(finishedAt + 12 * 60 * 60);

    const rawSignature = Buffer.from(signature, "base64url");
    expect(rawSignature).toHaveLength(64);
    expect(verifyEs256(vapid.publicKey, `${head}.${body}`, rawSignature)).toBe(true);
  },
);
