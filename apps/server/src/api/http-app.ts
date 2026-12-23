import {
  API_PREFIX,
  AUTHORIZATION_HEADER,
  CONTRACT_VERSION_HEADER,
  isAllowedRequestHostHeader,
  isWellFormedNonLoopbackDomainHostHeader,
  normalizeTailscaleDnsName,
  redactTailscaleDomains,
  type HealthBuildMetadata,
  type TailscaleHostStatus,
} from "@orca-board/contract";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import {
  buildHealthPayload,
  resolveHealthBuildMetadata,
} from "./health-build-metadata.ts";
import {
  buildBackendUnavailableResponse,
  buildForbiddenHostResponse,
} from "./http-error-page.ts";
import { createJsonCompressionMiddleware } from "./http-json-compression.ts";
import { createOrpcRouter, type CreateOrpcRouterOptions } from "./orpc-router.ts";
import {
  buildOpenApiHandlerOptions,
  type ApiLogger,
  type RequestContext,
} from "./orpc-shared.ts";
import type { RecentErrorsService } from "../service/recent-errors-service.ts";
import { assembleRouter, loadPartRoutes, type RoutePartSources } from "./route-parts.ts";
import {
  buildInternalErrorResponseBody,
  deriveHttpErrorStep,
  resolveRecentErrorsService,
} from "./unexpected-error-handling.ts";

export { API_PREFIX, loadPartRoutes };

interface BoardStaticAssetPayload {
  readonly body: Uint8Array;
  readonly contentType: string;
  readonly cacheControl: string;
  readonly contentEncoding?: "br" | "gzip";
  readonly varyAcceptEncoding?: boolean;
}

type ReadBoardStaticAsset = (
  pathname: string,
  acceptEncoding?: string,
) => BoardStaticAssetPayload | null;

export interface CreateHttpAppOptions extends CreateOrpcRouterOptions {
  readonly sseHeartbeatSeconds: number;
  readonly allowedHosts?: readonly string[];
  readonly getAllowedHosts?: () => ReadonlySet<string>;
  readonly getTailscaleHostStatus?: () => TailscaleHostStatus;
  readonly readBoardStaticAsset?: ReadBoardStaticAsset;
  readonly isShuttingDown?: () => boolean;
  readonly pid?: number;
  readonly startedAt?: string;
  readonly buildMetadata?: HealthBuildMetadata;
  /** Handlers written in `*.part.ts` files. Without it only the hand-written router is served. */
  readonly partRoutes?: RoutePartSources;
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
      return buildForbiddenHostResponse(c);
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
    const asset = readAsset(c.req.path, c.req.header("accept-encoding"));
    if (asset === null) {
      return c.json({ code: "NOT_FOUND", message: "NOT_FOUND" }, 404);
    }
    const body = new Uint8Array(asset.body);
    const isJavaScript = asset.contentType
      .toLowerCase()
      .startsWith("text/javascript");
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": asset.contentType,
        "content-length": String(body.byteLength),
        "cache-control": asset.cacheControl,
        "content-security-policy": BOARD_SHELL_CSP,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        ...(asset.contentEncoding !== undefined
          ? { "content-encoding": asset.contentEncoding }
          : {}),
        ...(asset.varyAcceptEncoding === true
          ? { vary: "Accept-Encoding" }
          : {}),
        ...(isJavaScript ? { "service-worker-allowed": "/" } : {}),
      },
    });
  });
}

function buildApiRequestContext(c: Context): RequestContext {
  const ct = (c.req.header("content-type") ?? "").toLowerCase();
  const rawClone = c.req.method !== "GET" && c.req.method !== "HEAD" && ct.includes("application/json") ? c.req.raw.clone() : null;
  let rawJsonPromise: Promise<unknown> | null = null;
  return {
    contractVersionHeader: c.req.header(CONTRACT_VERSION_HEADER),
    authorizationHeader: c.req.header(AUTHORIZATION_HEADER),
    lastEventIdHeader: c.req.header("last-event-id"),
    idempotencyKeyHeader: c.req.header("idempotency-key"),
    signal: c.req.raw.signal,
    ...(rawClone !== null ? { readRawJsonBody: () => (rawJsonPromise ??= rawClone.json()) } : {}),
  };
}

function mountHttpErrorHandler(
  app: Hono,
  recentErrorsService: RecentErrorsService,
  logger: ApiLogger,
): void {
  app.onError((err, c) => {
    const entry = recentErrorsService.recordUnexpectedError({
      step: deriveHttpErrorStep(c.req.path),
      error: err,
      retryable: false,
      event: "http_unhandled_error",
      logger,
    });
    const csp = isApiPath(c.req.path) ? API_RESPONSE_CSP : BOARD_SHELL_CSP;
    return applyDefaultSecurityHeaders(
      c.json(buildInternalErrorResponseBody(entry), 500),
      csp,
    );
  });
}

export function createHttpApp(options: CreateHttpAppOptions): Hono {
  const resolveExtraAllowedHosts = buildAllowedHostsResolver(options.allowedHosts, options.getAllowedHosts);
  const recentErrorsService = resolveRecentErrorsService(options.recentErrorsService, options.logger, options.now);
  const base = createOrpcRouter({ ...options, recentErrorsService });
  const apiHandler = new OpenAPIHandler(
    options.partRoutes === undefined ? base : assembleRouter({ base, ...options.partRoutes }),
    buildOpenApiHandlerOptions({ logger: options.logger, recentErrorsService, sseHeartbeatSeconds: options.sseHeartbeatSeconds }),
  );
  const app = new Hono();
  mountHttpErrorHandler(app, recentErrorsService, options.logger);
  const isShuttingDown = options.isShuttingDown ?? (() => false);
  const pid = options.pid ?? process.pid;
  const startedAt = options.startedAt ?? new Date().toISOString();
  const buildMetadata = resolveHealthBuildMetadata(options.buildMetadata, options.readBoardStaticAsset);
  const jsonCompression = createJsonCompressionMiddleware();
  app.use("*", createSecurityHeadersMiddleware());
  app.use("*", createHostGuardMiddleware(resolveExtraAllowedHosts, options.getTailscaleHostStatus, options.logger));
  app.use("/health", jsonCompression);
  app.use(`${API_PREFIX}/*`, jsonCompression);
  app.get("/health", (c) => {
    const shuttingDown = isShuttingDown();
    const payload = buildHealthPayload({ shuttingDown, pid, startedAt, buildMetadata, getTailscaleHostStatus: options.getTailscaleHostStatus });
    return c.json(payload, shuttingDown ? 503 : 200);
  });
  app.all(`${API_PREFIX}/*`, async (c) => {
    if (isShuttingDown()) {
      return buildBackendUnavailableResponse(c);
    }
    const result = await apiHandler.handle(c.req.raw, {
      prefix: API_PREFIX,
      context: buildApiRequestContext(c),
    });
    if (result.matched) {
      return decorateSseResponse(result.response);
    }
    return c.json({ code: "NOT_FOUND", message: "NOT_FOUND" }, 404);
  });
  const readAsset = options.readBoardStaticAsset;
  if (readAsset !== undefined) {
    mountBoardStaticRoutes(app, readAsset);
  }
  return app;
}
