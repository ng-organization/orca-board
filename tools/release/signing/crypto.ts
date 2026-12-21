import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  timingSafeEqual,
  verify,
  type KeyObject,
} from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  RELEASE_PUBLIC_KEY_REPO_PATH,
  buildReleaseSigningPayload,
  serializeReleaseSignatureFile,
  type ReleaseSignatureFile,
} from "@orca-board/contract";
import { formatRemoteDefaultPath } from "@orca-board/host-runtime";

const MIN_PASSPHRASE_LENGTH = 12;
const ENCRYPTED_PKCS8_LABEL = "ENCRYPTED PRIVATE KEY";
const EXAMPLE_PRIVATE_KEY_PATH = formatRemoteDefaultPath("config", {
  homePrefix: "~",
  subpaths: ["release-keys", "release-signing.key.pem"],
});

export interface ParsedEd25519PublicKey {
  readonly pem: string;
  readonly fingerprintHex: string;
  readonly keyObject: KeyObject;
}

function computeKeyFingerprintHex(keyObject: KeyObject): string {
  const spkiDer = keyObject.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spkiDer).digest("hex");
}

export function parseEd25519SpkiPublicKey(pem: string): ParsedEd25519PublicKey {
  const trimmed = pem.trim();
  if (trimmed.length === 0) {
    throw new Error("发版公钥文件内容为空。");
  }
  const keyObject = createPublicKey(trimmed);
  if (keyObject.type !== "public" || keyObject.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `发版公钥必须是 Ed25519 公钥（当前为 ${keyObject.type}/${keyObject.asymmetricKeyType ?? "unknown"}）。`,
    );
  }
  return {
    pem: keyObject.export({ type: "spki", format: "pem" }),
    fingerprintHex: computeKeyFingerprintHex(keyObject),
    keyObject,
  };
}

export async function readAndValidatePinnedPublicKey(
  repoRoot: string,
  overridePath?: string,
): Promise<ParsedEd25519PublicKey & { readonly filePath: string }> {
  const filePath = overridePath ?? join(repoRoot, RELEASE_PUBLIC_KEY_REPO_PATH);
  let rawPem: string;
  try {
    rawPem = await readFile(filePath, "utf8");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      throw new Error(
        `仓库缺少发版验签公钥（${RELEASE_PUBLIC_KEY_REPO_PATH}），已拒绝继续。请交办人先在自己的普通终端执行 "pnpm run release:keygen" 生成带密码保护的 Ed25519 钥匙，并将生成的公钥文件提交到仓库。`,
        { cause: err },
      );
    }
    throw err;
  }
  return { ...parseEd25519SpkiPublicKey(rawPem), filePath };
}

