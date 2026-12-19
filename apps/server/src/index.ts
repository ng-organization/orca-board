import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerType } from "@hono/node-server";
import type { LoadedOrchestrationConfig } from "@orca-board/host-runtime";
import { ConfigValidationError, loadServerConfig, resolveAccountNumberByShortName, resolveAccountShortNameByNumber, type AccountsConfigMap, type LoadConfigOptions, type QuotaSectionConfig, type ServerConfig } from "./adapters/config.ts";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { createOwnerCredentialFileStore } from "./adapters/credential-file.ts";
import type { GithubCliAdapter } from "./adapters/github-cli.ts";
import { createHerdrClient } from "./adapters/herdr-client.ts";
import { createDeniedHerdrDispatch, createHerdrDispatch, type HerdrDispatchPort } from "./adapters/herdr-dispatch.ts";
import { createHerdrProcessScope, type HerdrProcessScope } from "./adapters/herdr-process-scope.ts";
import type { HerdrClientPort } from "./adapters/herdr-types.ts";
import type { FileSliceReaderPort } from "./adapters/local-file-slice-reader.ts";
import { ServerAlreadyRunningError, type ExclusiveFileLock } from "./adapters/lock.ts";
import type { ServerLogger } from "./adapters/logger.ts";
import type { ProjectResolverPort } from "./adapters/project-resolver.ts";
import { PerMachineSerialQueue } from "./adapters/remote-file-slice-reader.ts";
import { createSessionLocator } from "./adapters/session-locator.ts";
import { createSqliteStore, type StoragePort } from "./adapters/sqlite-store.ts";
import { API_PREFIX, createHttpApp } from "./api/http-app.ts";
import { createOwnerAgentFilesRouteHandler } from "./api/owner-agent-files-route.ts";
import { createOwnerLaunchRouteHandler } from "./api/owner-launch-route.ts";
import { createOwnerSendRouteHandler } from "./api/owner-send-route.ts";
import { createOwnerSlashCommandsRouteHandler } from "./api/owner-slash-commands-route.ts";
import { attachPreStartupErrorHandlers, attachProcessLifecycleHandlers, closeHttpServerGracefully, executeServerTeardown, isServiceModeEnv, listenHttpServer, recordStartupFailure, type ServerTeardownSteps } from "./server-lifecycle.ts";
import { assertServerRuntimeNotOwnerCopy, assertServerStartupEnvNotOwnerCopy } from "./server-owner-copy-guard.ts";
import { buildSpawnUrlConfig, createDefaultLoggerAndLock, createGithubCiRuntime, createServerTailscaleHostResolver, loadServerOrchestrationConfig, resolveBoardStaticReader, resolveEffectiveHomeDir, resolveGithubCliTimeoutMs, resolveHerdrEnv, resolveInstalledReleaseMetadata, resolveProjectResolver, type GithubCliAdapterFactory, type StartServerProjectResolverOption, type TailscaleHostResolver } from "./server-bootstrap.ts";
import { createAgentActionService, type AgentActionService } from "./service/agent-action-service.ts";
import { createAgentFilesService, type AgentFilesService } from "./service/agent-files-service.ts";
import { createAgentLaunchService, type AgentLaunchService } from "./service/agent-launch-service.ts";
import { createAgentSlashCommandsService, type AgentSlashCommandsService } from "./service/agent-slash-commands-service.ts";
import { createAuthService, type AuthService } from "./service/auth-service.ts";
import { createBoardService, type BoardService } from "./service/board-service.ts";
import type { CiService } from "./service/ci-service.ts";
import { createConversationService, type ConversationService } from "./service/conversation-service.ts";
import { createBoardEventBus, type BoardEventBus } from "./service/event-bus.ts";
import type { IssuesService } from "./service/issues-service.ts";
import { createOwnerSendService, type OwnerSendService } from "./service/owner-send-service.ts";
import { createQuestionService, type QuestionService } from "./service/question-service.ts";
import { createQuotaService, type QuotaService } from "./service/quota-service.ts";
import { StagedImageStore } from "./service/staged-image-store.ts";
import { wrapHerdrClientWithObserver, type HerdrActivityObserver } from "./service/work-group-report-labels.ts";
import { createWorkGroupService, type WorkGroupService } from "./service/work-group-service.ts";

