import {
  CONTRACT_VERSION,
  ProcedureAccessSchema,
  canIdentityCallProcedureAccess,
  type Identity,
  type ProcedureAccess,
} from "@orca-board/contract";
import { SmartCoercionPlugin } from "@orpc/json-schema";
import type { OpenAPIHandlerOptions } from "@orpc/openapi/fetch";
import { ORPCError, os } from "@orpc/server";
import { ZodToJsonSchemaConverter } from "@orpc/zod/zod4";
import {
  isExposedToAi,
  needsAiSanitizing,
  sanitizeAiOutput,
  sanitizeAiOutputError,
  type AiExitTrace,
} from "../adapters/ai-output-sanitizer.ts";
import { createDefaultSanitizerContext, type SanitizerContext } from "../adapters/log-sanitizer.ts";
import type { AuthenticatedCredential, AuthService } from "../service/auth-service.ts";
import type { RecentErrorsService } from "../service/recent-errors-service.ts";
import {
  attachLeaseToStream,
  buildTrackedInternalOrpcError,
  deriveHttpErrorStep,
  normalizeApiOrpcError,
  resolveRecentErrorsService,
} from "./unexpected-error-handling.ts";

export { attachLeaseToStream };

export interface ApiLogger {
  warn(event: string, fields?: Readonly<Record<string, unknown>>): void;
  error(event: string, fields?: Readonly<Record<string, unknown>>): void;
  sanitizeText?(raw: string): string;
  /** The current cleaning table; machines registered while running show up on the next call. */
  getSanitizerContext?(): SanitizerContext;
}

export interface RequestContext {
  readonly contractVersionHeader: string | undefined;
  readonly authorizationHeader: string | undefined;
  readonly lastEventIdHeader: string | undefined;
  readonly idempotencyKeyHeader?: string | undefined;
  readonly signal: AbortSignal | undefined;
  readonly readRawJsonBody?: () => Promise<unknown>;
  /** Set by the handler's outermost interceptor. */
  readonly exitTrace?: AiExitTrace;
}

export interface ResolvedAuthContext {
  readonly identity: Identity | null;
  readonly auth: AuthenticatedCredential | null;
  readonly procedurePath: string;
}

export interface AuthRequireTracking {
  readonly step: string;
  readonly logger: ApiLogger;
  readonly recentErrors: RecentErrorsService;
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
  readonly recentErrors: RecentErrorsService;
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

