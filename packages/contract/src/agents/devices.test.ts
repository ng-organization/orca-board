import { describe, expect, it } from "vitest";
import {
  ALL_AI_HINT_CODES,
  ALL_AI_HINT_I18N_KEYS,
  ALL_ERROR_CODES,
  ALL_ERROR_MESSAGE_I18N_KEYS,
  AllApiErrorSchema,
  COMMON_ERRORS,
  CreatePairingInputSchema,
  CreatePairingOutputSchema,
  DEVICE_NOT_FOUND_ERROR,
  DeviceIdSchema,
  DeviceNameSchema,
  DeviceSummarySchema,
  ERROR_EXIT_CATEGORIES,
  ERROR_EXIT_CATEGORY_VALUES,
  ExchangePairingInputSchema,
  ExchangePairingOutputSchema,
  ListDevicesOutputSchema,
  PAIRING_EXCHANGE_RATE_LIMIT,
  PAIRING_SHORT_CODE_ALPHABET,
  PAIRING_SHORT_CODE_LENGTH,
  PAIRING_TTL_SECONDS,
  PUBLIC_BOARD_SHELL_ASSETS,
  PairingShortCodeSchema,
  PublicBoardShellAssetSchema,
  RATE_LIMITED_ERROR,
  RevokeDeviceInputSchema,
  RevokeDeviceOutputSchema,
  UNAUTHENTICATED_API_PROCEDURES,
  UNAUTHENTICATED_SURFACE_POLICY,
  UNAUTHORIZED_CONTRACT_POLICY,
  formatPairingShortCode,
  normalizePairingShortCode,
} from "../index.ts";

const TS_PAIRED = "2026-12-06T12:00:00Z";
const TS_USED = "2026-12-06T13:30:00Z";
const TS_EXPIRES = "2026-12-06T12:03:00Z";
const VALID_TOKEN = "orca_dev_abcdefghijklmnopqrstuvwxyz0123456789";
const VALID_ONE_TIME_CODE = "abcDEF0123456789_-";
const DEVICE_A_ID = "dev:0194b8c2a1f04e7b";
const DEVICE_B_ID = "dev:phone_02-abcdef";
const DEVICE_A = { id: DEVICE_A_ID, name: "Phone 16", pairedAt: TS_PAIRED, lastUsedAt: TS_USED } as const;
const DEVICE_B = { id: DEVICE_B_ID, name: "Work Browser", pairedAt: TS_PAIRED, lastUsedAt: TS_PAIRED } as const;

const BAD_DEVICE_IDS = [
  "dev:short", "dev:", "m1:0194b8c2a1f04e7b", "dev:../etc/passwd",
  "dev:has space123", "dev:-leadingdash", "phone-hostname.ts.net",
] as const;

const BAD_DEVICE_NAMES = [
  "", "   ", " leading", "trailing ", "line1\nline2", "line1\rline2", "tab\tname",
  "null\u0000byte", "ansi\u001b[31mred", 'A\u001b]7501;{"state":"done"}\u0007B',
  "del\u007fchar", "c1\u009bctrl", "bidi\u202eoverride", "zero\u200bwidth", "line\u2028sep",
] as const;

const BAD_CANONICAL_CODES = [
  "W4HS-9K2M", "w4hs9k2m", "W4HS9K2", "W4HS9K2MX",
  "I4HS9K2M", "L4HS9K2M", "O4HS9K2M", "U4HS9K2M",
] as const;

const BAD_RAW_SHORT_CODES = [
  "", "W4HS-9K2", "W4HS-9K2M-X", "U4HS-9K2M", "W4HS_9K2M", "W4HS!9K2M",
] as const;