export {
  API_PREFIX, ConfigValidationError, ServerAlreadyRunningError, loadServerConfig, resolveAccountNumberByShortName, resolveAccountShortNameByNumber,
  type AccountsConfigMap, type AgentActionService, type AgentFilesService, type AgentLaunchService, type AgentSlashCommandsService, type AuthService, type BoardEventBus, type BoardService, type ConversationService,
  type FileSliceReaderPort, type HerdrClientPort, type HerdrDispatchPort, type IssuesService, type LoadConfigOptions, type OwnerSendService, type ProjectResolverPort,
  type QuestionService, type QuotaSectionConfig, type QuotaService, type ServerConfig, type ServerLogger, type SessionLocatorPort, type StoragePort, type WorkGroupService,
};

export interface StartServerOptions {
  readonly config?: ServerConfig; readonly configOptions?: LoadConfigOptions;
  readonly herdrClient?: HerdrClientPort; readonly herdrDispatch?: HerdrDispatchPort;
  readonly projectResolver?: StartServerProjectResolverOption; readonly sessionLocator?: SessionLocatorPort;
  readonly localFileReader?: FileSliceReaderPort;
  readonly createGithubCliAdapter?: GithubCliAdapterFactory; readonly githubCliTimeoutMs?: number;
  readonly claudeHomeDir?: string; readonly claudeBin?: string; readonly agyBin?: string;
  readonly logger?: ServerLogger; readonly boardDistDir?: string; readonly now?: () => Date;
  readonly allowInsecureRemoteSpawnUrl?: boolean;
}

export interface RunningServer {
  readonly config: ServerConfig; readonly host: string; readonly port: number;
  readonly baseUrl: string; readonly startedAt: string; readonly ownerToken: string;
  readonly authService: AuthService; readonly boardService: BoardService;
  readonly conversationService: ConversationService; readonly agentActionService: AgentActionService;
  readonly agentSlashCommandsService: AgentSlashCommandsService; readonly agentFilesService: AgentFilesService;
  readonly ownerSendService: OwnerSendService; readonly questionService: QuestionService; readonly workGroupService: WorkGroupService;
  readonly agentLaunchService: AgentLaunchService; readonly issuesService: IssuesService; readonly quotaService: QuotaService;
  readonly store: StoragePort; readonly logger: ServerLogger;
  isShuttingDown(): boolean; stop(): Promise<void>;
}

interface AssembledRuntime {
  readonly herdrScope: HerdrProcessScope; readonly tailscaleHostResolver: TailscaleHostResolver;
  readonly githubCliAdapter: GithubCliAdapter; readonly store: StoragePort; readonly authService: AuthService;
  readonly ownerToken: string; readonly boardService: BoardService; readonly ciService: CiService; readonly issuesService: IssuesService; readonly quotaService: QuotaService;
  readonly conversationService: ConversationService; readonly agentActionService: AgentActionService;
  readonly agentSlashCommandsService: AgentSlashCommandsService; readonly agentFilesService: AgentFilesService;
  readonly ownerSendService: OwnerSendService; readonly questionService: QuestionService; readonly workGroupService: WorkGroupService;
  readonly agentLaunchService: AgentLaunchService; readonly boundPortRef: { port: number };
}

function resolveHerdrAdapters(config: ServerConfig, logger: ServerLogger, options?: StartServerOptions) {
  const herdrEnv = resolveHerdrEnv(options?.configOptions?.env);
  const envOpt = herdrEnv !== undefined ? { env: herdrEnv } : {};
  const herdrScope = createHerdrProcessScope();
  const herdrClient = options?.herdrClient ?? createHerdrClient({
    bin: config.herdr.bin, ...envOpt, reconnectInitialMs: config.herdr.reconnect_initial_ms,
    reconnectMaxMs: config.herdr.reconnect_max_ms, heartbeatTimeoutMs: config.herdr.heartbeat_timeout_ms, logger, processScope: herdrScope,
  });
  const herdrDispatch = options?.herdrDispatch ?? (options?.herdrClient !== undefined
    ? createDeniedHerdrDispatch("herdrDispatch not provided with custom herdrClient")
    : createHerdrDispatch({ bin: config.herdr.bin, ...envOpt, logger, openConnection: (opts) => herdrScope.openDispatchConnection(opts) }));
  return { herdrScope, herdrClient, herdrDispatch };
}