  const procedurePath = params.path.join(".");
  const parsedAccess = ProcedureAccessSchema.safeParse(params.accessMeta);
  if (!parsedAccess.success) {
    throw buildTrackedInternalOrpcError({
      step: procedurePath.length > 0 ? procedurePath : "api.auth",
      error: new Error("Procedure is missing access metadata"),
      event: "procedure_missing_access_metadata",
      logger: params.logger,
      recentErrors: params.recentErrors,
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
    if (params.context.exitTrace !== undefined) params.context.exitTrace.identity = auth.identity;
  }

  return { identity: resolvedAuth?.identity ?? null, auth: resolvedAuth, procedurePath };
}

function buildContractAuthMiddleware(
  authService: AuthService,
  logger: ApiLogger,
  recentErrors: RecentErrorsService,
) {
  return os.$context<RequestContext>().middleware(({ context, next, path, procedure }) => {
    const meta: object = procedure["~orpc"].meta;
    return next({
      context: enforceContractAuth({
        context,
        path,
        accessMeta: Reflect.get(meta, "access"),
        authService,
        logger,
        recentErrors,
      }),
    });
  });
}

type ContractAuthMiddleware = ReturnType<typeof buildContractAuthMiddleware>;

export function createContractAuthMiddleware(
  authService: AuthService,
  logger: ApiLogger,
  recentErrors?: RecentErrorsService,
): ContractAuthMiddleware {
  return buildContractAuthMiddleware(
    authService,
    logger,
    resolveRecentErrorsService(recentErrors, logger),
  );
}

interface ExitDeps {
  readonly logger: ApiLogger;
  readonly recentErrors: RecentErrorsService;
}

type ProcedureInterceptor = NonNullable<OpenAPIHandlerOptions<RequestContext>["clientInterceptors"]>[number];
type HandlerInterceptor = NonNullable<OpenAPIHandlerOptions<RequestContext>["interceptors"]>[number];

/** A failing wash must not let the original through, so it becomes a plain internal error. */
function washForAi<T>(deps: ExitDeps, trace: AiExitTrace, wash: (context: SanitizerContext) => T): T {
  try {
    return wash(deps.logger.getSanitizerContext?.() ?? createDefaultSanitizerContext());
  } catch (failure: unknown) {
    throw buildTrackedInternalOrpcError({
      step: trace.procedure ?? "http.api",
      error: new Error("AI output sanitizing failed", { cause: failure }),
      event: "ai_output_sanitize_failed",
      logger: deps.logger,
      recentErrors: deps.recentErrors,
    });
  }
}

/** Success is washed here, on the objects the procedure returned: serializing drops what their toJSON would do. */
function createProcedureInterceptor(deps: ExitDeps): ProcedureInterceptor {
  return async (interceptOpts) => {
    const step = interceptOpts.path.join(".");
    const trace = interceptOpts.context.exitTrace;
    if (trace !== undefined) {
      trace.procedure = step;
      trace.exposedToAi = isExposedToAi(interceptOpts.procedure["~orpc"].meta);
    }
    let output: unknown;
    try {
      output = await interceptOpts.next();
    } catch (err: unknown) {
      throw normalizeApiOrpcError({
        error: err,
        step: step.length > 0 ? step : "http.api",
        logger: deps.logger,
        recentErrors: deps.recentErrors,
        beforeProcedure: false,
      });
    }
    if (trace === undefined || !needsAiSanitizing(trace)) return output;
    return washForAi(deps, trace, (context) => sanitizeAiOutput(output, context));
  };
}

/** Every error of the API leaves through here. */
function createHandlerInterceptor(deps: ExitDeps): HandlerInterceptor {
  return async (interceptOpts) => {
    const trace: AiExitTrace = {};
    try {
      return await interceptOpts.next({
        ...interceptOpts,
        context: { ...interceptOpts.context, exitTrace: trace },
      });
    } catch (err: unknown) {
      // Records unexpected errors in the log (which cleans itself) before anything is washed away.
      const normalized = normalizeApiOrpcError({
        error: err,
        step: deriveHttpErrorStep(interceptOpts.request.url.pathname),
        logger: deps.logger,
        recentErrors: deps.recentErrors,
        beforeProcedure: trace.procedure === undefined,
      });
      if (!needsAiSanitizing(trace) || !(normalized instanceof ORPCError)) throw normalized;
      throw washForAi(deps, trace, (context) => sanitizeAiOutputError(normalized, context));
    }
  };
}

export function buildOpenApiHandlerOptions(options: {
  readonly logger: ApiLogger;
  readonly recentErrorsService?: RecentErrorsService;
  readonly sseHeartbeatSeconds?: number;
}): OpenAPIHandlerOptions<RequestContext> {
  const deps: ExitDeps = {
    logger: options.logger,
    recentErrors: resolveRecentErrorsService(options.recentErrorsService, options.logger),
  };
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
    clientInterceptors: [createProcedureInterceptor(deps)],
    interceptors: [createHandlerInterceptor(deps)],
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

export function requireIdentity(
  identity: Identity | null,
  tracking?: AuthRequireTracking,
): Identity {
  if (identity === null) {
    throw buildTrackedInternalOrpcError({
      step: tracking !== undefined && tracking.step.length > 0 ? tracking.step : "api.auth",
      error: new Error("Missing authenticated identity in request context"),
      event: "api_missing_identity",
      ...(tracking !== undefined ? { logger: tracking.logger, recentErrors: tracking.recentErrors } : {}),
    });
  }
  return identity;
}

export function requireAuth(
  auth: AuthenticatedCredential | null,
  tracking?: AuthRequireTracking,
): AuthenticatedCredential {
  if (auth === null) {
    throw buildTrackedInternalOrpcError({
      step: tracking !== undefined && tracking.step.length > 0 ? tracking.step : "api.auth",
      error: new Error("Missing authenticated credential in request context"),
      event: "api_missing_auth",
      ...(tracking !== undefined ? { logger: tracking.logger, recentErrors: tracking.recentErrors } : {}),
    });
  }
  return auth;
}
