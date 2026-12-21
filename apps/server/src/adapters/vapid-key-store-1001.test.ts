// #1001 验收测试（标准 1）：VAPID 密钥存储、环境变量与换钥。
//
// 被测模块 apps/server/src/adapters/vapid-key-store.ts 在工人动手前还不存在，按拼接出来的路径在运行时加载。
// 约定的导出与入参（照此实现，测试一字不改应全绿）：
//   createVapidKeyStore(options) → VapidKeyStore，可直接返回，也可返回 Promise。
//     options = { dataDir: string; env?: Readonly<Record<string, string | undefined>> }
//     测试把同样的变量也写进 process.env（vi.stubEnv），实现读 options.env 或 process.env 都行。
//   VapidKeyStore.load()（也认 get / getKeys / loadOrCreate）→ VapidKeys，可为 Promise：
//     第一次调用生成 P-256 密钥对并写盘，之后读盘。
//   VapidKeyStore.rotate() → 新公钥字符串，或带 publicKey 的对象，可为 Promise。
//   VapidKeys = { publicKey: string; privateKey: string; subject: string }
//     publicKey 是 65 字节未压缩 P-256 公钥（首字节 0x04）的无填充 base64url，privateKey 是 32 字节私钥的无填充 base64url；
//     也认 vapidPublicKey / vapidPrivateKey / sub 这几个别名。
//   ORCA_VAPID_SUBJECT 不合法时：createVapidKeyStore 或 load 抛错、或返回的 Promise 被拒，都算「明确报错拒绝」。
// 密钥文件固定为 dataDir/vapid-key.json，权限 0o600。全部在临时目录里跑，不碰真实数据目录。
import { createECDH, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_VAPID_SUBJECT } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";

const KEY_STORE_MODULE = ["./", "vapid-key-store", ".ts"].join("");
const KEY_FILE_NAME = "vapid-key.json";
const ENV_NAMES = ["ORCA_VAPID_PRIVATE_KEY", "ORCA_VAPID_PUBLIC_KEY", "ORCA_VAPID_SUBJECT"] as const;
type VapidEnv = Partial<Record<(typeof ENV_NAMES)[number], string>>;

const scratchDirs: string[] = [];

beforeEach(() => {
  for (const name of ENV_NAMES) vi.stubEnv(name, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-vapid-1001-"));
  scratchDirs.push(dir);
  return dir;
}

function fileMode(dataDir: string): number {
  return statSync(join(dataDir, KEY_FILE_NAME)).mode & 0o777;
}

type LooseFn = (...args: unknown[]) => unknown;

function methodOf(target: unknown, names: readonly string[]): LooseFn {
  for (const name of names) {
    const fn: unknown = typeof target === "object" && target !== null ? Reflect.get(target, name) : undefined;
    if (typeof fn === "function") {
      return (...args) => {
        const out: unknown = Reflect.apply(fn, target, args);
        return out;
      };
    }
  }
  throw new Error(`找不到 ${names.join(" / ")}`);
}

/** 先加载模块（模块缺失时测试在这里就失败），再返回一个按目录与环境变量开存储的函数。 */
async function keyStoreOpener(): Promise<(dataDir: string, env?: VapidEnv) => Promise<unknown>> {
  const mod: unknown = await import(/* @vite-ignore */ KEY_STORE_MODULE);
  const create = methodOf(mod, ["createVapidKeyStore"]);
  return async (dataDir, env = {}) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    return await create({ dataDir, env: { ...env } });
  };
}

const KeysShape = z.object({
  publicKey: z.string().optional(),
  vapidPublicKey: z.string().optional(),
  privateKey: z.string().optional(),
  vapidPrivateKey: z.string().optional(),
  subject: z.string().optional(),
  sub: z.string().optional(),
});

interface VapidKeys {
  readonly publicKey: string;
  readonly privateKey: string;
  readonly subject: string | undefined;
}

async function loadKeys(store: unknown): Promise<VapidKeys> {
  const raw = KeysShape.parse(await methodOf(store, ["load", "get", "getKeys", "loadOrCreate"])());
  const publicKey = raw.publicKey ?? raw.vapidPublicKey;
  const privateKey = raw.privateKey ?? raw.vapidPrivateKey;
  if (publicKey === undefined || privateKey === undefined) {
    throw new Error("load() 的结果里没有 publicKey / privateKey");
  }
  return { publicKey, privateKey, subject: raw.subject ?? raw.sub };
}

/** 公钥 65 字节且首字节 0x04、私钥 32 字节，且私钥推得出这把公钥。 */
function describePair(keys: Pick<VapidKeys, "publicKey" | "privateKey">): Record<string, unknown> {
  const pub = Buffer.from(keys.publicKey, "base64url");
  const priv = Buffer.from(keys.privateKey, "base64url");
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(priv);
  return {
    unpaddedBase64url: /^[\w-]+$/u.test(keys.publicKey) && /^[\w-]+$/u.test(keys.privateKey),
    publicBytes: pub.length,
    firstByte: pub[0],
    privateBytes: priv.length,
    matches: ecdh.getPublicKey().equals(pub),
  };
}

const VALID_PAIR = { unpaddedBase64url: true, publicBytes: 65, firstByte: 0x04, privateBytes: 32, matches: true };

function generatedPair(): { readonly publicKey: string; readonly privateKey: string } {
  const jwk = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x ?? "", "base64url"), Buffer.from(jwk.y ?? "", "base64url")]);
  return { publicKey: point.toString("base64url"), privateKey: jwk.d ?? "" };
}

