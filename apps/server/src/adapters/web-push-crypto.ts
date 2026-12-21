import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign,
} from "node:crypto";
import {
  assertValidVapidKeyPair,
  validateVapidSubject,
} from "./vapid-key-store.ts";

const DEFAULT_RECORD_SIZE = 4096;
const MIN_RECORD_SIZE = 18;
const MAX_VAPID_EXPIRATION_SECONDS = 12 * 60 * 60;
const P256_UNCOMPRESSED_BYTES = 65;
const P256_SCALAR_BYTES = 32;
const AUTH_SECRET_BYTES = 16;
const SALT_BYTES = 16;
const CEK_BYTES = 16;
const NONCE_BYTES = 12;
const LAST_RECORD_DELIMITER = 0x02;

const WEBPUSH_INFO_PREFIX = Buffer.from("WebPush: info\0", "utf8");
const CEK_INFO = Buffer.from("Content-Encoding: aes128gcm\0", "utf8");
const NONCE_INFO = Buffer.from("Content-Encoding: nonce\0", "utf8");
const JWT_HEADER_SEGMENT = Buffer.from(
  JSON.stringify({ typ: "JWT", alg: "ES256" }),
  "utf8",
).toString("base64url");

export interface EncryptWebPushPayloadInput {
  readonly plaintext: Uint8Array;
  readonly p256dh: string;
  readonly auth: string;
  readonly salt?: Uint8Array;
  readonly asPrivateKey?: Uint8Array;
  readonly asPublicKey?: Uint8Array;
  readonly recordSize?: number;
}

export interface CreateVapidAuthorizationHeaderInput {
  readonly endpoint: string;
  readonly publicKey: string;
  readonly privateKey: string;
  readonly subject: string;
  readonly ttlSeconds?: number;
  readonly nowSeconds?: number;
}

function toBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function decodeExactBase64Url(
  value: string,
  expectedLength: number,
  label: string,
): Buffer {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new Error(`${label} must be an unpadded base64url string`);
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.length !== expectedLength) {
    throw new Error(
      `${label} must decode to ${String(expectedLength)} bytes, got ${String(decoded.length)}`,
    );
  }
  return decoded;
}

function prepareEphemeralKeys(
  asPrivateKey: Uint8Array | undefined,
  asPublicKey: Uint8Array | undefined,
  uaPublic: Buffer,
): { readonly sharedSecret: Buffer; readonly asPublic: Buffer } {
  const ecdh = createECDH("prime256v1");
  let asPublic: Buffer;
  if (asPrivateKey !== undefined) {
    const privBuf = toBuffer(asPrivateKey);
    if (privBuf.length !== P256_SCALAR_BYTES) {
      throw new Error("asPrivateKey must be 32 bytes");
    }
    ecdh.setPrivateKey(privBuf);
    const derived = ecdh.getPublicKey();
    if (asPublicKey !== undefined) {
      const provided = toBuffer(asPublicKey);
      if (provided.length !== P256_UNCOMPRESSED_BYTES || !derived.equals(provided)) {
        throw new Error("asPublicKey does not match asPrivateKey");
      }
      asPublic = provided;
    } else {
      asPublic = derived;
    }
  } else {
    asPublic = ecdh.generateKeys();
  }
  return {
    sharedSecret: ecdh.computeSecret(uaPublic),
    asPublic,
  };
}

