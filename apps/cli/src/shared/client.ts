import { ORPCError, isDefinedError } from "@orpc/client";
import { OpenAPILink } from "@orpc/openapi-client/fetch";
import {
  AUTHORIZATION_HEADER,
  AllAiHintCodeSchema,
  AllErrorCodeSchema,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  ErrorParamsSchema,
  type AnyContractRouter,
  type BearerToken,
} from "@orca-board/contract";
import { z } from "zod";
import {
  DEFAULT_LONG_WAIT_GRACE_MS,
  extractMergeTargetParams,
  fetchWithHeadersTimeout,
  isLongWaitMergeRequest,
  isMidFlightDisconnectError,
  resolveLongWaitTimeoutMs,
} from "./long-request.ts";
import {
  CLI_DETAIL_I18N_KEYS,
  buildCliFailure,
  type CliFailure,
  type CliTranslator,
} from "./messages.ts";
import {
  OwnerCopyCollisionError,
  buildOwnerCopyGuardFailure,
  defaultCliFetch,
} from "./owner-copy-guard.ts";

export type CliFetchFn = (
  request: Request,
  init?: RequestInit,
) => Promise<Response>;

export interface OrcaClientOptions {
  readonly router: AnyContractRouter;
  readonly apiBaseUrl: string;
  readonly token: BearerToken;
  readonly contractVersion?: string;
  readonly fetchImpl?: CliFetchFn;
  readonly translator?: CliTranslator;
  readonly longRequestGraceMs?: number;
  readonly defaultHeadersTimeoutMs?: number;
}

const ContractErrorDataSchema = z.strictObject({
  params: ErrorParamsSchema,
  retryable: z.boolean(),
  aiHint: AllAiHintCodeSchema,
  explained: z.boolean().optional(),
});

const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function extractErrorCode(err: unknown): string | null {
  if (typeof err !== "object" || err === null) {
    return null;
  }
  for (const [key, value] of Object.entries(err)) {
    if (key === "code" && typeof value === "string") {
      return value;
    }
  }
  return null;
}

function isNetworkUnavailableError(err: unknown): boolean {
  if (err instanceof ORPCError) {
    return false;
  }
  const directCode = extractErrorCode(err);
  if (directCode !== null && NETWORK_ERROR_CODES.has(directCode)) {
    return true;
  }
  if (err instanceof Error) {
    const causeCode = extractErrorCode(err.cause);
    if (causeCode !== null && NETWORK_ERROR_CODES.has(causeCode)) {
      return true;
    }
    if (err instanceof TypeError && /fetch failed/iu.test(err.message)) {
      return true;
    }
  }
  return false;
}

function mapStatusToFallbackCode(
  status: number,
):
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "CONTRACT_VERSION_MISMATCH"
  | "INVALID_INPUT"
  | "RATE_LIMITED"
  | "BACKEND_UNAVAILABLE"
  | "INTERNAL_ERROR" {
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 426) return "CONTRACT_VERSION_MISMATCH";
  if (status === 429) return "RATE_LIMITED";
  if (status === 400 || status === 422) return "INVALID_INPUT";
  if (status === 502 || status === 503 || status === 504) return "BACKEND_UNAVAILABLE";
  return "INTERNAL_ERROR";
}

function mapFallbackHint(
  code:
    | "UNAUTHORIZED"
    | "FORBIDDEN"
    | "CONTRACT_VERSION_MISMATCH"
    | "INVALID_INPUT"
    | "RATE_LIMITED"
    | "BACKEND_UNAVAILABLE"
    | "INTERNAL_ERROR",
): "check_credentials" | "request_owner_action" | "restart_cli" | "fix_input" | "retry_with_backoff" | "report_internal_error" {
  switch (code) {
    case "UNAUTHORIZED":
      return "check_credentials";
    case "FORBIDDEN":
      return "request_owner_action";
    case "CONTRACT_VERSION_MISMATCH":
      return "restart_cli";
    case "INVALID_INPUT":
      return "fix_input";
    case "RATE_LIMITED":
    case "BACKEND_UNAVAILABLE":
      return "retry_with_backoff";
    case "INTERNAL_ERROR":
      return "report_internal_error";
  }
}

export function normalizeTransportError(
  err: unknown,
  endpoint: string,
  translator?: CliTranslator,
): CliFailure {
  if (err instanceof OwnerCopyCollisionError) {
    return buildOwnerCopyGuardFailure(err.collisions, translator);
  }
  if (isDefinedError(err) || err instanceof ORPCError) {
    const parsedCode = AllErrorCodeSchema.safeParse(err.code);
    const parsedData = ContractErrorDataSchema.safeParse(err.data);
    if (parsedCode.success && parsedData.success) {
      return buildCliFailure({
        code: parsedCode.data,
        params: parsedData.data.params,
        retryable: parsedData.data.retryable,
        aiHint: parsedData.data.aiHint,
        ...(translator !== undefined ? { translator } : {}),
      });
    }
    const fallbackCode = mapStatusToFallbackCode(err.status);
    return buildCliFailure({
      code: fallbackCode,
      params: { status: err.status },
      retryable:
        fallbackCode === "BACKEND_UNAVAILABLE" ||
        fallbackCode === "RATE_LIMITED",
      aiHint: mapFallbackHint(fallbackCode),
      ...(translator !== undefined ? { translator } : {}),
    });
  }

  if (isNetworkUnavailableError(err)) {
    return buildCliFailure({
      code: "BACKEND_UNAVAILABLE",
      params: { startCommand: "orca serve", endpoint },
      retryable: true,
      aiHint: "retry_with_backoff",
      detailKey: CLI_DETAIL_I18N_KEYS.BACKEND_NOT_RUNNING,
      ...(translator !== undefined ? { translator } : {}),
    });
  }

  return buildCliFailure({
    code: "INTERNAL_ERROR",
    params: {},
    retryable: false,
    aiHint: "report_internal_error",
    ...(translator !== undefined ? { translator } : {}),
  });
}

