// 后台总装配里的看板服务和工作组服务。
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import type { GithubMergeAdapter } from "./adapters/github-merge.ts";
import type { HerdrDispatchPort } from "./adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "./adapters/herdr-types.ts";
import type { FileSliceReaderPort } from "./adapters/local-file-slice-reader.ts";
import type { ServerLogger } from "./adapters/logger.ts";
import type { ProjectResolverPort } from "./adapters/project-resolver.ts";
import type { PerMachineSerialQueue } from "./adapters/remote-file-slice-reader.ts";
import type { StoragePort } from "./adapters/sqlite-store.ts";
import type { ServerConfig } from "./adapters/config.ts";
import type { LoadedOrchestrationConfig } from "@orca-board/host-runtime";
import type { LiveOrchestrationTables } from "./service/orchestration-config-holder.ts";
import type { AuthService } from "./service/auth-service.ts";
import { createBoardService, type BoardService } from "./service/board-service.ts";
import { createBoardEventBus, type BoardEventBus } from "./service/event-bus.ts";
import type { QuotaService } from "./service/quota-service.ts";
import type { WatchdogNotificationLedger } from "./service/watchdog-notification-ledger.ts";
import { homeDesktopRegistryPath, type DesktopRegistryPath } from "./service/work-group-desktop-registry.ts";
import { createRuntimeWorkGroupQuoteSync } from "./service/work-group-quote-runtime.ts";
import { wrapHerdrClientWithObserver, type HerdrActivityObserver } from "./service/work-group-report-labels.ts";
import { createWorkGroupService, type WorkGroupService } from "./service/work-group-service.ts";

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
  readonly getOrchestration: () => LiveOrchestrationTables;
  readonly herdrClient: HerdrClientPort; readonly herdrDispatch: HerdrDispatchPort;
  readonly projectResolver: ProjectResolverPort; readonly store: StoragePort;
  readonly authService: AuthService; readonly quotaService?: QuotaService;
  readonly getApiBaseUrl: () => string; readonly getRemoteApiBaseUrl: () => string | null;
  readonly allowInsecureRemoteSpawnUrl: boolean; readonly githubMergeAdapter?: GithubMergeAdapter;
  readonly mergePollIntervalMs?: number; readonly reportLabelWakeDelayMs?: number; readonly desktopRegistryPath?: DesktopRegistryPath; readonly env?: Readonly<Record<string, string | undefined>>;
  readonly sessionLocator?: SessionLocatorPort; readonly localFileReader?: FileSliceReaderPort; readonly remoteQueue?: PerMachineSerialQueue;
  readonly notificationLedger?: WatchdogNotificationLedger;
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
    ...(params.notificationLedger !== undefined ? { notificationLedger: params.notificationLedger } : {}),
    configVersion: params.orchestration.version, roles: params.orchestration.roles, aiPrograms: params.orchestration.aiPrograms,
    workflow: params.orchestration.workflow, accountBindings: params.orchestration.accountBindings, getOrchestration: params.getOrchestration,
    projectResolver: params.projectResolver, mergeConfig: params.orchestration.merge,
    projectOverrides: params.orchestration.projectOverrides, projectMergeMethodOrigins: params.orchestration.projectMergeMethodOrigins,
    ...(params.githubMergeAdapter !== undefined ? { githubMergeAdapter: params.githubMergeAdapter } : {}),
    ...(params.mergePollIntervalMs !== undefined ? { mergePollIntervalMs: params.mergePollIntervalMs } : {}),
    ...(params.reportLabelWakeDelayMs !== undefined ? { reportLabelWakeDelayMs: params.reportLabelWakeDelayMs } : {}),
    ...(params.desktopRegistryPath !== undefined || !params.config.paths.isolated ? { desktopRegistryPath: params.desktopRegistryPath ?? homeDesktopRegistryPath } : {}),
    supervisorLimits: params.orchestration.limits, knownCommands: params.config.agents.known_commands, mainAheadWatches: params.orchestration.mainAhead,
    ...(params.quotaService !== undefined ? { quotaService: params.quotaService } : {}), quoteSync,
    ...(params.sessionLocator !== undefined ? { sessionLocator: params.sessionLocator } : {}),
    authService: params.authService, stateDir: params.config.paths.stateDir, getApiBaseUrl: params.getApiBaseUrl, getRemoteApiBaseUrl: params.getRemoteApiBaseUrl,
    allowInsecureRemoteSpawnUrl: params.allowInsecureRemoteSpawnUrl, logger: params.logger, ...params.nowOpt,
  });
  registerDeviceRevocationCleanup(params.authService, eventBus, workGroupService, params.logger);
  observer = { onSnapshot: (s) => workGroupService.handleHerdrSnapshot(s), onEvent: (e) => workGroupService.handleHerdrFactEvent(e) };
  return { boardService, workGroupService, eventBus };
}