function buildAes128GcmHeader(
  salt: Buffer,
  recordSize: number,
  asPublic: Buffer,
): Buffer {
  const header = Buffer.allocUnsafe(SALT_BYTES + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(recordSize, SALT_BYTES);
  header.writeUInt8(asPublic.length, SALT_BYTES + 4);
  asPublic.copy(header, SALT_BYTES + 5);
  return header;
}

/**
 * Encrypts a single-record Web Push payload per RFC 8291 (`aes128gcm`),
 * returning the 86-byte content-coding header followed by the encrypted record.
 */
export function encryptWebPushPayload(
  input: EncryptWebPushPayloadInput,
): Buffer {
  const uaPublic = decodeExactBase64Url(
    input.p256dh,
    P256_UNCOMPRESSED_BYTES,
    "p256dh",
  );
  if (uaPublic[0] !== 0x04) {
    throw new Error("p256dh must be an uncompressed P-256 public key");
  }
  const authSecret = decodeExactBase64Url(
    input.auth,
    AUTH_SECRET_BYTES,
    "auth",
  );
  const salt =
    input.salt !== undefined ? toBuffer(input.salt) : randomBytes(SALT_BYTES);
  if (salt.length !== SALT_BYTES) {
    throw new Error(`salt must be ${String(SALT_BYTES)} bytes`);
  }
  const recordSize = input.recordSize ?? DEFAULT_RECORD_SIZE;
  const plaintext = toBuffer(input.plaintext);
  if (
    !Number.isInteger(recordSize) ||
    recordSize < MIN_RECORD_SIZE ||
    recordSize > 0xffffffff ||
    plaintext.length + 1 + 16 > recordSize
  ) {
    throw new Error("Invalid recordSize for Web Push payload encryption");
  }

  const { sharedSecret, asPublic } = prepareEphemeralKeys(
    input.asPrivateKey,
    input.asPublicKey,
    uaPublic,
  );
  const keyInfo = Buffer.concat([WEBPUSH_INFO_PREFIX, uaPublic, asPublic]);
  const ikm = Buffer.from(
    hkdfSync("sha256", sharedSecret, authSecret, keyInfo, P256_SCALAR_BYTES),
  );
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, CEK_INFO, CEK_BYTES));
  const nonce = Buffer.from(
    hkdfSync("sha256", ikm, salt, NONCE_INFO, NONCE_BYTES),
  );

  const paddedPlaintext = Buffer.concat([
    plaintext,
    Buffer.from([LAST_RECORD_DELIMITER]),
  ]);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(paddedPlaintext),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return Buffer.concat([
    buildAes128GcmHeader(salt, recordSize, asPublic),
    ciphertext,
  ]);
}

function buildVapidPrivateKeyObject(publicKey: string, privateKey: string) {
  assertValidVapidKeyPair({ publicKey, privateKey });
  const pubBytes = Buffer.from(publicKey, "base64url");
  return createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: pubBytes.subarray(1, 33).toString("base64url"),
      y: pubBytes.subarray(33, 65).toString("base64url"),
      d: privateKey,
    },
    format: "jwk",
  });
}

function parseEndpointOrigin(endpoint: string): string {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch (err: unknown) {
    if (err instanceof TypeError) {
      throw new Error("Invalid push endpoint URL for VAPID aud claim", {
        cause: err,
      });
    }
    throw err;
  }
  return parsed.origin;
}

/**
 * Generates an RFC 8292 `Authorization: vapid t=<jwt>, k=<publicKey>` header
 * using an IEEE P1363 raw 64-byte ES256 signature.
 */
export function createVapidAuthorizationHeader(
  input: CreateVapidAuthorizationHeaderInput,
): string {
  const subject = validateVapidSubject(input.subject);
  const aud = parseEndpointOrigin(input.endpoint);
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const requestedTtl = input.ttlSeconds ?? MAX_VAPID_EXPIRATION_SECONDS;
  const lifetime = Math.min(
    MAX_VAPID_EXPIRATION_SECONDS,
    Math.max(1, Math.floor(requestedTtl)),
  );
  const claimsSegment = Buffer.from(
    JSON.stringify({ aud, exp: nowSeconds + lifetime, sub: subject }),
    "utf8",
  ).toString("base64url");
  const signingInput = `${JWT_HEADER_SEGMENT}.${claimsSegment}`;
  const keyObject = buildVapidPrivateKeyObject(input.publicKey, input.privateKey);
  const signature = sign(
    "sha256",
    Buffer.from(signingInput, "utf8"),
    { key: keyObject, dsaEncoding: "ieee-p1363" },
  );
  return `vapid t=${signingInput}.${signature.toString("base64url")}, k=${input.publicKey}`;
}
