import { createECDH, generateKeyPairSync, randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_VAPID_SUBJECT, parseJson } from "@orca-board/contract";
import { z } from "zod";

export const VAPID_KEY_FILE_NAME = "vapid-key.json";

const ENV_PRIVATE_KEY = "ORCA_VAPID_PRIVATE_KEY";
const ENV_PUBLIC_KEY = "ORCA_VAPID_PUBLIC_KEY";
const ENV_SUBJECT = "ORCA_VAPID_SUBJECT";

const UNPADDED_BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u;
const IPV4_LITERAL_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const DISALLOWED_SUBJECT_SUFFIXES = [
  ".localhost",
  ".local",
  ".invalid",
  ".example",
  ".ts.net",
] as const;

const StoredVapidKeyFileSchema = z.strictObject({
  publicKey: z.string().min(1),
  privateKey: z.string().min(1),
});

export class VapidEnvConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VapidEnvConfiguredError";
  }
}

export interface VapidKeyPair {
  readonly publicKey: string;
  readonly privateKey: string;
}

export interface VapidKeys extends VapidKeyPair {
  readonly subject: string;
}

export interface VapidKeyStoreOptions {
  readonly dataDir: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface VapidKeyStore {
  load(): VapidKeys;
  rotate(): string;
}

function isDisallowedSubjectHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase();
  if (host.length === 0 || host.length > 253) return true;
  if (host === "localhost" || host === "example") return true;
  if (host.startsWith("[") || host.endsWith(".")) return true;
  if (IPV4_LITERAL_PATTERN.test(host)) return true;
  if (DISALLOWED_SUBJECT_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return true;
  }
  const labels = host.split(".");
  return labels.length < 2 || !labels.every((label) => DNS_LABEL_PATTERN.test(label));
}

function validateMailtoSubject(subject: string): string {
  const address = subject.slice("mailto:".length);
  const atIndex = address.indexOf("@");
  if (atIndex <= 0 || atIndex !== address.lastIndexOf("@")) {
    throw new Error("Invalid ORCA_VAPID_SUBJECT: malformed mailto address");
  }
  const host = address.slice(atIndex + 1);
  if (isDisallowedSubjectHost(host)) {
    throw new Error(`Invalid ORCA_VAPID_SUBJECT host: ${host}`);
  }
  return subject;
}

function validateHttpsSubject(subject: string): string {
  let parsed: URL;
  try {
    parsed = new URL(subject);
  } catch (err: unknown) {
    if (err instanceof TypeError) {
      throw new Error("Invalid ORCA_VAPID_SUBJECT: malformed https URL", {
        cause: err,
      });
    }
    throw err;
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Invalid ORCA_VAPID_SUBJECT: must use https:// or mailto:");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Invalid ORCA_VAPID_SUBJECT: userinfo is not allowed");
  }
  if (isDisallowedSubjectHost(parsed.hostname)) {
    throw new Error(`Invalid ORCA_VAPID_SUBJECT host: ${parsed.hostname}`);
  }
  return subject;
}

/**
 * Validates that a VAPID `sub` claim is a public `https://` or `mailto:` URI,
 * rejecting local/reserved hosts known to fail Apple Web Push (403 BadJwtToken).
 */
export function validateVapidSubject(rawSubject: string): string {
  const trimmed = rawSubject.trim();
  if (trimmed.length === 0 || /[\s\p{Cc}\p{Cf}]/u.test(trimmed)) {
    throw new Error("Invalid ORCA_VAPID_SUBJECT: empty or contains whitespace");
  }
  if (trimmed.startsWith("mailto:")) {
    return validateMailtoSubject(trimmed);
  }
  if (trimmed.startsWith("https://")) {
    return validateHttpsSubject(trimmed);
  }
  throw new Error("Invalid ORCA_VAPID_SUBJECT: must start with https:// or mailto:");
}

