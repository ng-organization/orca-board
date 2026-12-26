// 后台总装配里跟 AI 本身打交道的几个服务（对话、动作、斜杠命令、文件、发话、提问、提醒、起 AI）。
import { join } from "node:path";
import type { LoadedOrchestrationConfig } from "@orca-board/host-runtime";
import type { LoadConfigOptions, ServerConfig } from "./adapters/config.ts";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import type { HerdrDispatchPort } from "./adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "./adapters/herdr-types.ts";
import type { FileSliceReaderPort } from "./adapters/local-file-slice-reader.ts";
import type { ServerLogger } from "./adapters/logger.ts";
import type { PerMachineSerialQueue } from "./adapters/remote-file-slice-reader.ts";
import type { StoragePort } from "./adapters/sqlite-store.ts";
import { API_PREFIX } from "./api/http-app.ts";
import { createAgentActionService, type AgentActionService } from "./service/agent-action-service.ts";
import { createAgentFilesService, type AgentFilesService } from "./service/agent-files-service.ts";
import { createAgentLaunchService, type AgentLaunchService } from "./service/agent-launch-service.ts";
import { createAgentSlashCommandsService, type AgentSlashCommandsService } from "./service/agent-slash-commands-service.ts";
import { createAlertsService, type AlertsService, type StartServerAlertsOptions } from "./service/alerts-service.ts";
import type { LiveOrchestrationTables } from "./service/orchestration-config-holder.ts";
import type { AuthService } from "./service/auth-service.ts";
import type { BoardService } from "./service/board-service.ts";
import { createConversationService, type ConversationService } from "./service/conversation-service.ts";
import type { BoardEventBus } from "./service/event-bus.ts";
import { createOwnerSendService, type OwnerSendService } from "./service/owner-send-service.ts";
import { createQuestionService, type QuestionService } from "./service/question-service.ts";
import { StagedImageStore } from "./service/staged-image-store.ts";
import type { WatchdogNotificationLedger } from "./service/watchdog-notification-ledger.ts";

interface AgentServicesOptions {
  readonly configOptions?: LoadConfigOptions; readonly localFileReader?: FileSliceReaderPort;
  readonly claudeBin?: string; readonly agyBin?: string; readonly alerts?: StartServerAlertsOptions;
}

function createRuntimeAlertsService(params: {
  readonly config: ServerConfig; readonly store: StoragePort; readonly authService: AuthService; readonly boardService: BoardService; readonly questionService: QuestionService;
  readonly eventBus: BoardEventBus; readonly notificationLedger?: WatchdogNotificationLedger; readonly logger: ServerLogger; readonly homeOpt: { readonly homeDir: string }; readonly nowOpt: { readonly now?: () => Date }; readonly options?: AgentServicesOptions;
}): AlertsService {
  return createAlertsService({
    dataDir: params.config.paths.dataDir, defaultLocale: params.config.board.defaultLocale, store: params.store, authService: params.authService,
    boardService: params.boardService, questionService: params.questionService, eventBus: params.eventBus,
    ...(params.notificationLedger !== undefined ? { notificationLedger: params.notificationLedger } : {}),
    logger: params.logger, ...params.homeOpt, ...params.nowOpt,
    ...(params.options?.configOptions?.env !== undefined ? { env: params.options.configOptions.env } : {}), ...(params.options?.alerts !== undefined ? { alerts: params.options.alerts } : {}),
  });
}

interface AgentServices {
  readonly conversationService: ConversationService; readonly agentActionService: AgentActionService;
  readonly agentSlashCommandsService: AgentSlashCommandsService; readonly agentFilesService: AgentFilesService;
  readonly ownerSendService: OwnerSendService; readonly questionService: QuestionService;
  readonly alertsService: AlertsService; readonly agentLaunchService: AgentLaunchService;
}

export function createRuntimeAgentAndAlertsServices(params: {
  readonly config: ServerConfig; readonly orchestration: LoadedOrchestrationConfig;
  readonly getOrchestration: () => LiveOrchestrationTables;
  readonly herdrClient: HerdrClientPort; readonly herdrDispatch: HerdrDispatchPort;
  readonly remoteQueue: PerMachineSerialQueue; readonly sessionLocator: SessionLocatorPort;
  readonly store: StoragePort; readonly authService: AuthService; readonly boardService: BoardService;
  readonly eventBus: BoardEventBus; readonly notificationLedger?: WatchdogNotificationLedger; readonly logger: ServerLogger; readonly boundPortRef: { port: number };
  readonly homeOpt: { readonly homeDir: string }; readonly nowOpt: { readonly now?: () => Date };
  readonly options?: AgentServicesOptions;
}): AgentServices {
  const { config, orchestration, getOrchestration, herdrClient, herdrDispatch, remoteQueue, sessionLocator, store, authService, boardService, eventBus, notificationLedger, logger, boundPortRef, homeOpt, nowOpt, options } = params;
  const conversationService = createConversationService({
    boardService, herdrClient, store, sessionLocator, logger, remoteQueue, remoteExecTimeoutSeconds: config.herdr.remote_exec_timeout_seconds,
    ...(options?.localFileReader !== undefined ? { localFileReader: options.localFileReader } : {}), ...homeOpt, ...nowOpt,
  });
  const stagedImages = new StagedImageStore({ herdrClient, logger, ...nowOpt });
  const agentActionService = createAgentActionService({ boardService, herdrClient, logger, stagedImages, ...nowOpt });
  const agentSlashCommandsService = createAgentSlashCommandsService({ boardService, herdrClient, logger, probeTimeoutSeconds: config.agents.slash_commands_probe_timeout_seconds, ...homeOpt, ...nowOpt });
  const agentFilesService = createAgentFilesService({ boardService, herdrClient, logger, gitTimeoutSeconds: config.herdr.remote_exec_timeout_seconds, ...nowOpt });
  const ownerSendService = createOwnerSendService({ boardService, conversationService, stagedImages, herdrClient, herdrDispatch, agentSlashCommandsService, logger, remoteQueue, remoteExecTimeoutSeconds: config.herdr.remote_exec_timeout_seconds, ...nowOpt });
  const questionService = createQuestionService({ boardService, conversationService, herdrDispatch, store, logger, roles: orchestration.roles, getOrchestration, ...homeOpt, ...nowOpt });
  const alertsService = createRuntimeAlertsService({ config, store, authService, boardService, questionService, eventBus, ...(notificationLedger !== undefined ? { notificationLedger } : {}), logger, homeOpt, nowOpt, ...(options !== undefined ? { options } : {}) });
  const agentLaunchService = createAgentLaunchService({
    authService, boardService, herdrClient, herdrDispatch, store, logger, hookBaseDir: join(config.paths.stateDir, "hooks"),
    getLocalApiBaseUrl: () => `http://${config.server.host}:${String(boundPortRef.port)}${API_PREFIX}`, remoteExecTimeoutSeconds: config.herdr.remote_exec_timeout_seconds,
    ...(options?.claudeBin !== undefined ? { claudeBin: options.claudeBin } : {}), ...(options?.agyBin !== undefined ? { agyBin: options.agyBin } : {}), ...nowOpt,
  });
  return { conversationService, agentActionService, agentSlashCommandsService, agentFilesService, ownerSendService, questionService, alertsService, agentLaunchService };
}
