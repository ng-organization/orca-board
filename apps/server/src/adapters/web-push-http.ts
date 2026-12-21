import type { PushDeliveryStatus, PushSubscriptionKeys } from "@orca-board/contract";
import type { VapidKeys } from "./vapid-key-store.ts";
import { createVapidAuthorizationHeader } from "./web-push-crypto.ts";

export type PushFetchFn = (url: string, init: RequestInit) => Promise<Response>;
export type PushUrgency = "very-low" | "low" | "normal" | "high";

interface WebPushHttpTarget {
  readonly endpoint: string;
  readonly keys: PushSubscriptionKeys;
  readonly urgency?: PushUrgency;
  readonly topic?: string;
}

export interface WebPushSendResult {
  readonly status: PushDeliveryStatus;
  readonly httpStatus: number | null;
  readonly errorCode: string | null;
  readonly attempts: number;
}

export type AttemptOutcome =
  | { readonly kind: "done"; readonly result: WebPushSendResult }
  | {
      readonly kind: "retry";
      readonly httpStatus: number | null;
      readonly errorCode: string;
      readonly retryAfterMs: number | null;
    };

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
    return {
      kind: "done",
      result: { status: "ok", httpStatus: status, errorCode: null, attempts },
    };
  }
  if (status === 404 || status === 410) {
    return {
      kind: "done",
      result: {
        status: "expired",
        httpStatus: status,
        errorCode: `http_${String(status)}`,
        attempts,
      },
    };
  }
  if (status >= 300 && status < 400) {
    return {
      kind: "done",
      result: {
        status: "failed",
        httpStatus: status,
        errorCode: "redirect_blocked",
        attempts,
      },
    };
  }
  if (status === 429 || (status >= 500 && status < 600)) {
    return {
      kind: "retry",
      httpStatus: status,
      errorCode: `http_${String(status)}`,
      retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after"), nowMs),
    };
  }
  return {
    kind: "done",
    result: {
      status: "failed",
      httpStatus: status,
      errorCode: `http_${String(status)}`,
      attempts,
    },
  };
}

function buildPushHeaders(
  authorization: string,
  ttlSeconds: number,
  target: WebPushHttpTarget,
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: authorization,
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    TTL: String(ttlSeconds),
  };
  if (target.urgency !== undefined) headers["Urgency"] = target.urgency;
  if (target.topic !== undefined) headers["Topic"] = target.topic;
  return headers;
}

export function computeRetryDelayMs(
  attemptIndex: number,
  initialBackoffMs: number,
  maxBackoffMs: number,
  retryAfterMs: number | null,
): number {
  const expBackoff = Math.min(maxBackoffMs, initialBackoffMs * 2 ** attemptIndex);
  return Math.max(expBackoff, retryAfterMs ?? 0);
}

function createTimeoutError(): Error {
  const err = new Error("Web Push request timed out");
  err.name = "TimeoutError";
  return err;
}

function isTimeoutError(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

export interface SingleAttemptParams {
  readonly fetchFn: PushFetchFn;
  readonly vapid: VapidKeys;
  readonly target: WebPushHttpTarget;
  readonly encryptedBody: Buffer;
  readonly ttlSeconds: number;
  readonly timeoutMs: number;
  readonly nowMs: number;
  readonly attempts: number;
}

export async function performSinglePushAttempt(
  params: SingleAttemptParams,
): Promise<AttemptOutcome> {
  const authorization = createVapidAuthorizationHeader({
    endpoint: params.target.endpoint,
    publicKey: params.vapid.publicKey,
    privateKey: params.vapid.privateKey,
    subject: params.vapid.subject,
    nowSeconds: Math.floor(params.nowMs / 1000),
  });
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(createTimeoutError());
  }, Math.max(1, params.timeoutMs));
  try {
    const response = await params.fetchFn(params.target.endpoint, {
      method: "POST",
      headers: buildPushHeaders(authorization, params.ttlSeconds, params.target),
      body: new Uint8Array(params.encryptedBody),
      redirect: "manual",
      signal: controller.signal,
    });
    return classifyHttpResponse(response, params.nowMs, params.attempts);
  } catch (err: unknown) {
    const errorCode = isTimeoutError(err, controller.signal)
      ? "timeout"
      : "network_error";
    return { kind: "retry", httpStatus: null, errorCode, retryAfterMs: null };
  } finally {
    clearTimeout(timer);
  }
}
