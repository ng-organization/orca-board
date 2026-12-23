import { dirname, join, resolve } from "node:path";
import type { HealthBuildMetadata } from "@orca-board/contract";
import {
  ORCHESTRATION_OVERRIDE_FILE_NAME, loadOrchestrationConfig,
  resolveEffectiveHomeDir as resolveHostHomeDir, type LoadedOrchestrationConfig,
} from "@orca-board/host-runtime";
import { createBoardStaticAssetReader, type BoardStaticAssetReader } from "./adapters/board-static.ts";
import { loadInstalledReleaseMetadata } from "./adapters/release-metadata.ts";
import type { LoadConfigOptions, ServerConfig } from "./adapters/config.ts";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { createGithubCliAdapter, resolveGithubCliTimeoutMs, type GithubCliAdapter, type GithubCliAdapterOptions } from "./adapters/github-cli.ts";
import type { GithubMergeAdapter } from "./adapters/github-merge.ts";
import type { FileSliceReaderPort } from "./adapters/local-file-slice-reader.ts";
import { acquireExclusiveLock, type ExclusiveFileLock } from "./adapters/lock.ts";
import { createFileLogger, type ServerLogger } from "./adapters/logger.ts";
import type { HerdrClientPort } from "./adapters/herdr-types.ts";
import { PROJECT_RESOLUTION_CACHE_FILE_NAME, createFileProjectResolutionCacheStore } from "./adapters/project-resolution-cache.ts";
import { createProjectResolver, type ProjectResolverPort } from "./adapters/project-resolver.ts";
import type { PerMachineSerialQueue } from "./adapters/remote-file-slice-reader.ts";
import { TAILSCALE_HOST_CACHE_FILE_NAME } from "./adapters/tailscale/tailscale-host-cache.ts";
import { createTailscaleHostResolver, type TailscaleHostResolver } from "./adapters/tailscale/tailscale-host-resolver.ts";
import { buildServerSanitizerContext } from "./server-lifecycle.ts";
import { createBoardService, type BoardService } from "./service/board-service.ts";
import type { CiService } from "./service/ci-service.ts";
import { createWiredCiService } from "./service/ci-wiring.ts";
import { createBoardEventBus, type BoardEventBus } from "./service/event-bus.ts";
import { createIssuesService, type IssuesService } from "./service/issues-service.ts";
import type { QuotaService } from "./service/quota-service.ts";
import type { AuthService } from "./service/auth-service.ts";
import { createRecentErrorsService, type RecentErrorsService } from "./service/recent-errors-service.ts";
import { homeDesktopRegistryPath, type DesktopRegistryPath } from "./service/work-group-desktop-registry.ts";
import { createRuntimeWorkGroupQuoteSync } from "./service/work-group-quote-runtime.ts";
import { wrapHerdrClientWithObserver, type HerdrActivityObserver } from "./service/work-group-report-labels.ts";
import { createWorkGroupService, type WorkGroupService } from "./service/work-group-service.ts";
import type { StoragePort } from "./adapters/sqlite-store.ts";
import type { HerdrDispatchPort } from "./adapters/herdr-dispatch.ts";

const DEFAULT_APP_ROOT_DIR = resolve(import.meta.dirname, "../../..");
const DEFAULT_BOARD_DIST_DIR = resolve(import.meta.dirname, "../../board/dist");
const DEFAULT_GITHUB_CLI_CACHE_TTL_MS = 30_000;

export { resolveGithubCliTimeoutMs, type TailscaleHostResolver };
export { createServicePartsRunner, defineServicePart, type ServicePartDeps, type ServicePartRegistry, type ServicePartsRunner } from "./service/service-parts.ts";

export type GithubCliAdapterFactory = (options: GithubCliAdapterOptions) => GithubCliAdapter;

export type StartServerProjectResolverOption =
  | ProjectResolverPort
  | (Omit<ProjectResolverPort, "lookupRemoteRepo"> & Partial<Pick<ProjectResolverPort, "lookupRemoteRepo">>);

