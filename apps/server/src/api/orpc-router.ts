import { baseContract, type BoardLocale, type Segment5BoardEvent } from "@orca-board/contract";
import { implement } from "@orpc/server";
import type { AgentActionService } from "../service/agent-action-service.ts";
import type { AgentFilesService } from "../service/agent-files-service.ts";
import type { AgentLaunchService } from "../service/agent-launch-service.ts";
import type { AgentSlashCommandsService } from "../service/agent-slash-commands-service.ts";
import type { AuthService } from "../service/auth-service.ts";
import type { BoardService } from "../service/board-service.ts";
import { CiProjectNotFoundError, type CiService } from "../service/ci-service.ts";
import type { ConversationService } from "../service/conversation-service.ts";
import type { IssuesService } from "../service/issues-service.ts";
import type { OwnerSendService } from "../service/owner-send-service.ts";
import type { QuestionService } from "../service/question-service.ts";
import { resolveAgentQuota } from "../service/quota-agent.ts";
import type { QuotaService } from "../service/quota-service.ts";
import type { SessionQuotaStore } from "../service/quota-session-store.ts";
import type { RecentErrorsService } from "../service/recent-errors-service.ts";
import type { WorkGroupService } from "../service/work-group-service.ts";
import { attachDevicePushStatuses, requireAlertsService, runAlertsCall, type AlertsRouterService } from "./alerts-handlers.ts";
import { throwIssuesServiceError } from "./issues-handlers.ts";
import {
  attachLeaseToStream, createContractAuthMiddleware, parseOptionalAfterSeq, requireAuth, requireIdentity,
  type ApiLogger, type AuthRequireTracking, type RequestContext,
} from "./orpc-shared.ts";
import { dispatchWatchTerminalScreen, resolveRecentErrorsService, runTrackedLeaseStream, wrapTrackedLeaseStream } from "./unexpected-error-handling.ts";
import {
  dispatchAgentInterrupt, dispatchAgentLaunch, dispatchAgentRename, dispatchAgentUploadImage,
  dispatchListAgentFiles, dispatchListSlashCommands, dispatchOwnerSendMessage,
} from "./owner-handlers.ts";
import {
  buildOrpcError, dispatchTerminalScreenInput, openConversationEventStream, requireService, throwConversationError,
  throwPinTerminalError, throwReadTerminalError, wrapBoardEventStream,
} from "./segment3-handlers.ts";
import { throwQuestionServiceError } from "./segment5-handlers.ts";
import {
  CHECK_DEVICE_RAW_BODY_SPEC, DISBAND_RAW_BODY_SPEC, DISPATCH_RAW_BODY_SPEC, MERGE_RAW_BODY_SPEC, SPAWN_RAW_BODY_SPEC, START_SIDE_RAW_BODY_SPEC, WAIT_ALL_RAW_BODY_SPEC,
  createRefusedReportMiddleware, requireWorkGroupService, runCheckedWorkGroupCall, unwrapWorkGroupResult,
} from "./work-group-handlers.ts";

export { attachLeaseToStream };

export interface CreateOrpcRouterOptions {
  readonly authService: AuthService; readonly boardService: BoardService; readonly logger: ApiLogger;
  readonly defaultLocale?: BoardLocale | null; readonly ciService?: CiService; readonly issuesService?: IssuesService;
  readonly alertsService?: AlertsRouterService;
  readonly quotaService?: QuotaService; readonly sessionQuotaStore?: SessionQuotaStore;
  readonly sessionQuotaStaleSeconds?: number; readonly now?: () => Date;
  readonly conversationService?: ConversationService;
  readonly agentActionService?: AgentActionService; readonly ownerSendService?: OwnerSendService;
  readonly agentLaunchService?: AgentLaunchService; readonly agentSlashCommandsService?: AgentSlashCommandsService;
  readonly agentFilesService?: AgentFilesService; readonly questionService?: QuestionService;
  readonly workGroupService?: WorkGroupService; readonly recentErrorsService?: RecentErrorsService;
  readonly getPairingBoardUrl?: () => string | null;
}

interface ResolvedRouterOptions extends CreateOrpcRouterOptions {
  readonly recentErrorsService: RecentErrorsService;
}

const trackCtx = (ctx: { readonly procedurePath: string }, opts: ResolvedRouterOptions): AuthRequireTracking => ({
  step: ctx.procedurePath, logger: opts.logger, recentErrors: opts.recentErrorsService,
});