function generateP256KeyPair(): VapidKeyPair {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" });
  if (
    typeof jwk.x !== "string" ||
    typeof jwk.y !== "string" ||
    typeof jwk.d !== "string"
  ) {
    throw new Error("Failed to export generated P-256 VAPID key pair");
  }
  const uncompressed = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ]);
  return {
    publicKey: uncompressed.toString("base64url"),
    privateKey: jwk.d,
  };
}

/**
 * Checks that `publicKey` (65-byte uncompressed P-256 point) and `privateKey`
 * (32-byte scalar) are unpadded base64url strings forming a matching pair.
 */
export function assertValidVapidKeyPair(pair: VapidKeyPair): VapidKeyPair {
  if (
    !UNPADDED_BASE64URL_PATTERN.test(pair.publicKey) ||
    !UNPADDED_BASE64URL_PATTERN.test(pair.privateKey)
  ) {
    throw new Error("VAPID keys must be unpadded base64url strings");
  }
  const pubBytes = Buffer.from(pair.publicKey, "base64url");
  const privBytes = Buffer.from(pair.privateKey, "base64url");
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
    throw new Error("VAPID public key must be a 65-byte uncompressed P-256 point");
  }
  if (privBytes.length !== 32) {
    throw new Error("VAPID private key must be a 32-byte P-256 scalar");
  }
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(privBytes);
  if (!ecdh.getPublicKey().equals(pubBytes)) {
    throw new Error("VAPID public and private keys do not match");
  }
  return pair;
}

function readEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const value = env[name]?.trim();
  return value !== undefined && value.length > 0 ? value : undefined;
}

function resolveConfiguredEnvKeys(
  env: Readonly<Record<string, string | undefined>>,
): VapidKeyPair | null {
  const privateKey = readEnvValue(env, ENV_PRIVATE_KEY);
  const publicKey = readEnvValue(env, ENV_PUBLIC_KEY);
  if (privateKey === undefined && publicKey === undefined) {
    return null;
  }
  if (privateKey === undefined || publicKey === undefined) {
    throw new Error(
      `Both ${ENV_PRIVATE_KEY} and ${ENV_PUBLIC_KEY} must be set together`,
    );
  }
  return assertValidVapidKeyPair({ publicKey, privateKey });
}

function isEnoentError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    err.code === "ENOENT"
  );
}

function readKeyPairFromFile(filePath: string): VapidKeyPair | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err: unknown) {
    if (isEnoentError(err)) return null;
    throw err;
  }
  const parsed = parseJson(raw, StoredVapidKeyFileSchema);
  return assertValidVapidKeyPair(parsed);
}

function writeKeyPairAtomic(filePath: string, pair: VapidKeyPair): void {
  const tempPath = `${filePath}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`;
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(tempPath, `${JSON.stringify(pair, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, filePath);
  } catch (err: unknown) {
    rmSync(tempPath, { force: true });
    throw err;
  }
}

export function createVapidKeyStore(
  options: VapidKeyStoreOptions,
): VapidKeyStore {
  const env = options.env ?? process.env;
  const rawSubject = readEnvValue(env, ENV_SUBJECT);
  const subject =
    rawSubject !== undefined
      ? validateVapidSubject(rawSubject)
      : DEFAULT_VAPID_SUBJECT;
  const envKeys = resolveConfiguredEnvKeys(env);
  const filePath = join(options.dataDir, VAPID_KEY_FILE_NAME);

  return {
    load(): VapidKeys {
      if (envKeys !== null) {
        return { ...envKeys, subject };
      }
      const existing = readKeyPairFromFile(filePath);
      if (existing !== null) {
        return { ...existing, subject };
      }
      const generated = generateP256KeyPair();
      writeKeyPairAtomic(filePath, generated);
      return { ...generated, subject };
    },
    rotate(): string {
      if (envKeys !== null) {
        throw new VapidEnvConfiguredError(
          `Cannot rotate VAPID keys configured via ${ENV_PRIVATE_KEY} and ${ENV_PUBLIC_KEY}`,
        );
      }
      const generated = generateP256KeyPair();
      writeKeyPairAtomic(filePath, generated);
      return generated.publicKey;
    },
  };
}
