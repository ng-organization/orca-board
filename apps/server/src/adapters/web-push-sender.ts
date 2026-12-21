import {
  isAllowedPushEndpointUrl,
  type DeviceId,
  type PushDeliveryStatus,
  type PushSubscriptionKeys,
} from "@orca-board/contract";
import type { StoragePort } from "./sqlite-store.ts";
import type { VapidKeys } from "./vapid-key-store.ts";
import {
  createVapidAuthorizationHeader,
  encryptWebPushPayload,
} from "./web-push-crypto.ts";

export const DEFAULT_PUSH_EXPIRATION_MS = 5 * 60_000;
export const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
export const DEFAULT_MAX_BACKOFF_MS = 60_000;
export const DEFAULT_CONSECUTIVE_FAILURE_ALERT_THRESHOLD = 3;

export type PushFetchFn = (url: string, init: RequestInit) => Promise<Response>;
export type PushUrgency = "very-low" | "low" | "normal" | "high";

export interface PushDeliveryAlert {
  readonly deviceId: DeviceId;
  readonly reason: "expired" | "consecutive_failures";
  readonly consecutiveFailures: number;
}

export interface WebPushJob {
  readonly deviceId: DeviceId;
  readonly endpoint: string;
  readonly keys: PushSubscriptionKeys;
  readonly payload: string;
  readonly expiresAtMs?: number;
  readonly urgency?: PushUrgency;
  readonly topic?: string;
}

export interface WebPushSendResult {
  readonly status: PushDeliveryStatus;
  readonly httpStatus: number | null;
  readonly errorCode: string | null;
  readonly attempts: number;
}

export type PushReceiptStore = Pick<StoragePort, "recordPushDeliveryReceipt">;

export interface WebPushSenderOptions {
  readonly fetch: PushFetchFn;
  readonly vapid: VapidKeys;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly expirationMs?: number;
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly consecutiveFailureAlertThreshold?: number;
  readonly store?: PushReceiptStore;
  readonly onDeliveryAlert?: (alert: PushDeliveryAlert) => void;
}

export interface PushDeliveryCoordinatorOptions {
  readonly sender: Pick<WebPushSender, "send">;
  readonly store?: PushReceiptStore;
  readonly now?: () => number;
  readonly consecutiveFailureAlertThreshold?: number;
  readonly onDeliveryAlert?: (alert: PushDeliveryAlert) => void;
}

export interface PushDeliveryCoordinator {
  deliver(job: WebPushJob): Promise<WebPushSendResult>;
}

export interface WebPushSender extends PushDeliveryCoordinator {
  send(job: WebPushJob): Promise<WebPushSendResult>;
}

type AttemptOutcome =
  | { readonly kind: "done"; readonly result: WebPushSendResult }
  | {
      readonly kind: "retry";
      readonly httpStatus: number | null;
      readonly errorCode: string;
      readonly retryAfterMs: number | null;
    };

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | null {
  if (headerValue === null) return null;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+$/u.test(trimmed)) return Number(trimmed) * 1000;
  const dateMs = Date.parse(trimmed);
  return Number.isNaN(dateMs) ? null : Math.max(0, dateMs - nowMs);
}

function classifyHttpResponse(
  response: Response,
  nowMs: number,
  attempts: number,
): AttemptOutcome {
  const status = response.status;
  if (status === 200 || status === 201) {
    return { kind: "done", result: { status: "ok", httpStatus: status, errorCode: null, attempts } };
  }
  if (status === 404 || status === 410) {
    return { kind: "done", result: { status: "expired", httpStatus: status, errorCode: `http_${String(status)}`, attempts } };
  }
  if (status >= 300 && status < 400) {
    return { kind: "done", result: { status: "failed", httpStatus: status, errorCode: "redirect_blocked", attempts } };
  }
  if (status === 429 || (status >= 500 && status < 600)) {
    return {
      kind: "retry",
      httpStatus: status,
      errorCode: `http_${String(status)}`,
      retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after"), nowMs),
    };
  }
  return { kind: "done", result: { status: "failed", httpStatus: status, errorCode: `http_${String(status)}`, attempts } };
}

function buildPushHeaders(
  authorization: string,
  ttlSeconds: number,
  job: WebPushJob,
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: authorization,
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    TTL: String(ttlSeconds),
  };
  if (job.urgency !== undefined) headers["Urgency"] = job.urgency;
  if (job.topic !== undefined) headers["Topic"] = job.topic;
  return headers;
}

function computeRetryDelayMs(
  attemptIndex: number,
  initialBackoffMs: number,
  maxBackoffMs: number,
  retryAfterMs: number | null,
): number {
  const expBackoff = Math.min(maxBackoffMs, initialBackoffMs * 2 ** attemptIndex);
  return Math.max(expBackoff, retryAfterMs ?? 0);
}