export function resolveProjectResolver(
  config: ServerConfig,
  herdrClient: HerdrClientPort,
  logger: ServerLogger,
  resolver?: StartServerProjectResolverOption,
  now?: () => Date,
): ProjectResolverPort {
  if (resolver === undefined) {
    const store = createFileProjectResolutionCacheStore(join(config.paths.stateDir, PROJECT_RESOLUTION_CACHE_FILE_NAME), logger);
    return createProjectResolver({
      herdrClient, cacheTtlMs: config.herdr.project_cache_ttl_ms, remoteExecTimeoutSeconds: config.herdr.remote_exec_timeout_seconds,
      remoteAliases: config.projects.remoteAliases, store, ...(now !== undefined ? { now: () => now().getTime() } : {}), logger,
    });
  }
  return {
    resolveProject: (input) => resolver.resolveProject(input),
    lookupRemoteRepo: (projectId) => resolver.lookupRemoteRepo?.(projectId) ?? Promise.resolve(null),
    clearCache: () => { resolver.clearCache(); },
    ...(resolver.onProjectResolved !== undefined ? { onProjectResolved: (l) => resolver.onProjectResolved?.(l) ?? (() => undefined) } : {}),
    ...(resolver.setRetryActiveChecker !== undefined ? { setRetryActiveChecker: (c) => { resolver.setRetryActiveChecker?.(c); } } : {}),
    ...(resolver.pruneInactiveRetries !== undefined ? { pruneInactiveRetries: () => { resolver.pruneInactiveRetries?.(); } } : {}),
    ...(resolver.cancelRetry !== undefined ? { cancelRetry: (m, c) => { resolver.cancelRetry?.(m, c); } } : {}),
    ...(resolver.cancelRetriesForMachine !== undefined ? { cancelRetriesForMachine: (m) => { resolver.cancelRetriesForMachine?.(m); } } : {}),
    ...(resolver.dispose !== undefined ? { dispose: () => { resolver.dispose?.(); } } : {}),
  };
}

export interface StartupHelperOptions {
  readonly configOptions?: LoadConfigOptions;
  readonly logger?: ServerLogger;
  readonly boardDistDir?: string;
  readonly now?: () => Date;
}

export function resolveEffectiveHomeDir(options?: StartupHelperOptions): string {
  return resolveHostHomeDir(
    options?.configOptions?.env ?? process.env,
    options?.configOptions?.homeDir,
  );
}

export function resolveHerdrEnv(
  raw: Readonly<Record<string, string | undefined>> | undefined,
): Readonly<Record<string, string | undefined>> | undefined {
  if (raw === undefined) return undefined;
  return !("PATH" in raw) && process.env["PATH"] !== undefined
    ? { PATH: process.env["PATH"], ...raw }
    : raw;
}

export function createServerTailscaleHostResolver(
  config: ServerConfig,
  logger: ServerLogger,
  options?: StartupHelperOptions,
): TailscaleHostResolver {
  const subprocessEnv = resolveHerdrEnv(options?.configOptions?.env);
  return createTailscaleHostResolver({
    bin: config.tailscale.bin,
    refreshSeconds: config.tailscale.refresh_seconds,
    cacheFilePath: join(config.paths.stateDir, TAILSCALE_HOST_CACHE_FILE_NAME),
    ...(subprocessEnv !== undefined ? { env: subprocessEnv } : {}),
    logger,
  });
}

function buildBootstrapSanitizerContext(config: ServerConfig, options?: StartupHelperOptions) {
  const homeDir = resolveEffectiveHomeDir(options);
  const extraSecrets = config.ownerTokenOverride !== null ? [config.ownerTokenOverride] : [];
  return buildServerSanitizerContext({
    homeDir,
    ...(options?.configOptions?.env !== undefined ? { env: options.configOptions.env } : {}),
    ...(extraSecrets.length > 0 ? { extraSecrets } : {}),
  });
}