const BAD_EXCHANGE_INPUTS: readonly unknown[] = [
  { kind: "one_time_code", shortCode: "W4HS9K2M" },
  { kind: "short_code", code: VALID_ONE_TIME_CODE },
  { kind: "short_code", shortCode: "U4HS-9K2M" },
  { kind: "short_code", shortCode: "W4HS-9K2" },
  { kind: "one_time_code", code: "short" },
  { kind: "one_time_code", code: VALID_ONE_TIME_CODE, extra: true },
];

describe("device identifiers, names, and Crockford Base32 short codes", () => {
  it("validates opaque device IDs, clean names, and canonical 8-char Crockford Base32 codes", () => {
    expect(PAIRING_SHORT_CODE_ALPHABET).toHaveLength(32);
    expect(new Set(PAIRING_SHORT_CODE_ALPHABET).size).toBe(32);
    expect(PAIRING_SHORT_CODE_LENGTH).toBe(8);
    expect(PAIRING_TTL_SECONDS).toBe(180);
    expect(DeviceIdSchema.safeParse(DEVICE_A_ID).success).toBe(true);
    expect(DeviceIdSchema.safeParse(DEVICE_B_ID).success).toBe(true);
    expect(DeviceNameSchema.safeParse("iPhone 16 Pro").success).toBe(true);
    expect(DeviceNameSchema.safeParse("A").success).toBe(true);
    expect(PairingShortCodeSchema.safeParse("W4HS9K2M").success).toBe(true);
    expect(PairingShortCodeSchema.safeParse("01234567").success).toBe(true);
    expect(formatPairingShortCode("W4HS9K2M")).toBe("W4HS-9K2M");
    expect(normalizePairingShortCode("w4hs-9k2m")).toBe("W4HS9K2M");
    expect(normalizePairingShortCode("  w4hs 9k2m  ")).toBe("W4HS9K2M");
    expect(normalizePairingShortCode("iLoO-1234")).toBe("11001234");
  });

  it("rejects malformed device IDs, control/bidi/blank names, and invalid short codes", () => {
    for (const bad of BAD_DEVICE_IDS) expect(DeviceIdSchema.safeParse(bad).success).toBe(false);
    for (const bad of BAD_DEVICE_NAMES) expect(DeviceNameSchema.safeParse(bad).success).toBe(false);
    for (const bad of BAD_CANONICAL_CODES) expect(PairingShortCodeSchema.safeParse(bad).success).toBe(false);
    for (const bad of BAD_RAW_SHORT_CODES) expect(normalizePairingShortCode(bad)).toBeNull();
    expect(() => formatPairingShortCode("bad")).toThrow();
  });
});