function createCoreBoardAndWorkGroups(params: {
  readonly config: ServerConfig; readonly orchestration: LoadedOrchestrationConfig;
  readonly herdrClient: HerdrClientPort; readonly herdrDispatch: HerdrDispatchPort;
  readonly projectResolver: ProjectResolverPort; readonly store: StoragePort; readonly authService: AuthService;
  readonly getApiBaseUrl: () => string;
  readonly getRemoteApiBaseUrl: () => string | null;
  readonly allowInsecureRemoteSpawnUrl: boolean;
  readonly logger: ServerLogger; readonly homeOpt: { readonly homeDir: string }; readonly nowOpt: { readonly now?: () => Date };
}) {
  let observer: HerdrActivityObserver | null = null;
  const observedHerdrClient = wrapHerdrClientWithObserver(params.herdrClient, () => observer, (err) => {
    params.logger.warn("work_group_observer_failed", { error: err instanceof Error ? err.message : String(err) });
  });
  const eventBus = createBoardEventBus({
    store: params.store, retentionMaxEvents: params.config.server.sse_retention_max_events, retentionMaxHours: params.config.server.sse_retention_max_hours, ...params.nowOpt,
  });
  params.authService.onDeviceRevoked((deviceId) => { eventBus.closeSubscribersForDevice(deviceId); });
  const boardService = createBoardService({
    herdrClient: observedHerdrClient, projectResolver: params.projectResolver, store: params.store, eventBus, logger: params.logger,
    activityThrottleMs: params.config.server.activity_throttle_ms, crashedAgentRetentionHours: params.config.server.crashed_agent_retention_hours,
    machinePollIntervalMs: params.config.herdr.machine_poll_interval_ms, extraKnownCommands: params.config.agents.known_commands,
    remoteAliases: params.config.projects.remoteAliases, ...params.homeOpt, ...params.nowOpt,
  });
  const workGroupService = createWorkGroupService({
    herdrClient: params.herdrClient, herdrDispatch: params.herdrDispatch, boardService, store: params.store,
    configVersion: params.orchestration.version, roles: params.orchestration.roles, aiPrograms: params.orchestration.aiPrograms, workflow: params.orchestration.workflow,
    authService: params.authService, getApiBaseUrl: params.getApiBaseUrl, getRemoteApiBaseUrl: params.getRemoteApiBaseUrl,
    allowInsecureRemoteSpawnUrl: params.allowInsecureRemoteSpawnUrl, logger: params.logger, ...params.nowOpt,
  });
  observer = { onSnapshot: (s) => workGroupService.handleHerdrSnapshot(s), onEvent: (e) => workGroupService.handleHerdrFactEvent(e) };
  return { boardService, workGroupService };
}