function createGuardedImplementer(options: ResolvedRouterOptions) {
  return implement(baseContract).$context<RequestContext>().use(createContractAuthMiddleware(options.authService, options.logger, options.recentErrorsService));
}

type GuardedImplementer = ReturnType<typeof createGuardedImplementer>;

function buildAgentHandlers(guarded: GuardedImplementer, options: ResolvedRouterOptions) {
  return {
    list: guarded.agents.list.handler(({ context }) => options.boardService.listAgents(requireIdentity(context.identity, trackCtx(context, options)))),
    markRead: guarded.agents.markRead.handler(({ input, errors }) => {
      const result = options.boardService.markAgentRead(input.agentId, input.upToTurn);
      if (!result.ok) throw errors.AGENT_NOT_FOUND({ data: { params: { agentId: input.agentId }, retryable: false, aiHint: "verify_agent_id" } });
      return result.output;
    }),
    rename: guarded.agents.rename.handler(({ input }) => dispatchAgentRename(options.boardService, input)),
    uploadImage: guarded.agents.uploadImage.handler(({ input }) => dispatchAgentUploadImage(options.agentActionService, input)),
    interrupt: guarded.agents.interrupt.handler(({ input }) => dispatchAgentInterrupt(options.agentActionService, input)),
    sendMessage: guarded.agents.sendMessage.handler(({ input, context }) =>
      dispatchOwnerSendMessage(options.ownerSendService, input, context.idempotencyKeyHeader),
    ),
    launch: guarded.agents.launch.handler(({ input }) => dispatchAgentLaunch(options.agentLaunchService, input)),
    listSlashCommands: guarded.agents.listSlashCommands.handler(({ input }) => dispatchListSlashCommands(options.agentSlashCommandsService, input)),
    listFiles: guarded.agents.listFiles.handler(({ input }) => dispatchListAgentFiles(options.agentFilesService, input)),
  };
}

function buildQuestionHandlers(guarded: GuardedImplementer, options: ResolvedRouterOptions) {
  const svc = () => requireService(options.questionService);
  const auth = (ctx: { readonly auth: Parameters<typeof requireAuth>[0]; readonly procedurePath: string }) => requireAuth(ctx.auth, trackCtx(ctx, options));
  return {
    register: guarded.questions.register.handler(({ input, context }) => { const res = svc().registerQuestion(auth(context), input); if (!res.ok) throwQuestionServiceError(res); return res.output; }),
    wait: guarded.questions.wait.handler(async ({ input, context, signal }) => { const res = await svc().waitQuestion(auth(context), input, signal ?? context.signal); if (!res.ok) throwQuestionServiceError(res); return res.output; }),
    cancel: guarded.questions.cancel.handler(({ input, context }) => { const res = svc().cancelQuestion(auth(context), input); if (!res.ok) throwQuestionServiceError(res); return res.output; }),
    list: guarded.questions.list.handler(() => svc().listQuestions()),
    answer: guarded.questions.answer.handler(async ({ input, context }) => { const res = await svc().answerQuestion(auth(context), input); if (!res.ok) throwQuestionServiceError(res); return res.output; }),
  };
}

function buildConversationHandlers(guarded: GuardedImplementer, options: ResolvedRouterOptions) {
  const svc = () => requireService(options.conversationService);
  const id = (ctx: { readonly identity: Parameters<typeof requireIdentity>[0]; readonly procedurePath: string }) =>
    requireIdentity(ctx.identity, trackCtx(ctx, options));
  return {
    get: guarded.conversations.get.handler(async ({ input, context }) => {
      const res = await svc().getConversation(id(context), input);
      if (!res.ok) throwConversationError(res);
      return res.output;
    }),
    listSessions: guarded.conversations.listSessions.handler(async ({ input, context }) => {
      const res = await svc().listSessions(id(context), input.agentId);
      if (!res.ok) throwConversationError(res);
      return res.output;
    }),
    getOutput: guarded.conversations.getOutput.handler(async ({ input, context }) => {
      const res = await svc().getOutput(id(context), input);
      if (!res.ok) throwConversationError(res);
      return res.output;
    }),
    subscribe: guarded.conversations.subscribe.handler(async ({ input, context, signal }) => {
      const lease = options.authService.acquireDeviceStreamLease(context.auth?.deviceId ?? null, signal ?? context.signal);
      const stream = await openConversationEventStream({
        service: options.conversationService,
        agentId: input.agentId,
        afterSeq: parseOptionalAfterSeq(input.afterSeq, context.lastEventIdHeader),
        lease,
      });
      return wrapTrackedLeaseStream({
        stream, step: "conversations.subscribe", lease, logger: options.logger, recentErrors: options.recentErrorsService,
      });
    }),
  };
}

