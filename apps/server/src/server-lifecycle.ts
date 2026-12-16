import { Server as HttpServer } from "node:http";
import { serve, type ServerType } from "@hono/node-server";
import { createDefaultSanitizerContext, sanitizeLogString, type SanitizerContext } from "./adapters/log-sanitizer.ts";
import { createFileLogger, type ServerLogger } from "./adapters/logger.ts";
import { resolveServerPaths } from "./adapters/paths.ts";
import { acquireNonOwnerEphemeralHandle, assertServerPortNotOwnerCopy, isOwnerCopyLogDirInIsolatedRun } from "./server-owner-copy-guard.ts";

export interface CloseHttpOutcome {
  readonly forced: boolean;
}

export interface ManagedServerProcess {
  readonly baseUrl: string;
  readonly apiPrefix: string;
  readonly shutdownGraceMs: number;
  readonly logger: ServerLogger;
  stop(): Promise<void>;
}

export interface LifecycleHandlerOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly exitProcess?: (code: number) => void;
  readonly crashExitDelayMs?: number;
}

export function buildServerSanitizerContext(params: {
  readonly homeDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly extraSecrets?: readonly string[];
}): SanitizerContext {
  const homeDir = params.homeDir ?? params.env?.["HOME"];
  const secrets: string[] = [];
  const envToken = params.env?.["ORCA_OWNER_TOKEN"]?.trim();
  if (envToken !== undefined && envToken.length > 0) secrets.push(envToken);
  for (const secret of params.extraSecrets ?? []) {
    const trimmed = secret.trim();
    if (trimmed.length > 0 && !secrets.includes(trimmed)) secrets.push(trimmed);
  }
  return createDefaultSanitizerContext({
    ...(homeDir !== undefined && homeDir.length > 0 ? { homeDir } : {}),
    ...(secrets.length > 0 ? { extraSecrets: secrets } : {}),
  });
}

function listenHttpServerOnce(
  fetchHandler: (req: Request) => Response | Promise<Response>,
  host: string,
  port: number,
  isShuttingDown?: () => boolean,
): Promise<{ readonly server: ServerType; readonly boundPort: number; readonly port: number }> {
  return new Promise((resolveListen, rejectListen) => {
    const server = serve({ fetch: fetchHandler, hostname: host, port });
    if (server instanceof HttpServer) {
      server.on("connection", (socket) => {
        socket.setKeepAlive(true, 10_000);
      });
      if (isShuttingDown !== undefined) {
        server.on("request", (...args) => {
          args[1].once("finish", () => { if (isShuttingDown()) tryCloseIdleConnections(server); });
        });
      }
    }
    const onError = (err: Error): void => { rejectListen(err); };
    server.once("error", onError);
    server.once("listening", () => {
      server.removeListener("error", onError);
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr !== null ? addr.port : port;
      resolveListen({ server, boundPort, port: boundPort });
    });
  });
}

export async function listenHttpServer(
  fetchHandler: (req: Request) => Response | Promise<Response>,
  host: string,
  port: number,
  isShuttingDown?: () => boolean,
): Promise<{ readonly server: ServerType; readonly boundPort: number }> {
  if (port !== 0) {
    assertServerPortNotOwnerCopy(port);
    return listenHttpServerOnce(fetchHandler, host, port, isShuttingDown);
  }
  return acquireNonOwnerEphemeralHandle(
    () => listenHttpServerOnce(fetchHandler, host, 0, isShuttingDown),
    async (res) => { await closeHttpServerGracefully(res.server, 1_000); },
  );
}

function tryCloseIdleConnections(server: ServerType): void {
  if ("closeIdleConnections" in server && typeof server.closeIdleConnections === "function") server.closeIdleConnections();
}

function tryCloseAllConnections(server: ServerType): void {
  if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") server.closeAllConnections();
}

export function closeHttpServerGracefully(
  server: ServerType,
  graceMs: number,
): Promise<CloseHttpOutcome> {
  return new Promise((resolveClose, rejectClose) => {
    let settled = false;
    let forced = false;
    const timer = setTimeout(() => {
      if (settled) return;
      forced = true;
      tryCloseAllConnections(server);
    }, graceMs);
    timer.unref();

    server.close((err) => {
      settled = true;
      clearTimeout(timer);
      if (err !== undefined) rejectClose(err);
      else resolveClose({ forced });
    });
    tryCloseIdleConnections(server);
  });
}

export interface ServerTeardownSteps {
  readonly shutdownState: { shuttingDown: boolean };
  readonly closeHttp: (() => Promise<CloseHttpOutcome>) | null;
  readonly runtime: {
    readonly stopServices: () => Promise<void>;
    readonly flushDeviceUsage: () => void;
    readonly closeStore: () => void;
  } | null;
  readonly releaseLock: () => void;
  readonly logger: Pick<ServerLogger, "warn">;
}

function flushDeviceUsageSafely(
  flushDeviceUsage: () => void,
  logger: Pick<ServerLogger, "warn">,
): void {
  try {
    flushDeviceUsage();
  } catch (err: unknown) {
    logger.warn("device_usage_shutdown_flush_failed", { error: err });
  }
}