function assembleRuntime(config: ServerConfig, orchestration: LoadedOrchestrationConfig, logger: ServerLogger, options?: StartServerOptions): AssembledRuntime {
  const nowOpt = options?.now !== undefined ? { now: options.now } : {};
  const quotaService = createQuotaService({
    commands: { claude_code: config.providers.claude_code?.quota_command, agy: config.providers.agy?.quota_command, codex: config.providers.codex?.quota_command },
    quotaConfig: config.quota, accountsConfig: config.accounts, logger, ...nowOpt,
  });
  const homeOpt = { homeDir: resolveEffectiveHomeDir(options) };
  const boundPortRef = { port: config.server.port };
  const tailscaleHostResolver = createServerTailscaleHostResolver(config, logger, options);
  const { getApiBaseUrl, getRemoteApiBaseUrl, allowInsecureRemoteSpawnUrl } = buildSpawnUrlConfig({
    apiPrefix: API_PREFIX,
    host: config.server.host,
    tailscaleHostResolver,
    boundPortRef,
    ...(options?.allowInsecureRemoteSpawnUrl !== undefined ? { allowInsecureRemoteSpawnUrl: options.allowInsecureRemoteSpawnUrl } : {}),
    hasCustomHerdrClient: options?.herdrClient !== undefined,
    ...(options?.configOptions?.env !== undefined ? { env: options.configOptions.env } : {}),
  });
  const store = createSqliteStore({ dbFile: config.paths.dbFile, backupsDir: config.paths.backupsDir, stateDir: config.paths.stateDir, ...nowOpt });
  const authService = createAuthService({
    store, logger, credentialFileStore: createOwnerCredentialFileStore(config.paths.credentialsFile),
    ownerTokenOverride: config.ownerTokenOverride, getPairingBoardUrl: () => tailscaleHostResolver.getPairingBoardUrl(boundPortRef.port), ...nowOpt,
  });
  const { herdrScope, herdrClient, herdrDispatch } = resolveHerdrAdapters(config, logger, options);
  const projectResolver = resolveProjectResolver(config, herdrClient, logger, options?.projectResolver);
  const { boardService, workGroupService } = createCoreBoardAndWorkGroups({
    config, orchestration, herdrClient, herdrDispatch, projectResolver, store, authService,
    getApiBaseUrl, getRemoteApiBaseUrl, allowInsecureRemoteSpawnUrl, logger, homeOpt, nowOpt,
  });
  const remoteQueue = new PerMachineSerialQueue();
  const sessionLocator = options?.sessionLocator ?? createSessionLocator({
    herdrClient, remoteQueue, remoteExecTimeoutSeconds: config.herdr.remote_exec_timeout_seconds,
    ...(options?.claudeHomeDir !== undefined ? { claudeHomeDir: options.claudeHomeDir } : {}),
  });
  const conversationService = createConversationService({
    boardService, herdrClient, store, sessionLocator, logger, remoteQueue, remoteExecTimeoutSeconds: config.herdr.remote_exec_timeout_seconds,
    ...(options?.localFileReader !== undefined ? { localFileReader: options.localFileReader } : {}), ...homeOpt, ...nowOpt,
  });
  const stagedImages = new StagedImageStore({ herdrClient, logger, ...nowOpt });
  const agentActionService = createAgentActionService({ boardService, herdrClient, logger, stagedImages, ...nowOpt });
  const agentSlashCommandsService = createAgentSlashCommandsService({ boardService, herdrClient, logger, probeTimeoutSeconds: config.agents.slash_commands_probe_timeout_seconds, ...homeOpt, ...nowOpt });
  const agentFilesService = createAgentFilesService({ boardService, herdrClient, logger, gitTimeoutSeconds: config.herdr.remote_exec_timeout_seconds, ...nowOpt });
  const ownerSendService = createOwnerSendService({ boardService, conversationService, stagedImages, herdrClient, herdrDispatch, logger, remoteQueue, remoteExecTimeoutSeconds: config.herdr.remote_exec_timeout_seconds, ...nowOpt });
  const questionService = createQuestionService({ boardService, conversationService, herdrDispatch, store, logger, roles: orchestration.roles, ...homeOpt, ...nowOpt });
  const agentLaunchService = createAgentLaunchService({
    authService, boardService, herdrClient, herdrDispatch, store, logger, hookBaseDir: join(config.paths.stateDir, "hooks"),
    getLocalApiBaseUrl: () => `http://${config.server.host}:${String(boundPortRef.port)}${API_PREFIX}`, remoteExecTimeoutSeconds: config.herdr.remote_exec_timeout_seconds,
    ...(options?.claudeBin !== undefined ? { claudeBin: options.claudeBin } : {}), ...(options?.agyBin !== undefined ? { agyBin: options.agyBin } : {}), ...nowOpt,
  });
  const { githubCliAdapter, ciService, issuesService } = createGithubCiRuntime({
    boardService, projectResolver, ...(options?.createGithubCliAdapter !== undefined ? { createGithubCliAdapter: options.createGithubCliAdapter } : {}),
    ...(options?.githubCliTimeoutMs !== undefined ? { githubCliTimeoutMs: options.githubCliTimeoutMs } : {}), ...nowOpt,
  });
  return { herdrScope, tailscaleHostResolver, githubCliAdapter, store, authService, ownerToken: authService.ensureOwnerToken(), boardService, ciService, issuesService, quotaService, conversationService, agentActionService, agentSlashCommandsService, agentFilesService, ownerSendService, questionService, workGroupService, agentLaunchService, boundPortRef };
}