it("标准1：首次加载生成 P-256 密钥对写入 dataDir/vapid-key.json（权限 0o600），再次加载读回同一对，默认 sub 为 DEFAULT_VAPID_SUBJECT", async () => {
  const open = await keyStoreOpener();
  const dataDir = freshDataDir();
  const first = await loadKeys(await open(dataDir));
  expect(describePair(first)).toEqual(VALID_PAIR);
  expect(first.subject).toBe(DEFAULT_VAPID_SUBJECT);
  expect(fileMode(dataDir)).toBe(0o600);

  const reloaded = await loadKeys(await open(dataDir));
  expect(reloaded).toEqual(first);
});

it("标准1：设置 ORCA_VAPID_PRIVATE_KEY + ORCA_VAPID_PUBLIC_KEY 时采用环境变量里的那对密钥", async () => {
  const open = await keyStoreOpener();
  const pair = generatedPair();
  expect(describePair(pair)).toEqual(VALID_PAIR);
  const keys = await loadKeys(
    await open(freshDataDir(), { ORCA_VAPID_PRIVATE_KEY: pair.privateKey, ORCA_VAPID_PUBLIC_KEY: pair.publicKey }),
  );
  expect({ publicKey: keys.publicKey, privateKey: keys.privateKey }).toEqual(pair);
});

it("标准1：合法的公网 https ORCA_VAPID_SUBJECT 照用（下面几条报错的对照）", async () => {
  const open = await keyStoreOpener();
  const keys = await loadKeys(await open(freshDataDir(), { ORCA_VAPID_SUBJECT: "https://orca-board.dev/push" }));
  expect(keys.subject).toBe("https://orca-board.dev/push");
});

it.each([
  "https://localhost",
  "https://orca-board.local",
  "https://orca-board.invalid",
  "https://orca-board.ts.net",
])("标准1：ORCA_VAPID_SUBJECT=%s 时明确报错拒绝", async (subject) => {
  const open = await keyStoreOpener();
  const attempt = async (): Promise<VapidKeys> => loadKeys(await open(freshDataDir(), { ORCA_VAPID_SUBJECT: subject }));
  await expect(attempt()).rejects.toThrow();
});

const RotateShape = z.union([
  z.string(),
  z.object({ publicKey: z.string().optional(), vapidPublicKey: z.string().optional() }),
]);

it("标准1：rotate() 生成与旧公钥不同的新密钥对并覆盖落盘（权限 0o600），重开后读回新密钥", async () => {
  const open = await keyStoreOpener();
  const dataDir = freshDataDir();
  const store = await open(dataDir);
  const before = await loadKeys(store);

  const rotated = RotateShape.parse(await methodOf(store, ["rotate"])());
  const newPublicKey = typeof rotated === "string" ? rotated : (rotated.publicKey ?? rotated.vapidPublicKey);
  expect(newPublicKey).toEqual(expect.any(String));
  expect(newPublicKey).not.toBe(before.publicKey);
  expect(fileMode(dataDir)).toBe(0o600);

  const reopened = await loadKeys(await open(dataDir));
  expect(reopened.publicKey).toBe(newPublicKey);
  expect(reopened.privateKey).not.toBe(before.privateKey);
  expect(describePair(reopened)).toEqual(VALID_PAIR);
});