describe("pairing create and exchange schemas", () => {
  const httpsPrefix = ["https", "://"].join("");
  const httpPrefix = ["http", "://"].join("");
  const host = "m1.tailnet.example";

  it("accepts valid pairing create (with https boardUrl or null) and both one_time_code and short_code exchanges", () => {
    expect(CreatePairingInputSchema.safeParse({}).success).toBe(true);
    expect(CreatePairingInputSchema.safeParse({ deviceName: "Tablet" }).success).toBe(true);
    expect(CreatePairingOutputSchema.safeParse({
      code: VALID_ONE_TIME_CODE, shortCode: "W4HS9K2M", expiresAt: TS_EXPIRES, ttlSeconds: PAIRING_TTL_SECONDS, boardUrl: null,
    }).success).toBe(true);
    expect(CreatePairingOutputSchema.safeParse({
      code: VALID_ONE_TIME_CODE, shortCode: "W4HS9K2M", expiresAt: TS_EXPIRES, ttlSeconds: PAIRING_TTL_SECONDS, boardUrl: `${httpsPrefix}${host}`,
    }).success).toBe(true);
    expect(CreatePairingOutputSchema.safeParse({
      code: VALID_ONE_TIME_CODE, shortCode: "W4HS9K2M", expiresAt: TS_EXPIRES, ttlSeconds: PAIRING_TTL_SECONDS, boardUrl: `${httpsPrefix}${host}:8443`,
    }).success).toBe(true);
    expect(ExchangePairingInputSchema.safeParse({
      kind: "one_time_code", code: VALID_ONE_TIME_CODE, deviceName: "Phone 16",
    }).success).toBe(true);
    expect(ExchangePairingInputSchema.safeParse({ kind: "short_code", shortCode: "W4HS9K2M" }).success).toBe(true);
    expect(ExchangePairingInputSchema.safeParse({ kind: "short_code", shortCode: "w4hs-9k2m" }).success).toBe(true);
    expect(ExchangePairingInputSchema.safeParse({ kind: "short_code", shortCode: "iLoO-1234" }).success).toBe(true);
    expect(ExchangePairingOutputSchema.safeParse({
      token: VALID_TOKEN, tokenType: "Bearer", identity: { kind: "owner" }, device: DEVICE_A, expiresAt: null,
    }).success).toBe(true);
  });

  it("rejects missing or non-https-origin boardUrl, mismatched exchange fields, non-owner identity, expiring device tokens, and extra fields", () => {
    expect(CreatePairingOutputSchema.safeParse({
      code: VALID_ONE_TIME_CODE, shortCode: "W4HS9K2M", expiresAt: TS_EXPIRES, ttlSeconds: PAIRING_TTL_SECONDS,
    }).success).toBe(false);
    const badBoardUrls = [
      `${httpPrefix}${host}`,
      `${httpPrefix}127.0.0.1:48120`,
      `${httpsPrefix}${host}/`,
      `${httpsPrefix}${host}/board`,
      `${httpsPrefix}${host}?x=1`,
      `${httpsPrefix}${host}#code=abc`,
      `${httpsPrefix}${host}:443`,
      `${httpsPrefix}M1.Tailnet.Example`,
      `${httpsPrefix}user:pass@${host}`,
      "",
    ];
    for (const badBoardUrl of badBoardUrls) {
      expect(CreatePairingOutputSchema.safeParse({
        code: VALID_ONE_TIME_CODE, shortCode: "W4HS9K2M", expiresAt: TS_EXPIRES, ttlSeconds: PAIRING_TTL_SECONDS, boardUrl: badBoardUrl,
      }).success).toBe(false);
    }
    for (const bad of BAD_EXCHANGE_INPUTS) expect(ExchangePairingInputSchema.safeParse(bad).success).toBe(false);
    expect(ExchangePairingOutputSchema.safeParse({
      token: VALID_TOKEN, tokenType: "Bearer", identity: { kind: "owner" }, device: DEVICE_A, expiresAt: TS_EXPIRES,
    }).success).toBe(false);
    expect(ExchangePairingOutputSchema.safeParse({
      token: VALID_TOKEN, tokenType: "Bearer",
      identity: { kind: "standalone_agent", machineCode: "m1", agentId: "m1:t1" },
      device: DEVICE_A, expiresAt: null,
    }).success).toBe(false);
  });
});

describe("device list and revoke schemas", () => {
  it("validates device summaries, list responses, and revoke payloads", () => {
    expect(DeviceSummarySchema.safeParse(DEVICE_A).success).toBe(true);
    expect(ListDevicesOutputSchema.safeParse({
      serverTime: TS_USED, currentDeviceId: DEVICE_A_ID, devices: [DEVICE_A, DEVICE_B],
    }).success).toBe(true);
    expect(ListDevicesOutputSchema.safeParse({
      serverTime: TS_USED, currentDeviceId: null, devices: [],
    }).success).toBe(true);
    expect(RevokeDeviceInputSchema.safeParse({ deviceId: DEVICE_A_ID }).success).toBe(true);
    expect(RevokeDeviceOutputSchema.safeParse({ deviceId: DEVICE_A_ID, revokedAt: TS_USED }).success).toBe(true);
  });

  it("rejects lastUsedAt earlier than pairedAt, duplicate devices, and dangling currentDeviceId", () => {
    expect(DeviceSummarySchema.safeParse({ ...DEVICE_A, pairedAt: TS_USED, lastUsedAt: TS_PAIRED }).success).toBe(false);
    expect(ListDevicesOutputSchema.safeParse({
      serverTime: TS_USED, currentDeviceId: DEVICE_A_ID, devices: [DEVICE_B],
    }).success).toBe(false);
    expect(ListDevicesOutputSchema.safeParse({
      serverTime: TS_USED, currentDeviceId: null, devices: [DEVICE_A, DEVICE_A],
    }).success).toBe(false);
  });
});