function buildCiAndIssuesHandlers(guarded: GuardedImplementer, options: CreateOrpcRouterOptions) {
  return {
    ci: {
      list: guarded.ci.list.handler(async ({ input }) => {
        try { return await requireService(options.ciService).list(input); } catch (err: unknown) {
          if (err instanceof CiProjectNotFoundError) throw buildOrpcError("INVALID_INPUT", 400, { field: "projectId" }, false, "fix_input");
          throw err;
        }
      }),
    },
    issues: {
      list: guarded.issues.list.handler(async ({ input }) => {
        const res = await requireService(options.issuesService).listIssues(input);
        if (!res.ok) throwIssuesServiceError(res);
        return res.output;
      }),
      get: guarded.issues.get.handler(async ({ input }) => {
        const res = await requireService(options.issuesService).getIssue(input);
        if (!res.ok) throwIssuesServiceError(res);
        return res.output;
      }),
    },
  };
}

function buildTerminalHandlers(guarded: GuardedImplementer, options: ResolvedRouterOptions) {
  return {
    readScreen: guarded.terminals.readScreen.handler(async ({ input }) => {
      const res = await options.boardService.readTerminalScreen(input.terminalId, input.lines, { lane: "view" });
      if (!res.ok) throwReadTerminalError(res);
      return res.output;
    }),
    watchScreen: guarded.terminals.watchScreen.handler(({ input, context, signal }) => {
      const deviceId = context.auth?.deviceId ?? null;
      const lease = options.authService.acquireDeviceStreamLease(deviceId, signal ?? context.signal);
      return dispatchWatchTerminalScreen({
        boardService: options.boardService, terminalId: input.terminalId, cols: input.cols, rows: input.rows,
        deviceId, lease, logger: options.logger, recentErrors: options.recentErrorsService,
      });
    }),
    resizeScreen: guarded.terminals.resizeScreen.handler(async ({ input, context }) => {
      if (options.boardService.resizeTerminalScreen === undefined) throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
      const res = await options.boardService.resizeTerminalScreen(input.terminalId, input.streamId, input.cols, input.rows, context.auth?.deviceId ?? null);
      if (!res.ok) throwReadTerminalError(res);
      return res.output;
    }),
    sendScreenInput: guarded.terminals.sendScreenInput.handler(({ input, context }) =>
      dispatchTerminalScreenInput(options.boardService, requireAuth(context.auth, trackCtx(context, options)), input),
    ),
    pin: guarded.terminals.pin.handler(async ({ input }) => {
      if (options.boardService.pinTerminal === undefined) throwPinTerminalError({ ok: false, code: "BACKEND_UNAVAILABLE" });
      const res = await options.boardService.pinTerminal(input.terminalId, input.pinned);
      if (!res.ok) throwPinTerminalError(res);
      return res.output;
    }),
  };
}

function buildPairingAndDeviceHandlers(guarded: GuardedImplementer, options: CreateOrpcRouterOptions) {
  return {
    pairing: {
      create: guarded.pairing.create.handler(({ input }) => options.authService.createPairing(input, options.getPairingBoardUrl !== undefined ? { boardUrl: options.getPairingBoardUrl() } : undefined)),
      exchange: guarded.pairing.exchange.handler(({ input, errors }) => {
        const exchanged = options.authService.exchangePairing(input);
        if (!exchanged.ok) {
          if (exchanged.code === "RATE_LIMITED") throw errors.RATE_LIMITED({ data: { params: { retryAfterMs: exchanged.retryAfterMs }, retryable: true, aiHint: "retry_with_backoff" } });
          throw errors.INVALID_ONE_TIME_CODE({ data: { params: {}, retryable: false, aiHint: "refresh_one_time_code" } });
        }
        return exchanged.output;
      }),
    },
    devices: {
      list: guarded.devices.list.handler(({ context }) => attachDevicePushStatuses(options.authService.listDevices(context.auth?.deviceId ?? null), options.alertsService)),
      revoke: guarded.devices.revoke.handler(({ input, errors }) => {
        const revoked = options.authService.revokeDevice(input.deviceId);
        if (!revoked.ok) throw errors.DEVICE_NOT_FOUND({ data: { params: { deviceId: input.deviceId }, retryable: false, aiHint: "verify_device_id" } });
        options.boardService.closeDeviceSubscribers?.(input.deviceId);
        return revoked.output;
      }),
    },
  };
}

