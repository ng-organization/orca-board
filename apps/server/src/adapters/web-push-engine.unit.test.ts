import { createECDH, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DeviceIdSchema, DeviceNameSchema, parseJson } from "@orca-board/contract";
import { resolvePrivateGitleaksConfigFile } from "@orca-board/host-runtime";
import type { LeakScanResult } from "@orca-board/leak-scan";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ServerLogger } from "./logger.ts";
import {
  createPushPrivacyFilter,
  type PushLeakScanner,
  type PushPrivacyFilter,
  type PushPrivacyFilterInput,
  type PushPrivacyFilterOptions,
  type PushPrivacyFilterResult,
} from "./push-privacy-filter.ts";
import { createSqliteStore, type StoragePort } from "./sqlite-store.ts";
import {
  VAPID_KEY_FILE_NAME,
  assertValidVapidKeyPair,
  createVapidKeyStore,
  validateVapidSubject,
  type VapidKeyPair,
  type VapidKeyStore,
  type VapidKeyStoreOptions,
  type VapidKeys,
} from "./vapid-key-store.ts";
import {
  createVapidAuthorizationHeader,
  encryptWebPushPayload,
  type CreateVapidAuthorizationHeaderInput,
  type EncryptWebPushPayloadInput,
} from "./web-push-crypto.ts";
import {
  DEFAULT_CONSECUTIVE_FAILURE_ALERT_THRESHOLD,
  DEFAULT_INITIAL_BACKOFF_MS,
  DEFAULT_MAX_BACKOFF_MS,
  DEFAULT_PUSH_EXPIRATION_MS,
  DEFAULT_PUSH_REQUEST_TIMEOUT_MS,
  createPushDeliveryCoordinator,
  createWebPushSender,
  type PushDeliveryAlert,
  type PushDeliveryCoordinator,
  type PushDeliveryCoordinatorOptions,
  type PushFetchFn,
  type PushReceiptStore,
  type PushUrgency,
  type WebPushJob,
  type WebPushSendResult,
  type WebPushSender,
  type WebPushSenderOptions,
} from "./web-push-sender.ts";

const tempDirs: string[] = [];
const openStores: StoragePort[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const store of openStores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeVapidPair(): VapidKeyPair {
  const jwk = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" });
  const pub = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x ?? "", "base64url"), Buffer.from(jwk.y ?? "", "base64url")]);
  return { publicKey: pub.toString("base64url"), privateKey: jwk.d ?? "" };
}