describe("Segment 2 errors and exit categories", () => {
  it("validates RATE_LIMITED, DEVICE_NOT_FOUND, i18n key maps, and exit-code categories", () => {
    expect(RATE_LIMITED_ERROR.RATE_LIMITED.data.safeParse({
      params: { retryAfterMs: 1000 }, retryable: true, aiHint: "retry_with_backoff",
    }).success).toBe(true);
    expect(RATE_LIMITED_ERROR.RATE_LIMITED.data.safeParse({
      params: { retryAfterMs: 0 }, retryable: true, aiHint: "retry_with_backoff",
    }).success).toBe(false);
    expect(DEVICE_NOT_FOUND_ERROR.DEVICE_NOT_FOUND.data.safeParse({
      params: { deviceId: DEVICE_A_ID }, retryable: false, aiHint: "verify_device_id",
    }).success).toBe(true);
    expect(DEVICE_NOT_FOUND_ERROR.DEVICE_NOT_FOUND.data.safeParse({
      params: { deviceId: "bad-id" }, retryable: false, aiHint: "verify_device_id",
    }).success).toBe(false);
    expect(AllApiErrorSchema.safeParse({
      code: "RATE_LIMITED", params: { retryAfterMs: 1000 }, retryable: true, aiHint: "retry_with_backoff",
    }).success).toBe(true);
    for (const code of ALL_ERROR_CODES) {
      expect(ALL_ERROR_MESSAGE_I18N_KEYS[code]).toBe(`errors.message.${code.toLowerCase()}`);
      expect(ERROR_EXIT_CATEGORY_VALUES).toContain(ERROR_EXIT_CATEGORIES[code]);
    }
    for (const hint of ALL_AI_HINT_CODES) {
      expect(ALL_AI_HINT_I18N_KEYS[hint]).toBe(`errors.hint.${hint}`);
    }
  });
});

describe("Segment 2 security policies", () => {
  it("declares pairing rate limit, complete shell assets, single unauthenticated endpoint, and 401 policy", () => {
    expect(PAIRING_EXCHANGE_RATE_LIMIT).toEqual({
      scope: "global", maxRequests: 1, windowSeconds: 1, invalidateOnFailure: false,
    });
    expect(PUBLIC_BOARD_SHELL_ASSETS).toEqual([
      "index_html", "manifest", "icons", "service_worker", "scripts", "styles", "fonts",
    ]);
    expect(UNAUTHENTICATED_API_PROCEDURES).toEqual(["pairing.exchange"]);
    expect(UNAUTHENTICATED_SURFACE_POLICY).toEqual({
      boardShellAssets: PUBLIC_BOARD_SHELL_ASSETS,
      exchangeProcedures: UNAUTHENTICATED_API_PROCEDURES,
      carriesBusinessData: false,
      trustsLoopbackOrProxyHeaders: false,
    });
    for (const asset of PUBLIC_BOARD_SHELL_ASSETS) {
      expect(PublicBoardShellAssetSchema.safeParse(asset).success).toBe(true);
    }
    expect(UNAUTHORIZED_CONTRACT_POLICY.httpStatus).toBe(COMMON_ERRORS.UNAUTHORIZED.status);
    expect(UNAUTHORIZED_CONTRACT_POLICY.errorCode).toBe(COMMON_ERRORS.UNAUTHORIZED.message);
  });
});