function buildWorkGroupAndSlotHandlers(guarded: GuardedImplementer, options: ResolvedRouterOptions) {
  const svc = () => requireWorkGroupService(options.workGroupService);
  const id = (ctx: { readonly identity: Parameters<typeof requireIdentity>[0]; readonly procedurePath: string }) =>
    requireIdentity(ctx.identity, trackCtx(ctx, options));
  return {
    workGroups: {
      start: guarded.workGroups.start.handler(({ input, context }) => runCheckedWorkGroupCall(context, { expectedTypes: { issueNumber: "number" } }, () => svc().startWorkGroup(id(context), input))),
      list: guarded.workGroups.list.handler(({ context }) => unwrapWorkGroupResult(svc().listWorkGroups(id(context)))),
      get: guarded.workGroups.get.handler(({ input, context }) => unwrapWorkGroupResult(svc().getWorkGroup(id(context), input))),
      checkDevice: guarded.workGroups.checkDevice.handler(({ input, context }) => runCheckedWorkGroupCall(context, CHECK_DEVICE_RAW_BODY_SPEC, () => svc().checkDevice(id(context), input))),
      spawn: guarded.workGroups.spawn.handler(({ input, context }) => runCheckedWorkGroupCall(context, SPAWN_RAW_BODY_SPEC, () => svc().spawnWorkGroup(id(context), input))),
      report: guarded.workGroups.use(createRefusedReportMiddleware((caller, raw) => options.workGroupService?.withdrawRefusedReport(caller, raw))).report.handler(({ input, context }) => runCheckedWorkGroupCall(context, { expectedTypes: { seq: "number" } }, () => svc().reportWorkGroup(id(context), input))),
      setQueue: guarded.workGroups.setQueue.handler(({ input, context }) => unwrapWorkGroupResult(svc().setWorkGroupQueue(id(context), input))),
      wait: guarded.workGroups.wait.handler(({ input, context, signal }) => runCheckedWorkGroupCall(context, { expectedTypes: { timeoutSeconds: "number" } }, () => svc().waitWorkGroup(id(context), input, signal ?? context.signal))),
      waitAll: guarded.workGroups.waitAll.handler(({ input, context, signal }) => runCheckedWorkGroupCall(context, WAIT_ALL_RAW_BODY_SPEC, () => svc().waitAllWorkGroups(id(context), input, signal ?? context.signal))),
      disband: guarded.workGroups.disband.handler(({ input, context }) => runCheckedWorkGroupCall(context, DISBAND_RAW_BODY_SPEC, () => svc().disbandWorkGroup(id(context), input))),
      merge: guarded.workGroups.merge.handler(({ input, context, signal }) => runCheckedWorkGroupCall(context, MERGE_RAW_BODY_SPEC, () => svc().mergeWorkGroup(id(context), input, signal ?? context.signal))),
      dispatch: guarded.workGroups.dispatch.handler(({ input, context }) => runCheckedWorkGroupCall(context, DISPATCH_RAW_BODY_SPEC, () => svc().dispatchWorkGroups(id(context), input))),
      reportDispatch: guarded.workGroups.reportDispatch.handler(({ input, context }) => runCheckedWorkGroupCall(context, { expectedTypes: { seq: "number" } }, () => svc().reportDispatch(id(context), input))),
    },
    slots: {
      acquire: guarded.slots.acquire.handler(({ input, context }) => runCheckedWorkGroupCall(context, { expectedTypes: { limit: "number" } }, () => svc().acquireSlot(id(context), input))),
      release: guarded.slots.release.handler(({ input, context }) => runCheckedWorkGroupCall(context, { expectedTypes: { force: "boolean" } }, () => svc().releaseSlot(id(context), input))),
      list: guarded.slots.list.handler(({ context }) => unwrapWorkGroupResult(svc().listSlots(id(context)))),
    },
    side: {
      start: guarded.side.start.handler(({ input, context }) => runCheckedWorkGroupCall(context, START_SIDE_RAW_BODY_SPEC, () => svc().startSideTask(id(context), input))),
    },
  };
}

