import { createECDH } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_VAPID_SUBJECT } from "@orca-board/contract";
import { expect, it, onTestFinished } from "vitest";
import { createVapidKeys } from "../testing/web-push-test-fixture.ts";
import {
  VAPID_KEY_FILE_NAME,
  VapidEnvConfiguredError,
  assertValidVapidKeyPair,
  createVapidKeyStore,
  validateVapidSubject,
  type VapidKeyPair,
  type VapidKeyStore,
  type VapidKeyStoreOptions,
} from "./vapid-key-store.ts";

function freshDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-vapid-"));
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

/** 总是显式给 env，不让本机的环境变量混进来。 */
function openStore({ dataDir = freshDataDir(), env = {} }: Partial<VapidKeyStoreOptions> = {}): VapidKeyStore {
  return createVapidKeyStore({ dataDir, env });
}

function fileMode(dataDir: string): number {
  return statSync(join(dataDir, VAPID_KEY_FILE_NAME)).mode & 0o777;
}

/** 不借被测模块自己的校验，独立核对：公钥 65 字节且首字节 0x04、私钥 32 字节，私钥推得出这把公钥。 */
function describePair(keys: VapidKeyPair): Record<string, unknown> {
  const publicKey = Buffer.from(keys.publicKey, "base64url");
  const privateKey = Buffer.from(keys.privateKey, "base64url");
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(privateKey);
  return {
    unpaddedBase64url: /^[\w-]+$/u.test(keys.publicKey) && /^[\w-]+$/u.test(keys.privateKey),
    publicBytes: publicKey.length,
    firstByte: publicKey[0],
    privateBytes: privateKey.length,
    matches: ecdh.getPublicKey().equals(publicKey),
  };
}

const VALID_PAIR = { unpaddedBase64url: true, publicBytes: 65, firstByte: 0x04, privateBytes: 32, matches: true };

it("首次加载生成 P-256 钥匙对并落盘（权限 0o600），重开读回同一对，subject 用默认值", () => {
  expect(VAPID_KEY_FILE_NAME).toBe("vapid-key.json");
  const dataDir = freshDataDir();
  const first = openStore({ dataDir }).load();
  expect(describePair(first)).toEqual(VALID_PAIR);
  expect(first.subject).toBe(DEFAULT_VAPID_SUBJECT);
  expect(fileMode(dataDir)).toBe(0o600);
  expect(openStore({ dataDir }).load()).toEqual(first);
});

it("rotate() 换成新钥匙并落盘（权限 0o600）：同一个存储对象和重开的存储都读到新的", () => {
  const dataDir = freshDataDir();
  const store = openStore({ dataDir });
  const before = store.load();
  const newPublicKey = store.rotate();
  expect(newPublicKey).not.toBe(before.publicKey);
  expect(fileMode(dataDir)).toBe(0o600);

  const after = store.load();
  expect(after.publicKey).toBe(newPublicKey);
  expect(after.privateKey).not.toBe(before.privateKey);
  expect(describePair(after)).toEqual(VALID_PAIR);
  expect(openStore({ dataDir }).load()).toEqual(after);
});

it("两个环境变量都设时就用那一对，并且不许 rotate()", () => {
  const { publicKey, privateKey } = createVapidKeys();
  const store = openStore({ env: { ORCA_VAPID_PRIVATE_KEY: privateKey, ORCA_VAPID_PUBLIC_KEY: publicKey } });
  expect(store.load()).toMatchObject({ publicKey, privateKey });
  expect(() => store.rotate()).toThrow(VapidEnvConfiguredError);
});

it("只设私钥或只设公钥都报错", () => {
  const { publicKey, privateKey } = createVapidKeys();
  for (const env of [{ ORCA_VAPID_PRIVATE_KEY: privateKey }, { ORCA_VAPID_PUBLIC_KEY: publicKey }]) {
    expect(() => openStore({ env })).toThrow(/must be set together/u);
  }
});

it("公钥私钥不是一对时报错", () => {
  const { publicKey } = createVapidKeys();
  const { privateKey } = createVapidKeys();
  expect(() => assertValidVapidKeyPair({ publicKey, privateKey })).toThrow(/do not match/u);
});

it("钥匙文件损坏时报错，不悄悄重新生成", () => {
  const dataDir = freshDataDir();
  const file = join(dataDir, VAPID_KEY_FILE_NAME);
  writeFileSync(file, "{not-json", { mode: 0o600 });
  expect(() => openStore({ dataDir }).load()).toThrow();
  expect(readFileSync(file, "utf8")).toBe("{not-json");
});

it.each(["https://orca-board.dev/push", "mailto:ops@orca-board.dev"])("ORCA_VAPID_SUBJECT 接受公网地址 %s", (subject) => {
  expect(openStore({ env: { ORCA_VAPID_SUBJECT: subject } }).load().subject).toBe(subject);
});

const REJECTED_SUBJECTS = [
  "http://orca-board.dev",
  "https://localhost",
  "https://127.0.0.1",
  "https://orca-board.local",
  "https://orca-board.invalid",
  "https://orca-board.ts.net",
  "https://sub.example",
  "https://user:pass@orca-board.dev",
  "mailto:ops@localhost",
  "mailto:ops@host.ts.net",
];

it.each(REJECTED_SUBJECTS)("ORCA_VAPID_SUBJECT 拒收 %s", (subject) => {
  expect(() => openStore({ env: { ORCA_VAPID_SUBJECT: subject } })).toThrow(/Invalid ORCA_VAPID_SUBJECT/u);
});

it("subject 校验拒收空串（环境变量设成空串等于没设，所以直接调校验）", () => {
  expect(() => validateVapidSubject("")).toThrow(/Invalid ORCA_VAPID_SUBJECT/u);
});
