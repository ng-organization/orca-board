import {
  API_PREFIX,
  AUTHORIZATION_HEADER,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  isAllowedRequestHostHeader,
  isWellFormedNonLoopbackDomainHostHeader,
  normalizeTailscaleDnsName,
  redactTailscaleDomains,
  type TailscaleHostStatus,
} from "@orca-board/contract";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import {
  buildHtmlErrorResponse,
  isHtmlNavigationRequest,
  type HttpErrorContextLike,
} from "./http-error-page.ts";
import { createOrpcRouter, type CreateOrpcRouterOptions } from "./orpc-router.ts";
import {
  buildOpenApiHandlerOptions,
  type ApiLogger,
  type ApiRouteHandler,
  type RequestContext,
} from "./orpc-shared.ts";

export { API_PREFIX };

interface BoardStaticAssetPayload {
  readonly body: Uint8Array;
  readonly contentType: string;
  readonly cacheControl: string;
}

type ReadBoardStaticAsset = (
  pathname: string,
) => BoardStaticAssetPayload | null;

export interface CreateHttpAppOptions extends CreateOrpcRouterOptions {
  readonly extraHandlers?: readonly ApiRouteHandler[];
  readonly sseHeartbeatSeconds: number;
  readonly allowedHosts?: readonly string[];
  readonly getAllowedHosts?: () => ReadonlySet<string>;
  readonly getTailscaleHostStatus?: () => TailscaleHostStatus;
  readonly readBoardStaticAsset?: ReadBoardStaticAsset;
  readonly isShuttingDown?: () => boolean;
  readonly pid?: number;
  readonly startedAt?: string;
}

const BOARD_SHELL_CSP =
  "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; font-src 'self'; manifest-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

const API_RESPONSE_CSP =
  "default-src 'none'; base-uri 'none'; frame-ancestors 'none'";

