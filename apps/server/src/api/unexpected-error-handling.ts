import {
  API_PREFIX,
  type RecentErrorEntry,
  type SendTerminalScreenInput,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { ORPCError, ValidationError } from "@orpc/server";
import type { AuthenticatedCredential } from "../service/auth-service.ts";
import type { BoardService } from "../service/board-service.ts";
import {
  createRecentErrorsService,
  type RecentErrorsService,
  type UnexpectedErrorLogger,
} from "../service/recent-errors-service.ts";
import { mapSegment3ValidationError, throwReadTerminalError } from "./segment3-handlers.ts";

export interface InternalErrorTrackingOptions {
  readonly step: string;
  readonly error: unknown;
  readonly event?: string;
  readonly logger?: UnexpectedErrorLogger;
  readonly recentErrors?: RecentErrorsService;
}

interface StreamErrorTrackingOptions {
  readonly step: string;
  readonly error: unknown;
  readonly aborted: boolean;
  readonly logger: UnexpectedErrorLogger;
  readonly recentErrors: RecentErrorsService;
}

export interface InternalErrorResponseBody {
  readonly code: "INTERNAL_ERROR";
  readonly message: "INTERNAL_ERROR";
  readonly data: {
    readonly params: {
      readonly errorId: RecentErrorEntry["errorId"];
      readonly step: string;
      readonly summary: string;
    };
    readonly retryable: false;
    readonly aiHint: "report_internal_error";
  };
}

export function resolveRecentErrorsService(
  existing: RecentErrorsService | undefined,
  logger: UnexpectedErrorLogger,
  now?: () => Date,
): RecentErrorsService {
  if (existing !== undefined) {
    return existing;
  }
  return createRecentErrorsService({
    logger,
    ...(now !== undefined ? { now } : {}),
  });
}

export function buildInternalErrorResponseBody(
  entry: RecentErrorEntry,
): InternalErrorResponseBody {
  return {
    code: "INTERNAL_ERROR",
    message: "INTERNAL_ERROR",
    data: {
      params: {
        errorId: entry.errorId,
        step: entry.step,
        summary: entry.summary,
      },
      retryable: false,
      aiHint: "report_internal_error",
    },
  };
}

export function buildTrackedInternalOrpcError(
  options: InternalErrorTrackingOptions,
): ORPCError<string, unknown> {
  const tracker =
    options.recentErrors ??
    createRecentErrorsService(
      options.logger !== undefined ? { logger: options.logger } : undefined,
    );
  const entry = tracker.recordUnexpectedError({
    step: options.step,
    error: options.error,
    retryable: false,
    ...(options.event !== undefined ? { event: options.event } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  });
  return new ORPCError("INTERNAL_ERROR", {
    status: 500,
    message: "INTERNAL_ERROR",
    data: {
      params: {
        errorId: entry.errorId,
        step: entry.step,
        summary: entry.summary,
      },
      retryable: false,
      aiHint: "report_internal_error",
    },
  });
}

function extractFirstValidationField(error: ValidationError): string | undefined {
  const firstIssue = error.issues[0];
  if (firstIssue === undefined || firstIssue.path === undefined) return undefined;
  const parts = firstIssue.path.map((segment) =>
    typeof segment === "object" && "key" in segment
      ? String(segment.key)
      : String(segment),
  );
  return parts.length > 0 ? parts.join(".") : undefined;
}

function normalizeValidationOrpcError(
  cause: ValidationError,
): ORPCError<string, unknown> {
  const field = extractFirstValidationField(cause);
  const specialized = mapSegment3ValidationError(cause, field);
  if (specialized !== null) return specialized;
  return new ORPCError("INVALID_INPUT", {
    status: 400,
    message: "INVALID_INPUT",
    data: {
      params: field !== undefined ? { field } : {},
      retryable: false,
      aiHint: "fix_input",
    },
  });
}

function isMalformedJsonSyntaxError(error: unknown): boolean {
  if (error instanceof SyntaxError) {
    return true;
  }
  return (
    error instanceof ORPCError &&
    error.code === "BAD_REQUEST" &&
    error.cause instanceof SyntaxError
  );
}

export function normalizeApiOrpcError(params: {
  readonly error: unknown;
  readonly step: string;
  readonly logger: UnexpectedErrorLogger;
  readonly recentErrors: RecentErrorsService;
  readonly classifyMalformedJson: boolean;
}): Error {
  if (params.classifyMalformedJson && isMalformedJsonSyntaxError(params.error)) {
    return new ORPCError("INVALID_INPUT", {
      status: 400,
      message: "INVALID_INPUT",
      data: { params: {}, retryable: false, aiHint: "fix_input" },
    });
  }
  if (params.error instanceof ORPCError) {
    if (params.error.code === "BAD_REQUEST" && params.error.cause instanceof ValidationError) {
      return normalizeValidationOrpcError(params.error.cause);
    }
    return params.error;
  }
  return buildTrackedInternalOrpcError({
    step: params.step,
    error: params.error,
    event: "api_unhandled_error",
    logger: params.logger,
    recentErrors: params.recentErrors,
  });
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  if ("name" in error && error.name === "AbortError") {
    return true;
  }
  return "code" in error && error.code === "ABORT_ERR";
}

function recordUnexpectedStreamError(
  options: StreamErrorTrackingOptions,
): void {
  if (
    options.aborted ||
    options.error instanceof ORPCError ||
    isAbortError(options.error)
  ) {
    return;
  }
  options.recentErrors.recordUnexpectedError({
    step: options.step,
    error: options.error,
    retryable: false,
    event: "sse_stream_unhandled_error",
    logger: options.logger,
  });
}

export async function* runTrackedLeaseStream<T>(params: {
  readonly step: string;
  readonly lease: { readonly signal: AbortSignal | undefined; release(): void };
  readonly logger: UnexpectedErrorLogger;
  readonly recentErrors: RecentErrorsService;
  readonly run: () => AsyncGenerator<T, void, void>;
}): AsyncGenerator<T, void, void> {
  try {
    yield* params.run();
  } catch (err: unknown) {
    recordUnexpectedStreamError({
      step: params.step,
      error: err,
      aborted: params.lease.signal?.aborted === true,
      logger: params.logger,
      recentErrors: params.recentErrors,
    });
    throw err;
  } finally {
    params.lease.release();
  }
}

export interface StreamLeaseHooks {
  readonly onError?: (err: unknown) => void;
}

export function attachLeaseToStream<T>(
  stream: AsyncGenerator<T, void, void>,
  release: () => void,
  hooks?: StreamLeaseHooks,
): AsyncGenerator<T, void, void> {
  let released = false;
  const releaseOnce = (): void => { if (!released) { released = true; release(); } };
  const proxy: AsyncGenerator<T, void, void> = {
    [Symbol.asyncIterator]: () => proxy,
    [Symbol.asyncDispose]: async () => { try { await stream[Symbol.asyncDispose](); } finally { releaseOnce(); } },
    next: async (...args) => {
      try {
        const res = await stream.next(...args);
        if (res.done === true) releaseOnce();
        return res;
      } catch (err: unknown) { releaseOnce(); hooks?.onError?.(err); throw err; }
    },
    return: async (value) => { try { return await stream.return(value); } finally { releaseOnce(); } },
    throw: async (err?: unknown) => { try { return await stream.throw(err); } finally { releaseOnce(); } },
  };
  return proxy;
}

export async function dispatchWatchTerminalScreen(params: {
  readonly boardService: BoardService;
  readonly terminalId: SendTerminalScreenInput["terminalId"];
  readonly cols: number | undefined;
  readonly rows: number | undefined;
  readonly deviceId: AuthenticatedCredential["deviceId"];
  readonly lease: { readonly signal: AbortSignal | undefined; release(): void };
  readonly logger: UnexpectedErrorLogger;
  readonly recentErrors: RecentErrorsService;
}): Promise<AsyncGenerator<TerminalScreenStreamEvent, void, void>> {
  const dims = params.cols !== undefined && params.rows !== undefined ? { cols: params.cols, rows: params.rows } : undefined;
  try {
    const res = await params.boardService.watchTerminalScreen(params.terminalId, params.lease.signal, dims, params.deviceId);
    if (!res.ok) {
      params.lease.release();
      throwReadTerminalError(res);
    }
    return attachLeaseToStream(res.stream, () => { params.lease.release(); }, {
      onError: (err) => {
        recordUnexpectedStreamError({
          step: "terminals.watchScreen", error: err, aborted: params.lease.signal?.aborted === true,
          logger: params.logger, recentErrors: params.recentErrors,
        });
      },
    });
  } catch (err: unknown) {
    params.lease.release();
    throw err;
  }
}

export function deriveHttpErrorStep(pathname: string): string {
  if (pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`)) {
    return "http.api";
  }
  if (pathname === "/health" || pathname.startsWith("/health/")) {
    return "http.health";
  }
  return "http.board";
}
