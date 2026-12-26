import { request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { extractPortFromUrl } from "@orca-board/host-runtime";
import { assertOwnerCopyAllowed } from "./owner-copy-guard.ts";

export const DEFAULT_LONG_WAIT_GRACE_MS = 30_000;
export const MAX_MERGE_WAIT_MINUTES = 1_440;
const DEFAULT_WAIT_ALL_TIMEOUT_SECONDS = 30;
const MAX_WAIT_ALL_TIMEOUT_SECONDS = 3_600;
const MIN_BODY_TIMEOUT_MS = 30_000;

const CONNECT_FAILED_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
]);

const MID_FLIGHT_DISCONNECT_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

function readRecordField(value: unknown, field: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  for (const [key, entry] of Object.entries(value)) {
    if (key === field) return entry;
  }
  return undefined;
}

function readPositiveFiniteNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

function readErrorCode(err: unknown): string | null {
  const code = readRecordField(err, "code");
  return typeof code === "string" ? code : null;
}

export function isLongWaitMergeRequest(pathSegments: readonly string[], input: unknown): boolean {
  if (pathSegments.join(".") !== "workGroups.merge") return false;
  return readRecordField(input, "wait") !== false;
}

/**
 * Only `workGroups.merge` (when waiting) and `workGroups.waitAll` get extended client timeouts.
 * All other procedures, including `workGroups.wait`, keep the default request behavior.
 */
export function resolveLongWaitTimeoutMs(
  pathSegments: readonly string[],
  input: unknown,
  graceMs: number = DEFAULT_LONG_WAIT_GRACE_MS,
): number | null {
  const procedure = pathSegments.join(".");
  const safeGraceMs = Number.isFinite(graceMs) && graceMs > 0 ? graceMs : 0;
  if (procedure === "workGroups.merge") {
    if (readRecordField(input, "wait") === false) return null;
    const requested = readPositiveFiniteNumber(readRecordField(input, "waitMinutes"));
    const minutes = requested === null ? MAX_MERGE_WAIT_MINUTES : Math.min(requested, MAX_MERGE_WAIT_MINUTES);
    return Math.ceil(minutes * 60_000) + safeGraceMs;
  }
  if (procedure === "workGroups.waitAll") {
    const requested = readPositiveFiniteNumber(readRecordField(input, "timeoutSeconds"));
    const seconds = requested === null ? DEFAULT_WAIT_ALL_TIMEOUT_SECONDS : Math.min(requested, MAX_WAIT_ALL_TIMEOUT_SECONDS);
    return Math.ceil(seconds * 1_000) + safeGraceMs;
  }
  return null;
}

export function extractMergeTargetParams(input: unknown): { readonly groupId: string; readonly pr: string } {
  const rawGroupId = readRecordField(input, "groupId");
  const rawPr = readRecordField(input, "pr");
  const groupId = typeof rawGroupId === "string" && rawGroupId.trim().length > 0 ? rawGroupId.trim() : "<groupId>";
  const pr = typeof rawPr === "number" && Number.isInteger(rawPr) && rawPr > 0 ? String(rawPr) : "<pr>";
  return { groupId, pr };
}

export function isMidFlightDisconnectError(err: unknown): boolean {
  const directCode = readErrorCode(err);
  const causeCode = err instanceof Error ? readErrorCode(err.cause) : null;
  const code = causeCode ?? directCode;
  if (code !== null && CONNECT_FAILED_ERROR_CODES.has(code)) return false;
  if (code !== null && MID_FLIGHT_DISCONNECT_CODES.has(code)) return true;
  if (directCode !== null && MID_FLIGHT_DISCONNECT_CODES.has(directCode)) return true;
  return false;
}

function makeHeadersTimeoutError(): TypeError {
  const cause = Object.assign(new Error("Headers Timeout Error"), {
    name: "HeadersTimeoutError",
    code: "UND_ERR_HEADERS_TIMEOUT",
  });
  return new TypeError("fetch failed", { cause });
}

function makeBodyTimeoutError(): TypeError {
  const cause = Object.assign(new Error("Body Timeout Error"), {
    name: "BodyTimeoutError",
    code: "UND_ERR_BODY_TIMEOUT",
  });
  return new TypeError("fetch failed", { cause });
}

function makeSocketResetError(message: string): TypeError {
  const cause = Object.assign(new Error(message), { code: "ECONNRESET" });
  return new TypeError("fetch failed", { cause });
}

function toNodeHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function toWebHeaders(rawHeaders: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
      continue;
    }
    headers.set(key, value);
  }
  return headers;
}

function isBodylessStatus(status: number, method: string): boolean {
  return method === "HEAD" || status === 204 || status === 205 || status === 304;
}