async function stopRuntimeServices(runtime: AssembledRuntime): Promise<void> {
  const tailscaleStopPromise = runtime.tailscaleHostResolver.stop(); const herdrClosePromise = runtime.herdrScope.close();
  runtime.githubCliAdapter.dispose(); runtime.quotaService.dispose(); runtime.workGroupService.close();
  runtime.agentLaunchService.close(); runtime.questionService.close(); runtime.agentActionService.close(); runtime.conversationService.close();
  await runtime.boardService.stop(); await Promise.all([herdrClosePromise, tailscaleStopPromise]);
}

function buildRuntimeTeardown(runtime: AssembledRuntime): NonNullable<ServerTeardownSteps["runtime"]> {
  return { stopServices: () => stopRuntimeServices(runtime), flushDeviceUsage: () => { runtime.authService.flushDeviceUsage(); }, closeStore: () => { runtime.store.close(); } };
}

function createRunningServerHandle(params: {
  readonly config: ServerConfig; readonly boundPort: number; readonly startedAt: string;
  readonly runtime: AssembledRuntime; readonly httpServer: ServerType; readonly lock: ExclusiveFileLock;
  readonly logger: ServerLogger; readonly shutdownState: { shuttingDown: boolean };
}): RunningServer {
  let stopPromise: Promise<void> | null = null;
  const performStop = async (): Promise<void> => {
    const closeOutcome = await executeServerTeardown({
      shutdownState: params.shutdownState, runtime: buildRuntimeTeardown(params.runtime), logger: params.logger,
      closeHttp: () => closeHttpServerGracefully(params.httpServer, params.config.server.shutdown_grace_ms), releaseLock: () => { params.lock.release(); },
    });
    params.logger.operation("server_stopped", { forcedHttpClose: closeOutcome.forced });
  };
  return {
    config: params.config, host: params.config.server.host, port: params.boundPort, baseUrl: `http://${params.config.server.host}:${String(params.boundPort)}`,
    startedAt: params.startedAt, ownerToken: params.runtime.ownerToken, authService: params.runtime.authService, boardService: params.runtime.boardService,
    conversationService: params.runtime.conversationService, agentActionService: params.runtime.agentActionService,
    agentSlashCommandsService: params.runtime.agentSlashCommandsService, agentFilesService: params.runtime.agentFilesService,
    ownerSendService: params.runtime.ownerSendService, questionService: params.runtime.questionService, workGroupService: params.runtime.workGroupService,
    agentLaunchService: params.runtime.agentLaunchService, issuesService: params.runtime.issuesService, quotaService: params.runtime.quotaService,
    store: params.runtime.store, logger: params.logger,
    isShuttingDown(): boolean { return params.shutdownState.shuttingDown; },
    stop(): Promise<void> { stopPromise ??= performStop(); return stopPromise; },
  };
}