async function tryRealpath(targetPath: string): Promise<string | null> {
  try {
    return await realpath(targetPath);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

async function resolveExistingAncestor(targetPath: string): Promise<string> {
  let current = resolve(targetPath);
  for (;;) {
    const resolved = await tryRealpath(current);
    if (resolved !== null) return resolved;
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

async function tryLstat(targetPath: string) {
  try {
    return await lstat(targetPath);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export async function assertPrivateKeyOutsideRepo(
  privateKeyPath: string,
  repoRoot: string,
): Promise<void> {
  const resolvedRepo = await realpath(resolve(repoRoot));
  const resolvedKey = resolve(privateKeyPath);
  const directRel = relative(resolvedRepo, resolvedKey);
  if (!directRel.startsWith("..") && !isAbsolute(directRel)) {
    throw new Error(
      `禁止把发版私钥放到仓库目录内（${privateKeyPath}）。请放到交办人账号的独立配置目录（例如 ${EXAMPLE_PRIVATE_KEY_PATH}）。`,
    );
  }
  const keyLstat = await tryLstat(resolvedKey);
  if (keyLstat !== null && keyLstat.isSymbolicLink()) {
    throw new Error(
      `发版私钥路径不得是符号链接（${privateKeyPath}），已拒绝（防止借悬空或指向仓内的符号链接绕过保护）。`,
    );
  }
  const ancestorReal = await resolveExistingAncestor(resolvedKey);
  const ancestorRel = relative(resolvedRepo, ancestorReal);
  if (!ancestorRel.startsWith("..") && !isAbsolute(ancestorRel)) {
    throw new Error(
      `发版私钥路径（${privateKeyPath}）经符号链接解析后落入仓库目录内，已拒绝。`,
    );
  }
}

export async function assertPrivateKeyFileModeSafe(
  privateKeyPath: string,
): Promise<void> {
  const fileStat = await lstat(privateKeyPath);
  if (fileStat.isSymbolicLink()) {
    throw new Error(`发版私钥路径不得是符号链接：${privateKeyPath}`);
  }
  if (!fileStat.isFile()) {
    throw new Error(`发版私钥路径不是普通文件：${privateKeyPath}`);
  }
  const modeBits = fileStat.mode & 0o777;
  if ((modeBits & 0o077) !== 0) {
    throw new Error(
      `发版私钥文件权限过宽（当前 0${modeBits.toString(8)}），必须收紧为 0600（chmod 600 "${privateKeyPath}"）后才能使用。`,
    );
  }
}

export function assertEncryptedPrivateKeyPem(pemText: string): void {
  const firstLine = pemText.trimStart().split(/\r?\n/u, 1)[0]?.trim() ?? "";
  const pemDash = "-----";
  const expectedHeader = `${pemDash}BEGIN ${ENCRYPTED_PKCS8_LABEL}${pemDash}`;
  if (firstLine !== expectedHeader) {
    throw new Error(
      "发版私钥必须是带密码保护的 PKCS#8 加密 PEM（拒绝使用未加密的明文私钥）。",
    );
  }
}

export function validatePassphraseStrength(passphrase: string): void {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(
      `私钥密码长度至少 ${String(MIN_PASSPHRASE_LENGTH)} 个字符，拒绝使用空密码或过短密码。`,
    );
  }
}

export function generateEncryptedEd25519KeyPair(passphrase: string): {
  readonly publicKeyPem: string;
  readonly encryptedPrivateKeyPem: string;
  readonly fingerprintHex: string;
} {
  validatePassphraseStrength(passphrase);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: {
      type: "pkcs8",
      format: "pem",
      cipher: "aes-256-cbc",
      passphrase,
    },
  });
  assertEncryptedPrivateKeyPem(privateKey);
  const parsedPub = parseEd25519SpkiPublicKey(publicKey);
  return {
    publicKeyPem: parsedPub.pem,
    encryptedPrivateKeyPem: privateKey,
    fingerprintHex: parsedPub.fingerprintHex,
  };
}

function unlockVerifiedEd25519PrivateKey(params: {
  readonly encryptedPrivateKeyPem: string;
  readonly passphrase: string;
  readonly expectedPublicKeyPem: string;
}): {
  readonly expectedPub: ParsedEd25519PublicKey;
  readonly privateKey: KeyObject;
} {
  assertEncryptedPrivateKeyPem(params.encryptedPrivateKeyPem);
  const expectedPub = parseEd25519SpkiPublicKey(params.expectedPublicKeyPem);
  const privateKey = createPrivateKey({
    key: params.encryptedPrivateKeyPem,
    passphrase: params.passphrase,
  });
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `发版私钥算法必须是 Ed25519（当前为 ${privateKey.asymmetricKeyType ?? "unknown"}）。`,
    );
  }
  const derivedPub = createPublicKey(privateKey);
  const derivedFingerprint = computeKeyFingerprintHex(derivedPub);
  const expectedBuf = Buffer.from(expectedPub.fingerprintHex, "hex");
  const derivedBuf = Buffer.from(derivedFingerprint, "hex");
  if (
    expectedBuf.length !== derivedBuf.length ||
    !timingSafeEqual(expectedBuf, derivedBuf)
  ) {
    throw new Error(
      "本地私钥对应的公钥指纹与仓库固定公钥不一致，已拒绝盖章。请核对使用的私钥文件或先完成公钥轮换。",
    );
  }
  return { expectedPub, privateKey };
}

export function signCanonicalManifestWithEncryptedKey(params: {
  readonly manifestText: string;
  readonly encryptedPrivateKeyPem: string;
  readonly passphrase: string;
  readonly expectedPublicKeyPem: string;
  readonly signedAt?: string;
}): {
  readonly signature: ReleaseSignatureFile;
  readonly signatureText: string;
} {
  const { expectedPub, privateKey } = unlockVerifiedEd25519PrivateKey(params);
  const manifestSha256 = createHash("sha256")
    .update(params.manifestText, "utf8")
    .digest("hex");
  const payload = Buffer.from(
    buildReleaseSigningPayload(params.manifestText),
    "utf8",
  );
  const rawSig = sign(null, payload, privateKey);
  if (!verify(null, payload, expectedPub.keyObject, rawSig)) {
    throw new Error("内部自验失败：生成的 Ed25519 签名未通过公钥校验。");
  }
  const signature: ReleaseSignatureFile = {
    schemaVersion: 1,
    algorithm: "ed25519",
    keyFingerprint: expectedPub.fingerprintHex,
    manifestSha256,
    signatureBase64: rawSig.toString("base64"),
    signedAt: params.signedAt ?? new Date().toISOString(),
  };
  return {
    signature,
    signatureText: serializeReleaseSignatureFile(signature),
  };
}

export function signDetachedBytesWithEncryptedKey(params: {
  readonly content: Uint8Array;
  readonly encryptedPrivateKeyPem: string;
  readonly passphrase: string;
  readonly expectedPublicKeyPem: string;
}): Buffer {
  const { expectedPub, privateKey } = unlockVerifiedEd25519PrivateKey(params);
  const rawSig = sign(null, params.content, privateKey);
  if (rawSig.length !== 64 || !verify(null, params.content, expectedPub.keyObject, rawSig)) {
    throw new Error("内部自验失败：生成的 Ed25519 独立签名未通过公钥校验。");
  }
  return rawSig;
}