function isApiPath(pathname: string): boolean {
  return pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`);
}

function applyDefaultSecurityHeaders(response: Response, csp: string): Response {
  const hasCsp = response.headers.has("content-security-policy");
  const hasNosniff = response.headers.has("x-content-type-options");
  const hasReferrer = response.headers.has("referrer-policy");
  if (hasCsp && hasNosniff && hasReferrer) return response;
  const headers = new Headers(response.headers);
  if (!hasCsp) headers.set("content-security-policy", csp);
  if (!hasNosniff) headers.set("x-content-type-options", "nosniff");
  if (!hasReferrer) headers.set("referrer-policy", "no-referrer");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function createSecurityHeadersMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const csp = isApiPath(c.req.path) ? API_RESPONSE_CSP : BOARD_SHELL_CSP;
    c.res = applyDefaultSecurityHeaders(c.res, csp);
  };
}

function buildAllowedHostsResolver(
  staticHosts: readonly string[] | undefined,
  getDynamicHosts: (() => ReadonlySet<string>) | undefined,
): () => ReadonlySet<string> {
  const normalizedStatic = new Set<string>(
    (staticHosts ?? [])
      .map((host) => normalizeTailscaleDnsName(host))
      .filter((host): host is string => host !== null),
  );
  if (getDynamicHosts === undefined) {
    return () => normalizedStatic;
  }
  if (normalizedStatic.size === 0) {
    return getDynamicHosts;
  }
  return () => {
    const dynamic = getDynamicHosts();
    if (dynamic.size === 0) return normalizedStatic;
    return new Set<string>([...normalizedStatic, ...dynamic]);
  };
}

function buildBackendUnavailableResponse(c: HttpErrorContextLike): Response {
  if (isHtmlNavigationRequest(c.req)) {
    return buildHtmlErrorResponse("unavailable", 503, c.req.header("accept-language"));
  }
  c.header("retry-after", "1");
  return c.json(
    {
      code: "BACKEND_UNAVAILABLE",
      message: "BACKEND_UNAVAILABLE",
      data: { params: { retryAfterMs: 1000 }, retryable: true, aiHint: "retry_with_backoff" },
    },
    503,
  );
}

function createHostGuardMiddleware(
  resolveExtraAllowedHosts: () => ReadonlySet<string>,
  getTailscaleHostStatus: (() => TailscaleHostStatus) | undefined,
  logger: ApiLogger,
): MiddlewareHandler {
  return async (c, next) => {
    const hostHeader = c.req.header("host");
    const extraAllowedHosts = resolveExtraAllowedHosts();
    if (!isAllowedRequestHostHeader(hostHeader, extraAllowedHosts)) {
      if (
        getTailscaleHostStatus?.().status === "pending" &&
        isWellFormedNonLoopbackDomainHostHeader(hostHeader)
      ) {
        return buildBackendUnavailableResponse(c);
      }
      logger.warn("http_rejected_host", {
        host: redactTailscaleDomains(hostHeader ?? "", extraAllowedHosts),
      });
      if (isHtmlNavigationRequest(c.req)) {
        return buildHtmlErrorResponse("forbidden", 403, c.req.header("accept-language"));
      }
      return c.json(
        {
          code: "FORBIDDEN",
          message: "FORBIDDEN",
          data: {
            params: { identity: "owner", procedure: "host_check" },
            retryable: false,
            aiHint: "request_owner_action",
          },
        },
        403,
      );
    }
    await next();
    return undefined;
  };
}

function decorateSseResponse(response: Response): Response {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("text/event-stream")) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-cache, no-transform");
  headers.set("x-accel-buffering", "no");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function mountBoardStaticRoutes(
  app: Hono,
  readAsset: ReadBoardStaticAsset,
): void {
  app.get("*", (c) => {
    const asset = readAsset(c.req.path);
    if (asset === null) {
      return c.json({ code: "NOT_FOUND", message: "NOT_FOUND" }, 404);
    }
    const isJavaScript = asset.contentType
      .toLowerCase()
      .startsWith("text/javascript");
    return new Response(new Uint8Array(asset.body), {
      status: 200,
      headers: {
        "content-type": asset.contentType,
        "cache-control": asset.cacheControl,
        "content-security-policy": BOARD_SHELL_CSP,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        ...(isJavaScript ? { "service-worker-allowed": "/" } : {}),
      },
    });
  });
}

function createPrimaryOpenApiHandler(
  options: CreateHttpAppOptions,
): ApiRouteHandler {
  const router = createOrpcRouter({
    authService: options.authService,
    boardService: options.boardService,
    ...(options.defaultLocale !== undefined ? { defaultLocale: options.defaultLocale } : {}),
    ...(options.ciService !== undefined ? { ciService: options.ciService } : {}),
    ...(options.issuesService !== undefined ? { issuesService: options.issuesService } : {}),
    ...(options.quotaService !== undefined ? { quotaService: options.quotaService } : {}),
    ...(options.conversationService !== undefined
      ? { conversationService: options.conversationService }
      : {}),
    ...(options.agentActionService !== undefined
      ? { agentActionService: options.agentActionService }
      : {}),
    ...(options.questionService !== undefined
      ? { questionService: options.questionService }
      : {}),
    ...(options.workGroupService !== undefined
      ? { workGroupService: options.workGroupService }
      : {}),
    ...(options.getPairingBoardUrl !== undefined
      ? { getPairingBoardUrl: options.getPairingBoardUrl }
      : {}),
    logger: options.logger,
  });
  const handler = new OpenAPIHandler(
    router,
    buildOpenApiHandlerOptions({
      logger: options.logger,
      sseHeartbeatSeconds: options.sseHeartbeatSeconds,
    }),
  );
  return {
    handle(request, handleOptions) {
      return handler.handle(request, handleOptions);
    },
  };
}

async function dispatchApiHandlers(
  handlers: readonly ApiRouteHandler[],
  request: Request,
  context: RequestContext,
): Promise<Response | null> {
  for (const handler of handlers) {
    const result = await handler.handle(request, { prefix: API_PREFIX, context });
    if (result.matched) {
      return decorateSseResponse(result.response);
    }
  }
  return null;
}

function buildHealthPayload(params: {
  readonly shuttingDown: boolean;
  readonly pid: number;
  readonly startedAt: string;
  readonly getTailscaleHostStatus: (() => TailscaleHostStatus) | undefined;
}): Record<string, unknown> {
  return {
    ok: !params.shuttingDown,
    shuttingDown: params.shuttingDown,
    contractVersion: CONTRACT_VERSION,
    pid: params.pid,
    startedAt: params.startedAt,
    ...(params.getTailscaleHostStatus !== undefined
      ? { tailscaleHost: params.getTailscaleHostStatus() }
      : {}),
  };
}

function buildApiRequestContext(c: Context): RequestContext {
  const isJsonBody =
    c.req.method !== "GET" &&
    c.req.method !== "HEAD" &&
    (c.req.header("content-type") ?? "").toLowerCase().includes("application/json");
  const rawClone = isJsonBody ? c.req.raw.clone() : null;
  return {
    contractVersionHeader: c.req.header(CONTRACT_VERSION_HEADER),
    authorizationHeader: c.req.header(AUTHORIZATION_HEADER),
    lastEventIdHeader: c.req.header("last-event-id"),
    signal: c.req.raw.signal,
    ...(rawClone !== null ? { readRawJsonBody: () => rawClone.json() } : {}),
  };
}

export function createHttpApp(options: CreateHttpAppOptions): Hono {
  const resolveExtraAllowedHosts = buildAllowedHostsResolver(
    options.allowedHosts,
    options.getAllowedHosts,
  );
  const apiHandlers: readonly ApiRouteHandler[] = [
    createPrimaryOpenApiHandler(options),
    ...(options.extraHandlers ?? []),
  ];
  const app = new Hono();
  const isShuttingDown = options.isShuttingDown ?? (() => false);
  const pid = options.pid ?? process.pid;
  const startedAt = options.startedAt ?? new Date().toISOString();
  app.use("*", createSecurityHeadersMiddleware());
  app.use("*", createHostGuardMiddleware(resolveExtraAllowedHosts, options.getTailscaleHostStatus, options.logger));
  app.get("/health", (c) => {
    const shuttingDown = isShuttingDown();
    return c.json(
      buildHealthPayload({ shuttingDown, pid, startedAt, getTailscaleHostStatus: options.getTailscaleHostStatus }),
      shuttingDown ? 503 : 200,
    );
  });
  app.all(`${API_PREFIX}/*`, async (c) => {
    if (isShuttingDown()) {
      return buildBackendUnavailableResponse(c);
    }
    const response = await dispatchApiHandlers(apiHandlers, c.req.raw, buildApiRequestContext(c));
    if (response !== null) {
      return response;
    }
    return c.json({ code: "NOT_FOUND", message: "NOT_FOUND" }, 404);
  });
  const readAsset = options.readBoardStaticAsset;
  if (readAsset !== undefined) {
    mountBoardStaticRoutes(app, readAsset);
  }
  return app;
}