function createDefaultLogger(config: ServerConfig, options?: StartupHelperOptions): ServerLogger {
  return createFileLogger({
    logDir: config.paths.logDir, maxDiagnosticFileBytes: config.logging.max_diagnostic_file_bytes,
    maxDiagnosticFiles: config.logging.max_diagnostic_files, maxOperationFileBytes: config.logging.max_operation_file_bytes,
    maxOperationFiles: config.logging.max_operation_files, maxUsageFileBytes: config.logging.max_usage_file_bytes,
    maxUsageFiles: config.logging.max_usage_files, ringBufferSize: config.logging.ring_buffer_size,
    sanitizerContext: buildBootstrapSanitizerContext(config, options),
    ...(options?.now !== undefined ? { now: options.now } : {}),
  });
}

export function createServerRecentErrorsService(config: ServerConfig, logger: ServerLogger, options?: StartupHelperOptions): RecentErrorsService {
  return createRecentErrorsService({
    logger, sanitizerContext: buildBootstrapSanitizerContext(config, options),
    ...(options?.now !== undefined ? { now: options.now } : {}),
  });
}

export function createDefaultLoggerAndLock(
  config: ServerConfig,
  options?: StartupHelperOptions,
): { readonly logger: ServerLogger; readonly lock: ExclusiveFileLock } {
  const logger = options?.logger ?? createDefaultLogger(config, options);
  const lock = acquireExclusiveLock({
    lockFile: config.paths.lockFile,
    port: config.server.port,
    ...(options?.now !== undefined ? { now: options.now } : {}),
  });
  return { logger, lock };
}

export function resolveInstalledReleaseMetadata(
  logger?: ServerLogger,
): HealthBuildMetadata {
  return loadInstalledReleaseMetadata(DEFAULT_APP_ROOT_DIR, logger);
}

export function resolveBoardStaticReader(
  options?: StartupHelperOptions,
): BoardStaticAssetReader | undefined {
  if (options?.boardDistDir !== undefined) {
    const trimmed = options.boardDistDir.trim();
    return trimmed.length > 0 ? (createBoardStaticAssetReader(trimmed) ?? undefined) : undefined;
  }
  const envMap = options?.configOptions?.env ?? process.env;
  const fromEnv = envMap["ORCA_BOARD_DIST_DIR"]?.trim();
  const targetDir = fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : DEFAULT_BOARD_DIST_DIR;
  return createBoardStaticAssetReader(targetDir) ?? undefined;
}

export function createGithubCiRuntime(params: {
  readonly boardService: BoardService; readonly projectResolver: ProjectResolverPort;
  readonly herdrClient?: Pick<HerdrClientPort, "getDoc">; readonly logger?: Pick<ServerLogger, "warn">;
  readonly createGithubCliAdapter?: GithubCliAdapterFactory; readonly githubCliTimeoutMs?: number; readonly now?: () => Date;
}): {
  readonly githubCliAdapter: GithubCliAdapter; readonly ciService: CiService; readonly issuesService: IssuesService;
} {
  const factory = params.createGithubCliAdapter ?? createGithubCliAdapter;
  const timeoutMs = resolveGithubCliTimeoutMs(params.githubCliTimeoutMs);
  const nowFn = params.now;
  const githubCliAdapter = factory({
    timeoutMs,
    cacheTtlMs: DEFAULT_GITHUB_CLI_CACHE_TTL_MS,
    ...(nowFn !== undefined ? { now: () => nowFn().getTime() } : {}),
  });
  const ciService = createWiredCiService({
    boardService: params.boardService,
    projectResolver: params.projectResolver,
    githubCliAdapter,
  });
  const issuesService = createIssuesService({
    boardService: params.boardService, projectResolver: params.projectResolver, githubCli: githubCliAdapter,
    ...(params.herdrClient !== undefined ? { herdrClient: params.herdrClient } : {}),
    ...(params.logger !== undefined ? { logger: params.logger } : {}),
    ...(nowFn !== undefined ? { now: nowFn } : {}),
  });
  return { githubCliAdapter, ciService, issuesService };
}

