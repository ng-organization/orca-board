import {
  CONTRACT_VERSION,
  ProcedureAccessSchema,
  canIdentityCallProcedureAccess,
  type Identity,
  type ProcedureAccess,
} from "@orca-board/contract";
import { SmartCoercionPlugin } from "@orpc/json-schema";
import type { OpenAPIHandlerOptions } from "@orpc/openapi/fetch";
import { ORPCError, os, ValidationError } from "@orpc/server";
import { ZodToJsonSchemaConverter } from "@orpc/zod/zod4";
import type { AuthenticatedCredential, AuthService } from "../service/auth-service.ts";
import { mapSegment3ValidationError } from "./segment3-handlers.ts";

export interface ApiLogger {
  warn(event: string, fields?: Readonly<Record<string, unknown>>): void;
  error(event: string, fields?: Readonly<Record<string, unknown>>): void;
}

export interface RequestContext {
  readonly contractVersionHeader: string | undefined;
  readonly authorizationHeader: string | undefined;
  readonly lastEventIdHeader: string | undefined;
  readonly signal: AbortSignal | undefined;
  readonly readRawJsonBody?: () => Promise<unknown>;
}

export interface ApiRouteHandler {
  handle(
    request: Request,
    options: { readonly prefix: `/${string}`; readonly context: RequestContext },
  ): Promise<
    | { readonly matched: true; readonly response: Response }
    | { readonly matched: false }
  >;
}