function readResponse(
  res: IncomingMessage,
  method: string,
  bodyTimeoutMs: number,
  rejectOnce: (err: Error) => void,
  resolveOnce: (response: Response) => void,
): void {
  const status = res.statusCode ?? 500;
  const statusText = res.statusMessage ?? "";
  const headers = toWebHeaders(res.headers);
  const chunks: Buffer[] = [];
  let finished = false;
  let bodyTimer: ReturnType<typeof setTimeout> | undefined;

  const clearBodyTimer = (): void => {
    if (bodyTimer !== undefined) {
      clearTimeout(bodyTimer);
      bodyTimer = undefined;
    }
  };
  const armBodyTimer = (): void => {
    clearBodyTimer();
    bodyTimer = setTimeout(() => {
      const err = makeBodyTimeoutError();
      res.destroy(err);
      rejectOnce(err);
    }, bodyTimeoutMs);
  };

  armBodyTimer();
  res.on("data", (chunk: Buffer | string) => {
    armBodyTimer();
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  });
  res.on("error", (err: Error) => {
    clearBodyTimer();
    rejectOnce(new TypeError("fetch failed", { cause: err }));
  });
  res.on("aborted", () => {
    clearBodyTimer();
    if (!finished) rejectOnce(makeSocketResetError("Response aborted before completion"));
  });
  res.on("end", () => {
    finished = true;
    clearBodyTimer();
    const body = isBodylessStatus(status, method) ? null : Buffer.concat(chunks);
    resolveOnce(new Response(body, { status, statusText, headers }));
  });
}

function sendNodeRequest(params: {
  readonly url: URL;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: Buffer | null;
  readonly signal: AbortSignal | undefined;
  readonly headersTimeoutMs: number;
  readonly bodyTimeoutMs: number;
}): Promise<Response> {
  const requestFn = params.url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let headersTimer: ReturnType<typeof setTimeout> | undefined;
    const reqHolder: { current?: ClientRequest } = {};

    const cleanup = (): void => {
      if (headersTimer !== undefined) {
        clearTimeout(headersTimer);
        headersTimer = undefined;
      }
      if (params.signal !== undefined) params.signal.removeEventListener("abort", onAbort);
    };
    const rejectOnce = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const resolveOnce = (response: Response): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(response);
    };
    const onAbort = (): void => {
      const reason: unknown = params.signal?.reason;
      const err = reason instanceof Error ? reason : new DOMException("The operation was aborted.", "AbortError");
      reqHolder.current?.destroy(err);
      rejectOnce(err);
    };

    if (params.signal?.aborted === true) {
      onAbort();
      return;
    }
    if (params.signal !== undefined) params.signal.addEventListener("abort", onAbort, { once: true });

    // Disable Node's agent idle timeout (globalAgent defaults to 5000ms) and manage wait time explicitly.
    const req = requestFn(
      params.url,
      { method: params.method, headers: params.headers, agent: false },
      (res) => {
        if (headersTimer !== undefined) {
          clearTimeout(headersTimer);
          headersTimer = undefined;
        }
        readResponse(res, params.method, params.bodyTimeoutMs, rejectOnce, resolveOnce);
      },
    );
    reqHolder.current = req;
    req.on("socket", (socket) => {
      socket.setTimeout(0);
    });
    req.on("error", (err: Error) => {
      rejectOnce(new TypeError("fetch failed", { cause: err }));
    });
    headersTimer = setTimeout(() => {
      const err = makeHeadersTimeoutError();
      req.destroy(err);
      rejectOnce(err);
    }, params.headersTimeoutMs);

    if (params.body !== null) req.write(params.body);
    req.end();
  });
}

async function readRequestBody(request: Request, method: string): Promise<Buffer | null> {
  if (method === "GET" || method === "HEAD" || request.body === null) return null;
  const bytes = await request.arrayBuffer();
  return bytes.byteLength > 0 ? Buffer.from(bytes) : null;
}

export async function fetchWithHeadersTimeout(
  request: Request,
  init: RequestInit | undefined,
  headersTimeoutMs: number,
  bodyTimeoutMs: number = MIN_BODY_TIMEOUT_MS,
): Promise<Response> {
  const effective = init !== undefined ? new Request(request, init) : request;
  const port = extractPortFromUrl(effective.url);
  if (port !== null) {
    assertOwnerCopyAllowed({ ports: [port] });
  }
  const url = new URL(effective.url);
  const method = effective.method.toUpperCase();
  const body = await readRequestBody(effective, method);
  const headers = toNodeHeaders(effective.headers);
  if (body !== null && headers["content-length"] === undefined) {
    headers["content-length"] = String(body.byteLength);
  }
  const safeHeadersTimeoutMs = Math.max(1, Math.ceil(headersTimeoutMs));
  const safeBodyTimeoutMs = Math.max(1, Math.ceil(bodyTimeoutMs));
  return sendNodeRequest({
    url,
    method,
    headers,
    body,
    signal: init?.signal ?? request.signal,
    headersTimeoutMs: safeHeadersTimeoutMs,
    bodyTimeoutMs: safeBodyTimeoutMs,
  });
}