export async function executeServerTeardown(
  steps: ServerTeardownSteps,
): Promise<CloseHttpOutcome> {
  steps.shutdownState.shuttingDown = true;
  const httpClosePromise =
    steps.closeHttp !== null ? steps.closeHttp() : Promise.resolve({ forced: false });
  let httpSettled = false;
  try {
    if (steps.runtime !== null) {
      await steps.runtime.stopServices();
    }
    const closeOutcome = await httpClosePromise;
    httpSettled = true;
    if (steps.runtime !== null) {
      flushDeviceUsageSafely(steps.runtime.flushDeviceUsage, steps.logger);
    }
    return closeOutcome;
  } finally {
    if (!httpSettled) {
      await httpClosePromise.catch((httpErr: unknown) => {
        steps.logger.warn("http_close_during_teardown_failed", { error: httpErr });
      });
    }
    if (steps.runtime !== null) {
      steps.runtime.closeStore();
    }
    steps.releaseLock();
  }
}

export function isServiceModeEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env["ORCA_SERVICE_MODE"] === "1";
}

export function sanitizeCliErrorMessage(
  err: unknown,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const context = buildServerSanitizerContext({ env });
  const raw = err instanceof Error ? err.message : String(err);
  return sanitizeLogString(raw, context);
}

export function recordStartupFailure(
  err: unknown,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const sanitized = sanitizeCliErrorMessage(err, env);
  const paths = resolveServerPaths({ env });
  if (isOwnerCopyLogDirInIsolatedRun(paths.logDir)) return sanitized;
  const logger = createFileLogger({
    logDir: paths.logDir, maxDiagnosticFileBytes: 2_097_152, maxDiagnosticFiles: 5,
    maxOperationFileBytes: 5_242_880, maxOperationFiles: 10, maxUsageFileBytes: 5_242_880, maxUsageFiles: 10,
    ringBufferSize: 50, sanitizerContext: buildServerSanitizerContext({ env }),
  });
  logger.error("server_startup_failed", { error: err });
  return sanitized;
}

export function attachPreStartupErrorHandlers(
  env: Readonly<Record<string, string | undefined>> = process.env,
  exitProcess: (code: number) => void = (code) => { process.exit(code); },
): () => void {
  const serviceMode = isServiceModeEnv(env);
  const handleFatal = (err: unknown): void => {
    const clean = recordStartupFailure(err, env);
    if (!serviceMode) process.stderr.write(`${clean}\n`);
    exitProcess(1);
  };
  process.on("uncaughtException", handleFatal);
  process.on("unhandledRejection", handleFatal);
  return (): void => {
    process.off("uncaughtException", handleFatal);
    process.off("unhandledRejection", handleFatal);
  };
}

export function attachProcessLifecycleHandlers(
  running: ManagedServerProcess,
  options?: LifecycleHandlerOptions,
): () => void {
  const env = options?.env ?? process.env;
  const exitProcess = options?.exitProcess ?? ((code: number) => { process.exit(code); });
  const crashExitDelayMs = options?.crashExitDelayMs ?? running.shutdownGraceMs + 1000;
  const serviceMode = isServiceModeEnv(env);
  let shuttingDown = false;
  let forceExitTimer: NodeJS.Timeout | null = null;

  const armCrashTimer = (): void => {
    forceExitTimer ??= setTimeout(() => { exitProcess(1); }, crashExitDelayMs);
  };
  const detach = (): void => {
    if (forceExitTimer !== null) { clearTimeout(forceExitTimer); forceExitTimer = null; }
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("uncaughtException", onUncaughtException);
    process.off("unhandledRejection", onUnhandledRejection);
  };
  const beginShutdown = (reason: string, crashTriggered: boolean): void => {
    if (shuttingDown) {
      if (crashTriggered) armCrashTimer();
      return;
    }
    shuttingDown = true;
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    running.logger.operation("server_shutdown_requested", { reason });
    if (crashTriggered) armCrashTimer();
    running.stop().then(
      () => {
        detach();
        if (crashTriggered) exitProcess(1);
        else process.exitCode = 0;
      },
      (err: unknown) => {
        running.logger.error("server_shutdown_failed", { reason, error: err });
        if (!serviceMode) process.stderr.write(`Failed to stop server cleanly: ${sanitizeCliErrorMessage(err, env)}\n`);
        detach();
        exitProcess(1);
      },
    );
  };

  const onSigint = (): void => { beginShutdown("SIGINT", false); };
  const onSigterm = (): void => { beginShutdown("SIGTERM", false); };
  const onUncaughtException = (err: Error): void => {
    running.logger.error("server_uncaught_exception", { error: err });
    beginShutdown("uncaughtException", true);
  };
  const onUnhandledRejection = (reason: unknown): void => {
    running.logger.error("server_unhandled_rejection", { error: reason });
    beginShutdown("unhandledRejection", true);
  };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  process.on("uncaughtException", onUncaughtException);
  process.on("unhandledRejection", onUnhandledRejection);
  return detach;
}