interface ResolvedAuthContext {
  readonly identity: Identity | null;
  readonly auth: AuthenticatedCredential | null;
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

function normalizeOrpcError(error: unknown, logger: ApiLogger): Error {
  if (error instanceof ORPCError) {
    if (error.code === "BAD_REQUEST" && error.cause instanceof ValidationError) {
      const field = extractFirstValidationField(error.cause);
      const specialized = mapSegment3ValidationError(error.cause, field);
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
    return error;
  }
  logger.error("api_unhandled_error", { error });
  return new ORPCError("INTERNAL_ERROR", {
    status: 500,
    message: "INTERNAL_ERROR",
    data: { params: {}, retryable: false, aiHint: "report_internal_error" },
  });
}

function toTypedBearerAccess(
  data: Extract<ReturnType<typeof ProcedureAccessSchema.parse>, { readonly auth: "bearer" }>,
): ProcedureAccess | null {
  const [firstId, ...restIds] = data.allowedIdentities;
  if (firstId === undefined) return null;
  if (data.allowedRoles === undefined) {
    return { auth: "bearer", allowedIdentities: [firstId, ...restIds] };
  }
  const [firstRole, ...restRoles] = data.allowedRoles;
  if (firstRole === undefined) return null;
  return {
    auth: "bearer",
    allowedIdentities: [firstId, ...restIds],
    allowedRoles: [firstRole, ...restRoles],
  };
}

function buildForbiddenOrpcError(identity: Identity, path: readonly string[]): ORPCError<string, unknown> {
  return new ORPCError("FORBIDDEN", {
    status: 403,
    message: "FORBIDDEN",
    data: {
      params: {
        identity: identity.kind,
        ...(identity.kind === "role" ? { role: identity.role } : {}),
        procedure: path.join("."),
      },
      retryable: false,
      aiHint: "request_owner_action",
    },
  });
}

function enforceContractAuth(params: {
  readonly context: RequestContext;
  readonly path: readonly string[];
  readonly accessMeta: unknown;
  readonly authService: AuthService;
  readonly logger: ApiLogger;
}): ResolvedAuthContext {
  const clientVersion = params.context.contractVersionHeader?.trim() ?? "";
  if (clientVersion !== CONTRACT_VERSION) {
    throw new ORPCError("CONTRACT_VERSION_MISMATCH", {
      status: 426,
      message: "CONTRACT_VERSION_MISMATCH",
      data: {
        params: {
          clientVersion: clientVersion.length > 0 ? clientVersion : "missing",
          serverVersion: CONTRACT_VERSION,
        },
        retryable: false,
        aiHint: "restart_cli",
      },
    });
  }

  const parsedAccess = ProcedureAccessSchema.safeParse(params.accessMeta);
  if (!parsedAccess.success) {
    params.logger.error("procedure_missing_access_metadata", { procedure: params.path.join(".") });
    throw new ORPCError("INTERNAL_ERROR", {
      status: 500,
      message: "INTERNAL_ERROR",
      data: { params: {}, retryable: false, aiHint: "report_internal_error" },
    });
  }

  let resolvedAuth: AuthenticatedCredential | null = null;
  if (parsedAccess.data.auth === "bearer") {
    const auth = params.authService.authenticateBearerHeaderWithMeta(params.context.authorizationHeader);
    if (auth === null) {
      throw new ORPCError("UNAUTHORIZED", {
        status: 401,
        message: "UNAUTHORIZED",
        data: { params: {}, retryable: false, aiHint: "check_credentials" },
      });
    }
    const typedAccess = toTypedBearerAccess(parsedAccess.data);
    if (typedAccess === null || !canIdentityCallProcedureAccess(auth.identity, typedAccess)) {
      throw buildForbiddenOrpcError(auth.identity, params.path);
    }
    resolvedAuth = auth;
  }

  return { identity: resolvedAuth?.identity ?? null, auth: resolvedAuth };
}

function buildContractAuthMiddleware(authService: AuthService, logger: ApiLogger) {
  return os.$context<RequestContext>().middleware(({ context, next, path, procedure }) => {
    const meta: object = procedure["~orpc"].meta;
    return next({
      context: enforceContractAuth({
        context,
        path,
        accessMeta: Reflect.get(meta, "access"),
        authService,
        logger,
      }),
    });
  });
}

type ContractAuthMiddleware = ReturnType<typeof buildContractAuthMiddleware>;

export function createContractAuthMiddleware(
  authService: AuthService,
  logger: ApiLogger,
): ContractAuthMiddleware {
  return buildContractAuthMiddleware(authService, logger);
}

export function buildOpenApiHandlerOptions(options: {
  readonly logger: ApiLogger;
  readonly sseHeartbeatSeconds?: number;
}): OpenAPIHandlerOptions<RequestContext> {
  return {
    plugins: [
      new SmartCoercionPlugin({
        schemaConverters: [new ZodToJsonSchemaConverter()],
      }),
    ],
    ...(options.sseHeartbeatSeconds !== undefined
      ? {
          eventIteratorKeepAliveEnabled: true,
          eventIteratorKeepAliveInterval: options.sseHeartbeatSeconds * 1000,
          eventIteratorKeepAliveComment: "heartbeat",
          eventIteratorInitialCommentEnabled: true,
          eventIteratorInitialComment: "connected",
        }
      : {}),
    interceptors: [
      async (interceptOpts) => {
        try {
          return await interceptOpts.next();
        } catch (err: unknown) {
          throw normalizeOrpcError(err, options.logger);
        }
      },
    ],
  };
}

export function parseOptionalAfterSeq(
  explicitAfterSeq: number | undefined,
  lastEventIdHeader: string | undefined,
): number | undefined {
  if (explicitAfterSeq !== undefined) return explicitAfterSeq;
  if (lastEventIdHeader === undefined) return undefined;
  const trimmed = lastEventIdHeader.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function requireIdentity(identity: Identity | null): Identity {
  if (identity === null) {
    throw new ORPCError("INTERNAL_ERROR", {
      status: 500, message: "INTERNAL_ERROR", data: { params: {}, retryable: false, aiHint: "report_internal_error" },
    });
  }
  return identity;
}

export function requireAuth(auth: AuthenticatedCredential | null): AuthenticatedCredential {
  if (auth === null) {
    throw new ORPCError("INTERNAL_ERROR", {
      status: 500, message: "INTERNAL_ERROR", data: { params: {}, retryable: false, aiHint: "report_internal_error" },
    });
  }
  return auth;
}

export function attachLeaseToStream<T>(
  stream: AsyncGenerator<T, void, void>,
  release: () => void,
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
      } catch (err: unknown) { releaseOnce(); throw err; }
    },
    return: async (value) => { try { return await stream.return(value); } finally { releaseOnce(); } },
    throw: async (err?: unknown) => { try { return await stream.throw(err); } finally { releaseOnce(); } },
  };
  return proxy;
}