async function performSingleAttempt(
  fetchFn: PushFetchFn,
  vapid: VapidKeys,
  job: WebPushJob,
  encryptedBody: Buffer,
  ttlSeconds: number,
  nowMs: number,
  attempts: number,
): Promise<AttemptOutcome> {
  const authorization = createVapidAuthorizationHeader({
    endpoint: job.endpoint,
    publicKey: vapid.publicKey,
    privateKey: vapid.privateKey,
    subject: vapid.subject,
    nowSeconds: Math.floor(nowMs / 1000),
  });
  try {
    const response = await fetchFn(job.endpoint, {
      method: "POST",
      headers: buildPushHeaders(authorization, ttlSeconds, job),
      body: new Uint8Array(encryptedBody),
      redirect: "manual",
    });
    return classifyHttpResponse(response, nowMs, attempts);
  } catch (err: unknown) {
    const errorCode = err instanceof Error && err.name === "TimeoutError" ? "timeout" : "network_error";
    return { kind: "retry", httpStatus: null, errorCode, retryAfterMs: null };
  }
}

interface RetrySendConfig {
  readonly fetch: PushFetchFn;
  readonly vapid: VapidKeys;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly expirationMs: number;
  readonly initialBackoffMs: number;
  readonly maxBackoffMs: number;
}

async function sendWithRetries(
  config: RetrySendConfig,
  job: WebPushJob,
): Promise<WebPushSendResult> {
  if (!isAllowedPushEndpointUrl(job.endpoint)) {
    return { status: "failed", httpStatus: null, errorCode: "disallowed_endpoint", attempts: 0 };
  }
  const expiresAtMs = job.expiresAtMs ?? config.now() + config.expirationMs;
  const encryptedBody = encryptWebPushPayload({
    plaintext: Buffer.from(job.payload, "utf8"),
    p256dh: job.keys.p256dh,
    auth: job.keys.auth,
  });
  for (let attemptIndex = 0; ; attemptIndex += 1) {
    const attemptMs = config.now();
    const ttlSeconds = Math.max(1, Math.ceil((expiresAtMs - attemptMs) / 1000));
    const outcome = await performSingleAttempt(
      config.fetch,
      config.vapid,
      job,
      encryptedBody,
      ttlSeconds,
      attemptMs,
      attemptIndex + 1,
    );
    if (outcome.kind === "done") return outcome.result;
    const delayMs = computeRetryDelayMs(
      attemptIndex,
      config.initialBackoffMs,
      config.maxBackoffMs,
      outcome.retryAfterMs,
    );
    if (config.now() + delayMs >= expiresAtMs) {
      return { status: "failed", httpStatus: outcome.httpStatus, errorCode: outcome.errorCode, attempts: attemptIndex + 1 };
    }
    await config.sleep(delayMs);
  }
}

export function createPushDeliveryCoordinator(
  options: PushDeliveryCoordinatorOptions,
): PushDeliveryCoordinator {
  const now = options.now ?? (() => Date.now());
  const threshold = options.consecutiveFailureAlertThreshold ?? DEFAULT_CONSECUTIVE_FAILURE_ALERT_THRESHOLD;

  return {
    async deliver(job: WebPushJob): Promise<WebPushSendResult> {
      const result = await options.sender.send(job);
      if (options.store === undefined) {
        if (result.status === "expired") {
          options.onDeliveryAlert?.({ deviceId: job.deviceId, reason: "expired", consecutiveFailures: 1 });
        }
        return result;
      }
      const updated = options.store.recordPushDeliveryReceipt({
        deviceId: job.deviceId,
        endpoint: job.endpoint,
        status: result.status,
        attemptedAt: new Date(now()).toISOString(),
        httpStatus: result.httpStatus,
        errorCode: result.errorCode,
      });
      if (updated === null) return result;
      if (result.status === "expired") {
        options.onDeliveryAlert?.({ deviceId: job.deviceId, reason: "expired", consecutiveFailures: updated.consecutiveFailures });
      } else if (result.status === "failed" && updated.consecutiveFailures >= threshold) {
        options.onDeliveryAlert?.({
          deviceId: job.deviceId,
          reason: "consecutive_failures",
          consecutiveFailures: updated.consecutiveFailures,
        });
      }
      return result;
    },
  };
}

export function createWebPushSender(options: WebPushSenderOptions): WebPushSender {
  const config: RetrySendConfig = {
    fetch: options.fetch,
    vapid: options.vapid,
    now: options.now ?? (() => Date.now()),
    sleep: options.sleep ?? defaultSleep,
    expirationMs: options.expirationMs ?? DEFAULT_PUSH_EXPIRATION_MS,
    initialBackoffMs: options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS,
    maxBackoffMs: options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
  };
  const send = (job: WebPushJob): Promise<WebPushSendResult> => sendWithRetries(config, job);
  const coordinator = createPushDeliveryCoordinator({
    sender: { send },
    ...(options.store !== undefined ? { store: options.store } : {}),
    now: config.now,
    ...(options.consecutiveFailureAlertThreshold !== undefined
      ? { consecutiveFailureAlertThreshold: options.consecutiveFailureAlertThreshold }
      : {}),
    ...(options.onDeliveryAlert !== undefined ? { onDeliveryAlert: options.onDeliveryAlert } : {}),
  });
  return { send, deliver: (job) => coordinator.deliver(job) };
}