export async function startServer(options?: StartServerOptions): Promise<RunningServer> {
  resolveGithubCliTimeoutMs(options?.githubCliTimeoutMs);
  if (options?.config === undefined) assertServerStartupEnvNotOwnerCopy(options?.configOptions);
  const config = options?.config ?? loadServerConfig(options?.configOptions);
  assertServerRuntimeNotOwnerCopy(config.paths, config.server.port);
  const orchestration = await loadServerOrchestrationConfig(config, options);
  const { logger, lock } = createDefaultLoggerAndLock(config, options);
  const startedAt = (options?.now ?? (() => new Date()))().toISOString();
  const shutdownState = { shuttingDown: false };
  let runtime: AssembledRuntime | null = null;
  let httpServer: ServerType | null = null;
  try {
    runtime = assembleRuntime(config, orchestration, logger, options);
    const activeRuntime = runtime;
    await Promise.all([activeRuntime.boardService.start(), activeRuntime.tailscaleHostResolver.start()]);
    const readBoardStaticAsset = resolveBoardStaticReader(options);
    const app = createHttpApp({
      authService: activeRuntime.authService, boardService: activeRuntime.boardService, defaultLocale: config.board.defaultLocale,
      ciService: activeRuntime.ciService, issuesService: activeRuntime.issuesService, quotaService: activeRuntime.quotaService,
      conversationService: activeRuntime.conversationService, agentActionService: activeRuntime.agentActionService,
      questionService: activeRuntime.questionService, workGroupService: activeRuntime.workGroupService,
      extraHandlers: [
        createOwnerSendRouteHandler({ authService: activeRuntime.authService, ownerSendService: activeRuntime.ownerSendService, logger }),
        createOwnerLaunchRouteHandler({ authService: activeRuntime.authService, agentLaunchService: activeRuntime.agentLaunchService, logger }),
        createOwnerSlashCommandsRouteHandler({ authService: activeRuntime.authService, agentSlashCommandsService: activeRuntime.agentSlashCommandsService, logger }),
        createOwnerAgentFilesRouteHandler({ authService: activeRuntime.authService, agentFilesService: activeRuntime.agentFilesService, logger }),
      ],
      logger, sseHeartbeatSeconds: config.server.sse_heartbeat_seconds,
      getAllowedHosts: () => activeRuntime.tailscaleHostResolver.getAllowedHosts(),
      getTailscaleHostStatus: () => activeRuntime.tailscaleHostResolver.getHostStatus(),
      getPairingBoardUrl: () => activeRuntime.tailscaleHostResolver.getPairingBoardUrl(activeRuntime.boundPortRef.port),
      ...(readBoardStaticAsset !== undefined ? { readBoardStaticAsset } : {}),
      buildMetadata: resolveInstalledReleaseMetadata(logger), isShuttingDown: () => shutdownState.shuttingDown, pid: process.pid, startedAt,
    });
    const listened = await listenHttpServer((req) => app.fetch(req), config.server.host, config.server.port, () => shutdownState.shuttingDown);
    activeRuntime.boundPortRef.port = listened.boundPort;
    httpServer = listened.server;
    logger.operation("server_started", { host: config.server.host, port: listened.boundPort, isolated: config.paths.isolated });
    return createRunningServerHandle({ config, boundPort: listened.boundPort, startedAt, runtime: activeRuntime, httpServer, lock, logger, shutdownState });
  } catch (err: unknown) {
    const boundHttp = httpServer;
    await executeServerTeardown({
      shutdownState, logger, runtime: runtime !== null ? buildRuntimeTeardown(runtime) : null,
      closeHttp: boundHttp !== null ? () => closeHttpServerGracefully(boundHttp, config.server.shutdown_grace_ms) : null,
      releaseLock: () => { lock.release(); },
    });
    throw err;
  }
}

export async function runServeCli(): Promise<void> {
  const detachEarly = attachPreStartupErrorHandlers(process.env);
  try {
    const running = await startServer();
    if (!isServiceModeEnv(process.env)) process.stdout.write(`orca-board server listening on ${running.baseUrl}${API_PREFIX}\n`);
    attachProcessLifecycleHandlers({
      baseUrl: running.baseUrl, apiPrefix: API_PREFIX, shutdownGraceMs: running.config.server.shutdown_grace_ms,
      logger: running.logger, stop: () => running.stop(),
    });
  } finally {
    detachEarly();
  }
}

function isExecutedDirectly(): boolean {
  const argv1 = process.argv[1];
  if (argv1 === undefined || argv1.length === 0) return false;
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(import.meta.url));
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return false;
    throw err;
  }
}

if (isExecutedDirectly()) {
  runServeCli().catch((err: unknown) => {
    const clean = recordStartupFailure(err, process.env);
    if (!isServiceModeEnv(process.env)) process.stderr.write(`${clean}\n`);
    process.exitCode = 1;
  });
}