export type RpcCallResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly failure: CliFailure };

export function createOrcaOpenApiLink(
  options: OrcaClientOptions,
): OpenAPILink<Record<string, never>> {
  const version = options.contractVersion ?? CONTRACT_VERSION;
  const fetchFn = options.fetchImpl ?? defaultCliFetch;
  return new OpenAPILink(options.router, {
    url: options.apiBaseUrl,
    headers: () => ({
      [AUTHORIZATION_HEADER]: `Bearer ${options.token}`,
      [CONTRACT_VERSION_HEADER]: version,
    }),
    fetch: (request, init) => fetchFn(request, init),
  });
}

/** Their `INVALID_INPUT` says which two devices a name points at and how to fix it; other failures stay generic. */
const DEVICE_REFUSING_PROCEDURES: ReadonlySet<string> = new Set([
  "agents.launch", "workGroups.spawn", "workGroups.checkDevice", "slots.release",
]);

/**
 * Only launching a lead, a dispatcher or a side task words its failures for people. Messages of every other procedure may still hold
 * raw error text and local paths, and so may `start` when it only registers a lead terminal that already runs.
 */
function wordsFailuresForPeople(pathSegments: readonly string[], input: unknown, code: string): boolean {
  const procedure = pathSegments.join(".");
  if (DEVICE_REFUSING_PROCEDURES.has(procedure)) return code === "INVALID_INPUT";
  if (procedure === "workGroups.dispatch" || procedure === "side.start") return true;
  return procedure === "workGroups.start" && !(typeof input === "object" && input !== null && "leadTerminalId" in input);
}

function hasExplainedMessage(err: unknown): boolean {
  if (!isDefinedError(err) && !(err instanceof ORPCError)) return false;
  const parsed = ContractErrorDataSchema.safeParse(err.data);
  return parsed.success && parsed.data.explained === true;
}

/** The bare error code as message means the backend had nothing to add to the generic sentence. */
function withServerMessage(failure: CliFailure, err: unknown): CliFailure {
  const { error } = failure.envelope;
  if (!(err instanceof ORPCError) || err.code !== error.code || err.message.length === 0 || err.message === error.code) return failure;
  return { ...failure, envelope: { error: { ...error, message: err.message } } };
}

function selectProcedureFetch(
  options: OrcaClientOptions,
  pathSegments: readonly string[],
  input: unknown,
): CliFetchFn | undefined {
  if (options.fetchImpl !== undefined) return options.fetchImpl;
  const graceMs = options.longRequestGraceMs ?? DEFAULT_LONG_WAIT_GRACE_MS;
  const longWaitTimeoutMs = resolveLongWaitTimeoutMs(pathSegments, input, graceMs);
  if (longWaitTimeoutMs !== null) {
    return (request, init) => fetchWithHeadersTimeout(request, init, longWaitTimeoutMs, Math.max(graceMs, 30_000));
  }
  if (options.defaultHeadersTimeoutMs !== undefined) {
    const defaultTimeoutMs = options.defaultHeadersTimeoutMs;
    return (request, init) => fetchWithHeadersTimeout(request, init, defaultTimeoutMs, defaultTimeoutMs);
  }
  return undefined;
}

export async function callContractProcedure(
  options: OrcaClientOptions,
  pathSegments: readonly string[],
  input: unknown,
): Promise<RpcCallResult<unknown>> {
  const fetchImpl = selectProcedureFetch(options, pathSegments, input);
  const link = createOrcaOpenApiLink(fetchImpl !== undefined ? { ...options, fetchImpl } : options);
  try {
    const data = await link.call(pathSegments, input, { context: {} });
    return { ok: true, data };
  } catch (err: unknown) {
    if (isLongWaitMergeRequest(pathSegments, input) && isMidFlightDisconnectError(err)) {
      const target = extractMergeTargetParams(input);
      return {
        ok: false,
        failure: buildCliFailure({
          code: "BACKEND_UNAVAILABLE",
          params: { endpoint: options.apiBaseUrl, groupId: target.groupId, pr: target.pr },
          retryable: false,
          aiHint: "retry_with_backoff",
          detailKey: CLI_DETAIL_I18N_KEYS.MERGE_CONNECTION_LOST,
          ...(options.translator !== undefined ? { translator: options.translator } : {}),
        }),
      };
    }
    const failure = normalizeTransportError(err, options.apiBaseUrl, options.translator);
    const showMessage = hasExplainedMessage(err) || wordsFailuresForPeople(pathSegments, input, failure.envelope.error.code);
    return { ok: false, failure: showMessage ? withServerMessage(failure, err) : failure };
  }
}

export async function callParsedContractProcedure<T>(
  options: OrcaClientOptions,
  pathSegments: readonly string[],
  input: unknown,
  outputSchema: z.ZodType<T>,
): Promise<RpcCallResult<T>> {
  const rpcResult = await callContractProcedure(options, pathSegments, input);
  if (!rpcResult.ok) {
    return rpcResult;
  }
  const parsed = outputSchema.safeParse(rpcResult.data);
  if (!parsed.success) {
    return {
      ok: false,
      failure: buildCliFailure({
        code: "INTERNAL_ERROR",
        params: {},
        retryable: false,
        aiHint: "report_internal_error",
        ...(options.translator !== undefined ? { translator: options.translator } : {}),
      }),
    };
  }
  return { ok: true, data: parsed.data };
}