function buildAlertsHandlers(guarded: GuardedImplementer, options: CreateOrpcRouterOptions) {
  const svc = () => requireAlertsService(options.alertsService);
  return {
    getPushConfig: guarded.alerts.getPushConfig.handler(() => runAlertsCall(() => svc().getPushConfig())),
    subscribePush: guarded.alerts.subscribePush.handler(({ input, context }) => runAlertsCall(() => svc().subscribePush(context.auth?.deviceId ?? null, input))),
    unsubscribePush: guarded.alerts.unsubscribePush.handler(({ context }) => runAlertsCall(() => svc().unsubscribePush(context.auth?.deviceId ?? null))),
    sendTestPush: guarded.alerts.sendTestPush.handler(({ input }) => runAlertsCall(() => svc().sendTestPush(input))),
    rotateVapid: guarded.alerts.rotateVapid.handler(() => runAlertsCall(() => svc().rotateVapid())),
    reportPresence: guarded.alerts.reportPresence.handler(({ input, context }) => runAlertsCall(() => svc().reportPresence(context.auth?.deviceId ?? null, input))),
  };
}

function buildRouter(rawOptions: CreateOrpcRouterOptions) {
  const recentErrorsService = resolveRecentErrorsService(rawOptions.recentErrorsService, rawOptions.logger, rawOptions.now);
  const options: ResolvedRouterOptions = { ...rawOptions, recentErrorsService };
  const guarded = createGuardedImplementer(options);
  return guarded.router({
    agents: buildAgentHandlers(guarded, options),
    board: {
      getSettings: guarded.board.getSettings.handler(() => ({ defaultLocale: options.defaultLocale ?? null })),
      listRecentErrors: guarded.board.listRecentErrors.handler(() => recentErrorsService.listRecentErrors()),
    },
    conversations: buildConversationHandlers(guarded, options),
    questions: buildQuestionHandlers(guarded, options),
    alerts: buildAlertsHandlers(guarded, options),
    ...buildCiAndIssuesHandlers(guarded, options),
    ...buildWorkGroupAndSlotHandlers(guarded, options),
    watchdog: {
      status: guarded.watchdog.status.handler(() => requireWorkGroupService(options.workGroupService).watchdog.getStatus()),
      feedback: guarded.watchdog.feedback.handler(({ input }) => requireWorkGroupService(options.workGroupService).watchdog.submitFeedback(input)),
      stats: guarded.watchdog.stats.handler(({ input }) => requireWorkGroupService(options.workGroupService).watchdog.getStats(input)),
    },
    quota: {
      list: guarded.quota.list.handler(({ input }) => requireService(options.quotaService).listQuota(input)),
      forAgent: guarded.quota.forAgent.handler(async ({ input, errors }) => {
        const res = await resolveAgentQuota({
          quotaService: requireService(options.quotaService), boardService: options.boardService, logger: options.logger, input,
          ...(options.sessionQuotaStore !== undefined ? { sessionQuotaStore: options.sessionQuotaStore } : {}),
          ...(options.sessionQuotaStaleSeconds !== undefined ? { staleAfterSeconds: options.sessionQuotaStaleSeconds } : {}),
          ...(options.conversationService !== undefined ? { getCurrentSessionId: (id) => options.conversationService?.getCurrentSessionId?.(id) ?? null } : {}),
          ...(options.now !== undefined ? { now: options.now } : {}),
        });
        if (!res.ok) throw errors.AGENT_NOT_FOUND({ data: { params: { agentId: res.agentId }, retryable: false, aiHint: "verify_agent_id" } });
        return res.output;
      }),
    },
    terminals: buildTerminalHandlers(guarded, options),
    events: {
      subscribe: guarded.events.subscribe.handler(({ input, context, signal }): AsyncGenerator<Segment5BoardEvent, void, void> => {
        const deviceId = context.auth?.deviceId ?? null;
        const lease = options.authService.acquireDeviceStreamLease(deviceId, signal ?? context.signal);
        return runTrackedLeaseStream({
          step: "events.subscribe", lease, logger: options.logger, recentErrors: recentErrorsService,
          run: () => wrapBoardEventStream(options.boardService.subscribeEvents(parseOptionalAfterSeq(input.afterSeq, context.lastEventIdHeader), lease.signal, deviceId)),
        });
      }),
    },
    ...buildPairingAndDeviceHandlers(guarded, options),
  });
}

export type ServerOrpcRouter = ReturnType<typeof buildRouter>;

export function createOrpcRouter(options: CreateOrpcRouterOptions): ServerOrpcRouter {
  return buildRouter(options);
}