function makeBrowserKeys(): { readonly p256dh: string; readonly auth: string } {
  const ecdh = createECDH("prime256v1");
  return { p256dh: ecdh.generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url") };
}

function makeWarnLogger(): {
  readonly logger: Pick<ServerLogger, "warn">;
  readonly warns: Array<{ readonly event: string; readonly fields: Readonly<Record<string, unknown>> | undefined }>;
} {
  const warns: Array<{ readonly event: string; readonly fields: Readonly<Record<string, unknown>> | undefined }> = [];
  return { warns, logger: { warn: (event, fields): void => { warns.push({ event, fields }); } } };
}

const ClaimsSchema = z.object({ aud: z.string(), exp: z.number(), sub: z.string() });

describe("vapid-key-store", () => {
  it("throws when only one env key is set and refuses rotate()", () => {
    const pair = makeVapidPair();
    const dataDir = freshDir("orca-vapid-unit-");
    expect(() => createVapidKeyStore({ dataDir, env: { ORCA_VAPID_PRIVATE_KEY: pair.privateKey } })).toThrow();
    expect(() => createVapidKeyStore({ dataDir, env: { ORCA_VAPID_PUBLIC_KEY: pair.publicKey } })).toThrow();
    const options: VapidKeyStoreOptions = { dataDir: freshDir("orca-vapid-env-"), env: { ORCA_VAPID_PRIVATE_KEY: pair.privateKey, ORCA_VAPID_PUBLIC_KEY: pair.publicKey } };
    const store: VapidKeyStore = createVapidKeyStore(options);
    const loaded: VapidKeys = store.load();
    expect(assertValidVapidKeyPair(loaded)).toEqual(loaded);
    expect(() => store.rotate()).toThrow();
  });

  it("validates subjects, mismatched pairs, and corrupted disk files", () => {
    expect(VAPID_KEY_FILE_NAME).toBe("vapid-key.json");
    expect(validateVapidSubject("mailto:ops@orca-board.dev")).toBe("mailto:ops@orca-board.dev");
    expect(validateVapidSubject("https://orca-board.dev")).toBe("https://orca-board.dev");
    for (const bad of ["", "http://orca-board.dev", "https://sub.example", "https://127.0.0.1", "mailto:ops@localhost", "mailto:ops@host.ts.net", "https://user:pass@orca-board.dev"]) {
      expect(() => validateVapidSubject(bad)).toThrow();
    }
    const [pairA, pairB] = [makeVapidPair(), makeVapidPair()];
    expect(() => assertValidVapidKeyPair({ publicKey: pairA.publicKey, privateKey: pairB.privateKey })).toThrow();
    const dataDir = freshDir("orca-vapid-corrupt-");
    writeFileSync(join(dataDir, VAPID_KEY_FILE_NAME), "{not-json", { mode: 0o600 });
    expect(() => createVapidKeyStore({ dataDir, env: {} }).load()).toThrow();
  });
});

describe("web-push-crypto", () => {
  it("encrypts with generated salt/key and caps VAPID jwt exp at 12 hours", () => {
    const keys = makeBrowserKeys();
    const plaintext = Buffer.from('{"title":"hello"}', "utf8");
    const input: EncryptWebPushPayloadInput = { plaintext, ...keys };
    const encrypted = encryptWebPushPayload(input);
    expect(encrypted.length).toBe(86 + plaintext.length + 1 + 16);
    expect([encrypted.readUInt32BE(16), encrypted.readUInt8(20), encrypted.readUInt8(21)]).toEqual([4096, 65, 0x04]);
    expect(() => encryptWebPushPayload({ plaintext: Buffer.from("a"), ...keys, recordSize: 10 })).toThrow();
    expect(() => encryptWebPushPayload({ plaintext: Buffer.from("a"), ...keys, salt: randomBytes(8) })).toThrow();
    const headerInput: CreateVapidAuthorizationHeaderInput = { endpoint: "https://web.push.apple.com/abc", ...makeVapidPair(), subject: "https://orca-board.dev", ttlSeconds: 999_999, nowSeconds: 1_800_000_000 };
    const header = createVapidAuthorizationHeader(headerInput);
    const jwt = header.slice("vapid t=".length, header.indexOf(", k="));
    expect(parseJson(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8"), ClaimsSchema)).toEqual({ aud: "https://web.push.apple.com", exp: 1_800_043_200, sub: "https://orca-board.dev" });
  });
});

it("web-push-sender sends TTL, Urgency, Topic and handles no-store expired alert", async () => {
  expect([DEFAULT_PUSH_EXPIRATION_MS, DEFAULT_PUSH_REQUEST_TIMEOUT_MS, DEFAULT_INITIAL_BACKOFF_MS, DEFAULT_MAX_BACKOFF_MS, DEFAULT_CONSECUTIVE_FAILURE_ALERT_THRESHOLD]).toEqual([300_000, 15_000, 1_000, 60_000, 3]);
  const captured: Array<{ readonly url: string; readonly init: RequestInit }> = [];
  const fetchFn: PushFetchFn = (url, init) => { captured.push({ url, init }); return Promise.resolve(new Response(null, { status: 201 })); };
  const vapid: VapidKeys = { ...makeVapidPair(), subject: "https://orca-board.dev" };
  const urgency: PushUrgency = "high";
  const options: WebPushSenderOptions = { fetch: fetchFn, vapid, now: () => 1_700_000_000_000 };
  const sender: WebPushSender = createWebPushSender(options);
  const job: WebPushJob = { deviceId: DeviceIdSchema.parse("dev:pushunit01"), endpoint: "https://web.push.apple.com/token1", keys: makeBrowserKeys(), payload: '{"ok":true}', expiresAtMs: 1_700_000_045_000, urgency, topic: "agent-1" };
  const result: WebPushSendResult = await sender.send(job);
  expect(result).toEqual({ status: "ok", httpStatus: 201, errorCode: null, attempts: 1 });
  expect(captured[0]?.init.redirect).toBe("manual");
  expect(captured[0]?.init.signal).toBeInstanceOf(AbortSignal);
  expect(captured[0]?.init.headers).toEqual(expect.objectContaining({ "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "45", Urgency: "high", Topic: "agent-1" }));
  const alerts: PushDeliveryAlert[] = [];
  const expiredSender = createWebPushSender({ fetch: () => Promise.resolve(new Response(null, { status: 410 })), vapid, now: () => 1_700_000_000_000, onDeliveryAlert: (alert) => alerts.push(alert) });
  const deviceId = DeviceIdSchema.parse("dev:pushunit03");
  expect((await expiredSender.deliver({ ...job, deviceId })).status).toBe("expired");
  expect(alerts).toEqual([{ deviceId, reason: "expired", consecutiveFailures: 1 }]);
});

it("web-push-sender aborts hanging fetch before absolute expiry and skips pre-expired jobs", async () => {
  const t0 = Date.parse("2026-12-20T12:00:00.000Z");
  vi.useFakeTimers({ now: t0 });
  const abortTimes: number[] = [];
  const requestedUrls: string[] = [];
  const hangingFetch: PushFetchFn = (url, init) => {
    requestedUrls.push(url);
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        abortTimes.push(Date.now() - t0);
        const reason: unknown = init.signal?.reason;
        reject(reason instanceof Error ? reason : new Error("aborted"));
      };
      if (init.signal === undefined || init.signal === null) {
        resolve(new Response(null, { status: 201 }));
        return;
      }
      init.signal.addEventListener("abort", onAbort, { once: true });
    });
  };
  const vapid: VapidKeys = { ...makeVapidPair(), subject: "https://orca-board.dev" };
  const sender = createWebPushSender({ fetch: hangingFetch, vapid, now: () => Date.now(), expirationMs: 2_500, requestTimeoutMs: 1_500, initialBackoffMs: 100 });
  const baseJob: WebPushJob = { deviceId: DeviceIdSchema.parse("dev:pushunit04"), endpoint: "https://web.push.apple.com/token4", keys: makeBrowserKeys(), payload: "{}" };

  const pending = sender.send(baseJob);
  await vi.runAllTimersAsync();
  const timedOut = await pending;
  expect(timedOut).toMatchObject({ status: "failed", httpStatus: null, errorCode: "timeout" });
  expect(requestedUrls.every((url) => url === baseJob.endpoint)).toBe(true);
  expect(abortTimes.length).toBeGreaterThanOrEqual(1);
  expect(abortTimes[0]).toBe(1_500);
  expect(Math.max(...abortTimes)).toBeLessThanOrEqual(2_500);

  let preExpiredCalls = 0;
  const preExpiredSender = createWebPushSender({ fetch: () => { preExpiredCalls += 1; return Promise.resolve(new Response(null, { status: 201 })); }, vapid, now: () => t0 });
  expect(await preExpiredSender.send({ ...baseJob, expiresAtMs: t0 })).toEqual({ status: "failed", httpStatus: null, errorCode: "expired_before_send", attempts: 0 });
  expect(preExpiredCalls).toBe(0);
});

it("web-push-sender supports HTTP-date Retry-After, TimeoutError retry, and coordinator", async () => {
  let clock = Date.parse("2026-12-20T12:00:00.000Z");
  const retryDate = new Date(clock + 12_000).toUTCString();
  const sleeps: number[] = [];
  const replies: Array<() => Promise<Response>> = [
    () => Promise.resolve(new Response(null, { status: 429, headers: { "retry-after": retryDate } })),
    () => { const err = new Error("timed out"); err.name = "TimeoutError"; return Promise.reject(err); },
    () => Promise.resolve(new Response(null, { status: 403 })),
  ];
  const sender = createWebPushSender({ fetch: () => (replies.shift() ?? (() => Promise.resolve(new Response(null, { status: 403 }))))(), vapid: { ...makeVapidPair(), subject: "https://orca-board.dev" }, now: () => clock, sleep: (ms) => { sleeps.push(ms); clock += ms; return Promise.resolve(); } });
  const alerts: PushDeliveryAlert[] = [];
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  openStores.push(store);
  const receiptStore: PushReceiptStore = store;
  const deviceId = DeviceIdSchema.parse("dev:pushunit02");
  const endpoint = "https://fcm.googleapis.com/fcm/send/unit2";
  const keys = makeBrowserKeys();
  store.savePairedDevice({ deviceId, tokenHash: "h2", name: DeviceNameSchema.parse("Phone"), pairedAt: new Date(clock).toISOString() });
  store.upsertPushSubscription({ deviceId, endpoint, keys, vapidPublicKey: makeVapidPair().publicKey, clientKind: "mobile", nowIso: new Date(clock).toISOString() });
  const coordinatorOptions: PushDeliveryCoordinatorOptions = { sender, store: receiptStore, now: () => clock, consecutiveFailureAlertThreshold: 1, onDeliveryAlert: (alert) => alerts.push(alert) };
  const coordinator: PushDeliveryCoordinator = createPushDeliveryCoordinator(coordinatorOptions);
  expect(await coordinator.deliver({ deviceId, endpoint, keys, payload: "{}" })).toEqual({ status: "failed", httpStatus: 403, errorCode: "http_403", attempts: 3 });
  expect(sleeps[0]).toBe(12_000);
  expect(alerts).toEqual([{ deviceId, reason: "consecutive_failures", consecutiveFailures: 1 }]);
});

it("push-privacy-filter caches by content+mtime and fails closed when configured scanner breaks", async () => {
  const homeDir = freshDir("orca-filter-unit-");
  const env = { HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, ".config") };
  const configPath = resolvePrivateGitleaksConfigFile({ env, homeDir });
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, '[[rules]]\nid = "r"\nregex = "(?i)claude"\n', { mode: 0o600 });
  let calls = 0;
  const scanLines: PushLeakScanner = (params) => {
    calls += 1;
    const findings = params.lines.filter((line) => line.text.toLowerCase().includes("claude")).map((line) => ({ category: "private_word" as const, ruleId: "r", location: line.location, isPathMatch: false }));
    const result: LeakScanResult = findings.length > 0 ? { kind: "leaks", findings } : { kind: "clean" };
    return Promise.resolve(result);
  };
  const options: PushPrivacyFilterOptions = { env, homeDir, privateConfigPath: configPath, scanLines };
  const filter: PushPrivacyFilter = createPushPrivacyFilter(options);
  const input: PushPrivacyFilterInput = { projectName: "orca-board", aiName: "Claude (team)", locale: "zh-CN" };
  const first: PushPrivacyFilterResult = await filter.filter(input);
  expect(first).toEqual({ projectName: "orca-board", aiName: "一个 AI", projectReplaced: false, aiReplaced: true });
  const afterFirst = calls;
  expect(await filter.filter({ ...input, locale: "en" })).toEqual({ projectName: "orca-board", aiName: "an AI", projectReplaced: false, aiReplaced: true });
  expect(calls).toBe(afterFirst);
  const later = new Date(Date.now() + 10_000);
  utimesSync(configPath, later, later);
  await filter.filter(input);
  expect(calls).toBeGreaterThan(afterFirst);

  const missingHome = freshDir("orca-filter-miss-");
  const { logger, warns } = makeWarnLogger();
  const miss = createPushPrivacyFilter({ env: { HOME: missingHome, XDG_CONFIG_HOME: join(missingHome, ".config") }, homeDir: missingHome, logger, scanLines });
  expect(await miss.filter({ projectName: "alpha", aiName: "Claude" })).toEqual({ projectName: "alpha", aiName: "Claude", projectReplaced: false, aiReplaced: false });
  const unreadableFilter = createPushPrivacyFilter({ privateConfigPath: missingHome, logger, scanLines });
  expect(await unreadableFilter.filter({ projectName: "secret-proj", aiName: "Claude", locale: "zh-CN" })).toEqual({ projectName: "一个项目", aiName: "一个 AI", projectReplaced: true, aiReplaced: true });
  for (const outcome of [
    () => Promise.resolve({ kind: "missing_binary" as const }),
    () => Promise.resolve({ kind: "error" as const, message: "secret-text" }),
    () => Promise.reject(new Error("secret-stack")),
  ]) {
    const f = createPushPrivacyFilter({ privateConfigPath: configPath, logger, scanLines: outcome });
    expect(await f.filter({ projectName: "secret-proj", aiName: "Claude", locale: "en" })).toEqual({ projectName: "a project", aiName: "an AI", projectReplaced: true, aiReplaced: true });
  }
  expect(warns.map((w) => w.fields?.["reason"])).toEqual(["private_config_missing", "private_config_unreadable", "missing_binary", "scanner_error", "scanner_exception"]);
  expect(JSON.stringify(warns)).not.toContain("secret-");
});
