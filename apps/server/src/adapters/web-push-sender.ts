import {
  isAllowedPushEndpointUrl,
  type DeviceId,
  type PushSubscriptionKeys,
} from "@orca-board/contract";
import type { StoragePort } from "./sqlite-store.ts";
import type { VapidKeys } from "./vapid-key-store.ts";
import { encryptWebPushPayload } from "./web-push-crypto.ts";
import {
  computeRetryDelayMs,
  performSinglePushAttempt,
  type PushFetchFn,
  type PushUrgency,
  type WebPushSendResult,
} from "./web-push-http.ts";

export const DEFAULT_PUSH_EXPIRATION_MS = 5 * 60_000;
export const DEFAULT_PUSH_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
export const DEFAULT_MAX_BACKOFF_MS = 60_000;
export const DEFAULT_CONSECUTIVE_FAILURE_ALERT_THRESHOLD = 3;

export type { PushFetchFn, PushUrgency, WebPushSendResult };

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

export type PushReceiptStore = Pick<StoragePort, "recordPushDeliveryReceipt">;

export interface WebPushSenderOptions {
  readonly fetch: PushFetchFn;
  readonly vapid: VapidKeys;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly expirationMs?: number;
  readonly requestTimeoutMs?: number;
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

interface RetrySendConfig {
  readonly fetch: PushFetchFn;
  readonly vapid: VapidKeys;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly expirationMs: number;
  readonly requestTimeoutMs: number;
  readonly initialBackoffMs: number;
  readonly maxBackoffMs: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function sendWithRetries(
  config: RetrySendConfig,
  job: WebPushJob,
): Promise<WebPushSendResult> {
  if (!isAllowedPushEndpointUrl(job.endpoint)) {
    return { status: "failed", httpStatus: null, errorCode: "disallowed_endpoint", attempts: 0 };
  }
  const expiresAtMs = job.expiresAtMs ?? config.now() + config.expirationMs;
  if (expiresAtMs <= config.now()) {
    return { status: "failed", httpStatus: null, errorCode: "expired_before_send", attempts: 0 };
  }
  const encryptedBody = encryptWebPushPayload({
    plaintext: Buffer.from(job.payload, "utf8"),
    p256dh: job.keys.p256dh,
    auth: job.keys.auth,
  });
  let lastHttpStatus: number | null = null;
  let lastErrorCode: string | null = "expired_before_send";
  for (let attemptIndex = 0; ; attemptIndex += 1) {
    const attemptMs = config.now();
    const remainingMs = expiresAtMs - attemptMs;
    if (remainingMs <= 0) {
      return { status: "failed", httpStatus: lastHttpStatus, errorCode: lastErrorCode, attempts: attemptIndex };
    }
    const outcome = await performSinglePushAttempt({
      fetchFn: config.fetch,
      vapid: config.vapid,
      target: job,
      encryptedBody,
      ttlSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
      timeoutMs: Math.min(config.requestTimeoutMs, Math.max(1, remainingMs)),
      nowMs: attemptMs,
      attempts: attemptIndex + 1,
    });
    if (outcome.kind === "done") return outcome.result;
    lastHttpStatus = outcome.httpStatus;
    lastErrorCode = outcome.errorCode;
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
    requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_PUSH_REQUEST_TIMEOUT_MS,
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