export function loadServerOrchestrationConfig(
  config: ServerConfig,
  options?: StartupHelperOptions,
  localCoreId?: string | null,
  logger?: Pick<ServerLogger, "warn">,
): Promise<LoadedOrchestrationConfig> {
  const localOverridePath = join(dirname(config.paths.configFile), ORCHESTRATION_OVERRIDE_FILE_NAME);
  return loadOrchestrationConfig({
    localOverridePath,
    env: options?.configOptions?.env ?? process.env,
    ...(localCoreId !== undefined ? { localCoreId } : {}),
    ...(logger !== undefined ? { logger } : {}),
  });
}

export function buildSpawnUrlConfig(params: {
  readonly apiPrefix: string;
  readonly host: string;
  readonly tailscaleHostResolver: TailscaleHostResolver;
  readonly boundPortRef: { port: number };
  readonly allowInsecureRemoteSpawnUrl?: boolean;
  readonly hasCustomHerdrClient: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): {
  readonly getApiBaseUrl: () => string;
  readonly getRemoteApiBaseUrl: () => string | null;
  readonly allowInsecureRemoteSpawnUrl: boolean;
} {
  const getApiBaseUrl = (): string => {
    const pairingUrl = params.tailscaleHostResolver.getPairingBoardUrl(params.boundPortRef.port);
    if (pairingUrl !== null) return `${pairingUrl.replace(/\/$/u, "")}${params.apiPrefix}`;
    if (params.boundPortRef.port <= 0) return "";
    return `http://${params.host}:${String(params.boundPortRef.port)}${params.apiPrefix}`;
  };
  const getRemoteApiBaseUrl = (): string | null => {
    const pairingUrl = params.tailscaleHostResolver.getPairingBoardUrl(params.boundPortRef.port);
    return pairingUrl !== null ? `${pairingUrl.replace(/\/$/u, "")}${params.apiPrefix}` : null;
  };
  const allowInsecureRemoteSpawnUrl =
    params.allowInsecureRemoteSpawnUrl ??
    (params.hasCustomHerdrClient &&
      params.env?.["NODE_ENV"] !== "production" &&
      process.env["VITEST"] === "true");
  return { getApiBaseUrl, getRemoteApiBaseUrl, allowInsecureRemoteSpawnUrl };
}

function registerDeviceRevocationCleanup(
  authService: AuthService, eventBus: BoardEventBus,
  workGroupService: WorkGroupService, logger: ServerLogger,
): void {
  authService.onDeviceRevoked((deviceId) => {
    eventBus.closeSubscribersForDevice(deviceId);
    if (deviceId.startsWith("dev:")) return;
    void workGroupService.removeMachineQuoteSnapshot(deviceId).catch((err: unknown) => {
      logger.warn("work_group_quote_snapshot_remove_failed", { machine: deviceId, reason: err instanceof Error ? err.message : String(err) });
    });
  });
}

export function createCoreBoardAndWorkGroups(params: {
  readonly config: ServerConfig; readonly orchestration: LoadedOrchestrationConfig;
  readonly herdrClient: HerdrClientPort; readonly herdrDispatch: HerdrDispatchPort;
  readonly projectResolver: ProjectResolverPort; readonly store: StoragePort;
  readonly authService: AuthService; readonly quotaService?: QuotaService;
  readonly getApiBaseUrl: () => string; readonly getRemoteApiBaseUrl: () => string | null;
  readonly allowInsecureRemoteSpawnUrl: boolean; readonly githubMergeAdapter?: GithubMergeAdapter;
  readonly mergePollIntervalMs?: number; readonly reportLabelWakeDelayMs?: number; readonly desktopRegistryPath?: DesktopRegistryPath; readonly env?: Readonly<Record<string, string | undefined>>;
  readonly sessionLocator?: SessionLocatorPort; readonly localFileReader?: FileSliceReaderPort; readonly remoteQueue?: PerMachineSerialQueue;
  readonly logger: ServerLogger; readonly homeOpt: { readonly homeDir: string }; readonly nowOpt: { readonly now?: () => Date };
}): { readonly boardService: BoardService; readonly workGroupService: WorkGroupService; readonly eventBus: BoardEventBus } {
  let observer: HerdrActivityObserver | null = null;
  const observedHerdrClient = wrapHerdrClientWithObserver(params.herdrClient, () => observer, (err) => {
    params.logger.warn("work_group_observer_failed", { error: err instanceof Error ? err.message : String(err) });
  });
  const eventBus = createBoardEventBus({
    store: params.store, retentionMaxEvents: params.config.server.sse_retention_max_events, retentionMaxHours: params.config.server.sse_retention_max_hours, ...params.nowOpt,
  });
  const boardService = createBoardService({
    herdrClient: observedHerdrClient, projectResolver: params.projectResolver, store: params.store, eventBus, logger: params.logger,
    activityThrottleMs: params.config.server.activity_throttle_ms, crashedAgentRetentionHours: params.config.server.crashed_agent_retention_hours,
    machinePollIntervalMs: params.config.herdr.machine_poll_interval_ms, extraKnownCommands: params.config.agents.known_commands,
    remoteAliases: params.config.projects.remoteAliases,
    localMachineLabel: params.config.board.localMachineLabel,
    limits: params.orchestration.limits, remoteExecTimeoutSeconds: params.config.herdr.remote_exec_timeout_seconds,
    ...(params.sessionLocator !== undefined ? { sessionLocator: params.sessionLocator } : {}),
    ...(params.localFileReader !== undefined ? { localFileReader: params.localFileReader } : {}),
    ...(params.remoteQueue !== undefined ? { remoteQueue: params.remoteQueue } : {}),
    ...params.homeOpt, ...params.nowOpt,
  });
  const quoteSync = createRuntimeWorkGroupQuoteSync({
    herdrClient: params.herdrClient, herdrDispatch: params.herdrDispatch, boardService, store: params.store,
    homeDir: params.homeOpt.homeDir, ...(params.env !== undefined ? { env: params.env } : {}), ...params.nowOpt,
  });
  const workGroupService = createWorkGroupService({
    herdrClient: params.herdrClient, herdrDispatch: params.herdrDispatch, boardService, store: params.store, eventBus,
    configVersion: params.orchestration.version, roles: params.orchestration.roles, aiPrograms: params.orchestration.aiPrograms,
    workflow: params.orchestration.workflow, accountBindings: params.orchestration.accountBindings,
    projectResolver: params.projectResolver, mergeConfig: params.orchestration.merge,
    projectOverrides: params.orchestration.projectOverrides, projectMergeMethodOrigins: params.orchestration.projectMergeMethodOrigins,
    ...(params.githubMergeAdapter !== undefined ? { githubMergeAdapter: params.githubMergeAdapter } : {}),
    ...(params.mergePollIntervalMs !== undefined ? { mergePollIntervalMs: params.mergePollIntervalMs } : {}),
    ...(params.reportLabelWakeDelayMs !== undefined ? { reportLabelWakeDelayMs: params.reportLabelWakeDelayMs } : {}),
    ...(params.desktopRegistryPath !== undefined || !params.config.paths.isolated ? { desktopRegistryPath: params.desktopRegistryPath ?? homeDesktopRegistryPath } : {}),
    supervisorLimits: params.orchestration.limits, mainAheadWatches: params.orchestration.mainAhead,
    ...(params.quotaService !== undefined ? { quotaService: params.quotaService } : {}), quoteSync,
    authService: params.authService, stateDir: params.config.paths.stateDir, getApiBaseUrl: params.getApiBaseUrl, getRemoteApiBaseUrl: params.getRemoteApiBaseUrl,
    allowInsecureRemoteSpawnUrl: params.allowInsecureRemoteSpawnUrl, logger: params.logger, ...params.nowOpt,
  });
  registerDeviceRevocationCleanup(params.authService, eventBus, workGroupService, params.logger);
  observer = { onSnapshot: (s) => workGroupService.handleHerdrSnapshot(s), onEvent: (e) => workGroupService.handleHerdrFactEvent(e) };
  return { boardService, workGroupService, eventBus };
}
