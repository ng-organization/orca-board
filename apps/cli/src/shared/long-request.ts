import { request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { extractPortFromUrl } from "@orca-board/host-runtime";
import { assertOwnerCopyAllowed } from "./owner-copy-guard.ts";

export const DEFAULT_FETCH_HEADERS_TIMEOUT_MS = 300_000;
/** Matches OrchestrationMergeConfigSchema.pollIntervalSeconds maximum (600s). */
export const MAX_MERGE_POLL_INTERVAL_MS = 600_000;
export const DEFAULT_LONG_WAIT_GRACE_MS = 60_000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_BODY_TIMEOUT_MS = 30_000;
export const MAX_MERGE_WAIT_MINUTES = 1_440;
const DEFAULT_WAIT_ALL_TIMEOUT_SECONDS = 30;
const MAX_WAIT_ALL_TIMEOUT_SECONDS = 3_600;

const preConnectErrors = new WeakSet<object>();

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
  const safeGraceMs = Number.isFinite(graceMs) && graceMs > 0 ? Math.ceil(graceMs) : 0;
  if (procedure === "workGroups.merge") {
    if (readRecordField(input, "wait") === false) return null;
    const requested = readPositiveFiniteNumber(readRecordField(input, "waitMinutes"));
    const minutes = requested === null ? MAX_MERGE_WAIT_MINUTES : Math.min(requested, MAX_MERGE_WAIT_MINUTES);
    return Math.max(
      DEFAULT_FETCH_HEADERS_TIMEOUT_MS,
      Math.ceil(minutes * 60_000) + MAX_MERGE_POLL_INTERVAL_MS + safeGraceMs,
    );
  }
  if (procedure === "workGroups.waitAll") {
    const requested = readPositiveFiniteNumber(readRecordField(input, "timeoutSeconds"));
    const seconds = requested === null ? DEFAULT_WAIT_ALL_TIMEOUT_SECONDS : Math.min(requested, MAX_WAIT_ALL_TIMEOUT_SECONDS);
    return Math.max(DEFAULT_FETCH_HEADERS_TIMEOUT_MS, Math.ceil(seconds * 1_000) + safeGraceMs);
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

export function formatMergeQueueCheckCommand(pr: string): string {
  return `gh api graphql -f query='query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){state isInMergeQueue mergeQueueEntry{ state position } autoMergeRequest{ enabledAt }}}}' -f o=<owner> -f r=<repo> -F n=${pr}`;
}

export function isMidFlightDisconnectError(err: unknown): boolean {
  if (typeof err === "object" && err !== null && preConnectErrors.has(err)) return false;
  const directSyscall = readRecordField(err, "syscall");
  const causeSyscall = err instanceof Error ? readRecordField(err.cause, "syscall") : undefined;
  if (causeSyscall === "connect" || directSyscall === "connect") return false;
  const directCode = readErrorCode(err);
  const causeCode = err instanceof Error ? readErrorCode(err.cause) : null;
  const code = causeCode ?? directCode;
  if (code !== null && CONNECT_FAILED_ERROR_CODES.has(code)) return false;
  if (code !== null && MID_FLIGHT_DISCONNECT_CODES.has(code)) return true;
  if (directCode !== null && MID_FLIGHT_DISCONNECT_CODES.has(directCode)) return true;
  return false;
}

function wrapFetchError(err: Error, preConnect: boolean): TypeError {
  const wrapped = new TypeError("fetch failed", { cause: err });
  if (preConnect) preConnectErrors.add(wrapped);
  return wrapped;
}

function makeConnectTimeoutError(): TypeError {
  const cause = Object.assign(new Error("Connect Timeout Error"), {
    name: "ConnectTimeoutError",
    code: "UND_ERR_CONNECT_TIMEOUT",
    syscall: "connect",
  });
  return wrapFetchError(cause, true);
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

function clearTimer(timer: ReturnType<typeof setTimeout> | undefined): void {
  if (timer !== undefined) clearTimeout(timer);
}

interface ResponseReadHandlers {
  readonly res: IncomingMessage;
  readonly method: string;
  readonly bodyTimeoutMs: number;
  readonly setBodyTimer: (timer: ReturnType<typeof setTimeout> | undefined) => void;
  readonly rejectOnce: (err: Error) => void;
  readonly resolveOnce: (response: Response) => void;
}

function readResponse(handlers: ResponseReadHandlers): void {
  const { res, method, bodyTimeoutMs, setBodyTimer, rejectOnce, resolveOnce } = handlers;
  const status = res.statusCode ?? 500;
  const statusText = res.statusMessage ?? "";
  const headers = toWebHeaders(res.headers);
  const chunks: Buffer[] = [];
  let finished = false;
  let bodyTimer: ReturnType<typeof setTimeout> | undefined;

  const stopBodyTimer = (): void => {
    clearTimer(bodyTimer);
    bodyTimer = undefined;
    setBodyTimer(undefined);
  };
  const armBodyTimer = (): void => {
    clearTimer(bodyTimer);
    bodyTimer = setTimeout(() => {
      const err = makeBodyTimeoutError();
      res.destroy(err);
      rejectOnce(err);
    }, bodyTimeoutMs);
    setBodyTimer(bodyTimer);
  };

  armBodyTimer();
  res.on("data", (chunk: Buffer | string) => {
    armBodyTimer();
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  });
  res.on("error", (err: Error) => {
    stopBodyTimer();
    rejectOnce(wrapFetchError(err, false));
  });
  res.on("close", () => {
    stopBodyTimer();
    if (!finished) rejectOnce(makeSocketResetError("Response closed before completion"));
  });
  res.on("aborted", () => {
    stopBodyTimer();
    if (!finished) rejectOnce(makeSocketResetError("Response aborted before completion"));
  });
  res.on("end", () => {
    finished = true;
    stopBodyTimer();
    const body = isBodylessStatus(status, method) ? null : Buffer.concat(chunks);
    resolveOnce(new Response(body, { status, statusText, headers }));
  });
}

function sendNodeRequest(params: {
  readonly url: URL;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: Buffer | null;
  readonly signal: AbortSignal;
  readonly connectTimeoutMs: number;
  readonly headersTimeoutMs: number;
  readonly bodyTimeoutMs: number;
}): Promise<Response> {
  const isHttps = params.url.protocol === "https:";
  const requestFn = isHttps ? httpsRequest : httpRequest;
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let connected = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let headersTimer: ReturnType<typeof setTimeout> | undefined;
    let bodyTimer: ReturnType<typeof setTimeout> | undefined;
    let activeRes: IncomingMessage | undefined;
    const reqHolder: { current?: ClientRequest } = {};

    const cleanup = (): void => {
      clearTimer(connectTimer);
      connectTimer = undefined;
      clearTimer(headersTimer);
      headersTimer = undefined;
      clearTimer(bodyTimer);
      bodyTimer = undefined;
      params.signal.removeEventListener("abort", onAbort);
    };
    const markConnected = (): void => {
      if (connected) return;
      connected = true;
      clearTimer(connectTimer);
      connectTimer = undefined;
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
      const reason: unknown = params.signal.reason;
      const err = reason instanceof Error ? reason : new DOMException("The operation was aborted.", "AbortError");
      activeRes?.destroy(err);
      reqHolder.current?.destroy(err);
      rejectOnce(err);
    };

    if (params.signal.aborted) {
      onAbort();
      return;
    }
    params.signal.addEventListener("abort", onAbort, { once: true });

    // Keep the default globalAgent so NODE_USE_ENV_PROXY / setGlobalProxyFromEnv stay honored,
    // while clearing the agent socket idle timeout and sending Connection: close per request.
    const req = requestFn(params.url, { method: params.method, headers: params.headers }, (res) => {
      markConnected();
      clearTimer(headersTimer);
      headersTimer = undefined;
      activeRes = res;
      readResponse({
        res,
        method: params.method,
        bodyTimeoutMs: params.bodyTimeoutMs,
        setBodyTimer: (timer) => { bodyTimer = timer; },
        rejectOnce,
        resolveOnce,
      });
    });
    reqHolder.current = req;
    req.on("socket", (socket) => {
      socket.setTimeout(0);
      if (!socket.connecting && socket.remoteAddress !== undefined) {
        markConnected();
      } else {
        socket.once(isHttps ? "secureConnect" : "connect", markConnected);
      }
    });
    req.on("error", (err: Error) => {
      rejectOnce(wrapFetchError(err, !connected));
    });
    connectTimer = setTimeout(() => {
      if (connected) return;
      const err = makeConnectTimeoutError();
      req.destroy(err);
      rejectOnce(err);
    }, params.connectTimeoutMs);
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
  bodyTimeoutMs: number = DEFAULT_BODY_TIMEOUT_MS,
  connectTimeoutMs: number = DEFAULT_CONNECT_TIMEOUT_MS,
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
  if (headers["connection"] === undefined) {
    headers["connection"] = "close";
  }
  headers["accept-encoding"] = "identity";
  if (body !== null && headers["content-length"] === undefined) {
    headers["content-length"] = String(body.byteLength);
  } else if (body === null && (method === "POST" || method === "PUT" || method === "PATCH") && headers["content-length"] === undefined) {
    headers["content-length"] = "0";
  }
  return sendNodeRequest({
    url,
    method,
    headers,
    body,
    signal: effective.signal,
    connectTimeoutMs: Math.max(1, Math.ceil(connectTimeoutMs)),
    headersTimeoutMs: Math.max(1, Math.ceil(headersTimeoutMs)),
    bodyTimeoutMs: Math.max(1, Math.ceil(bodyTimeoutMs)),
  });
}
