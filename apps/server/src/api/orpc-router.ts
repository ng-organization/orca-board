import { contract, type BoardLocale, type Segment5BoardEvent } from "@orca-board/contract";
import { implement, withEventMeta } from "@orpc/server";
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
import type { WorkGroupService } from "../service/work-group-service.ts";
import { requireAlertsService, type AlertsRouterService } from "./alerts-handlers.ts";
import { throwIssuesServiceError } from "./issues-handlers.ts";
import {
  attachLeaseToStream, createContractAuthMiddleware, parseOptionalAfterSeq, requireAuth, requireIdentity,
  type ApiLogger, type RequestContext,
} from "./orpc-shared.ts";
import {
  dispatchAgentInterrupt, dispatchAgentLaunch, dispatchAgentRename, dispatchAgentUploadImage,
  dispatchListAgentFiles, dispatchListSlashCommands, dispatchOwnerSendMessage,
} from "./owner-handlers.ts";
import {
  buildOrpcError, dispatchTerminalScreenInput, requireService, throwConversationError,
  throwPinTerminalError, throwReadTerminalError, wrapConversationEventStream,
} from "./segment3-handlers.ts";
import { throwQuestionServiceError } from "./segment5-handlers.ts";
import {
  CHECK_DEVICE_RAW_BODY_SPEC, DISBAND_RAW_BODY_SPEC, SPAWN_RAW_BODY_SPEC,
  requireWorkGroupService, runCheckedWorkGroupCall, unwrapWorkGroupResult,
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
  readonly workGroupService?: WorkGroupService; readonly getPairingBoardUrl?: () => string | null;
}

function createGuardedImplementer(options: CreateOrpcRouterOptions) {
  return implement(contract).$context<RequestContext>().use(createContractAuthMiddleware(options.authService, options.logger));
}

type GuardedImplementer = ReturnType<typeof createGuardedImplementer>;

function buildAgentHandlers(guarded: GuardedImplementer, options: CreateOrpcRouterOptions) {
  return {
    list: guarded.agents.list.handler(({ context }) => options.boardService.listAgents(requireIdentity(context.identity))),
    markRead: guarded.agents.markRead.handler(({ input, errors }) => {
      const result = options.boardService.markAgentRead(input.agentId, input.upToTurn);
      if (!result.ok) throw errors.AGENT_NOT_FOUND({ data: { params: { agentId: input.agentId }, retryable: false, aiHint: "verify_agent_id" } });
      return result.output;
    }),
    rename: guarded.agents.rename.handler(({ input }) => dispatchAgentRename(options.boardService, input)),
    uploadImage: guarded.agents.uploadImage.handler(({ input }) => dispatchAgentUploadImage(options.agentActionService, input)),
    interrupt: guarded.agents.interrupt.handler(({ input }) => dispatchAgentInterrupt(options.agentActionService, input)),
    sendMessage: guarded.agents.sendMessage.handler(({ input }) => dispatchOwnerSendMessage(options.ownerSendService, input)),
    launch: guarded.agents.launch.handler(({ input }) => dispatchAgentLaunch(options.agentLaunchService, input)),
    listSlashCommands: guarded.agents.listSlashCommands.handler(({ input }) => dispatchListSlashCommands(options.agentSlashCommandsService, input)),
    listFiles: guarded.agents.listFiles.handler(({ input }) => dispatchListAgentFiles(options.agentFilesService, input)),
  };
}

function buildQuestionHandlers(guarded: GuardedImplementer, options: CreateOrpcRouterOptions) {
  return {
    register: guarded.questions.register.handler(({ input, context }) => {
      const res = requireService(options.questionService).registerQuestion(requireAuth(context.auth), input);
      if (!res.ok) throwQuestionServiceError(res);
      return res.output;
    }),
    wait: guarded.questions.wait.handler(async ({ input, context, signal }) => {
      const res = await requireService(options.questionService).waitQuestion(requireAuth(context.auth), input, signal ?? context.signal);
      if (!res.ok) throwQuestionServiceError(res);
      return res.output;
    }),
    cancel: guarded.questions.cancel.handler(({ input, context }) => {
      const res = requireService(options.questionService).cancelQuestion(requireAuth(context.auth), input);
      if (!res.ok) throwQuestionServiceError(res);
      return res.output;
    }),
    list: guarded.questions.list.handler(() => requireService(options.questionService).listQuestions()),
    answer: guarded.questions.answer.handler(async ({ input, context }) => {
      const res = await requireService(options.questionService).answerQuestion(requireAuth(context.auth), input);
      if (!res.ok) throwQuestionServiceError(res);
      return res.output;
    }),
  };
}

function buildConversationHandlers(guarded: GuardedImplementer, options: CreateOrpcRouterOptions) {
  return {
    get: guarded.conversations.get.handler(async ({ input, context }) => {
      const res = await requireService(options.conversationService).getConversation(requireIdentity(context.identity), input);
      if (!res.ok) throwConversationError(res);
      return res.output;
    }),
    listSessions: guarded.conversations.listSessions.handler(async ({ input, context }) => {
      const res = await requireService(options.conversationService).listSessions(requireIdentity(context.identity), input.agentId);
      if (!res.ok) throwConversationError(res);
      return res.output;
    }),
    getOutput: guarded.conversations.getOutput.handler(async ({ input, context }) => {
      const res = await requireService(options.conversationService).getOutput(requireIdentity(context.identity), input);
      if (!res.ok) throwConversationError(res);
      return res.output;
    }),
    subscribe: guarded.conversations.subscribe.handler(async function* ({ input, context, signal }) {
      const lease = options.authService.acquireDeviceStreamLease(context.auth?.deviceId ?? null, signal ?? context.signal);
      try {
        const res = requireService(options.conversationService).subscribeConversation(
          input.agentId, parseOptionalAfterSeq(input.afterSeq, context.lastEventIdHeader), lease.signal,
        );
        if (!res.ok) throwConversationError(res);
        yield* wrapConversationEventStream(res.stream);
      } finally {
        lease.release();
      }
    }),
  };
}

function buildCiAndIssuesHandlers(guarded: GuardedImplementer, options: CreateOrpcRouterOptions) {
  return {
    ci: {
      list: guarded.ci.list.handler(async ({ input }) => {
        if (options.ciService === undefined) throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
        try { return await options.ciService.list(input); } catch (err: unknown) {
          if (err instanceof CiProjectNotFoundError) throw buildOrpcError("INVALID_INPUT", 400, { field: "projectId" }, false, "fix_input");
          throw err;
        }
      }),
    },
    issues: {
      list: guarded.issues.list.handler(async ({ input }) => {
        if (options.issuesService === undefined) throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
        const res = await options.issuesService.listIssues(input);
        if (!res.ok) throwIssuesServiceError(res);
        return res.output;
      }),
      get: guarded.issues.get.handler(async ({ input }) => {
        if (options.issuesService === undefined) throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
        const res = await options.issuesService.getIssue(input);
        if (!res.ok) throwIssuesServiceError(res);
        return res.output;
      }),
    },
  };
}

function buildTerminalHandlers(guarded: GuardedImplementer, options: CreateOrpcRouterOptions) {
  return {
    readScreen: guarded.terminals.readScreen.handler(async ({ input }) => {
      const res = await options.boardService.readTerminalScreen(input.terminalId, input.lines);
      if (!res.ok) throwReadTerminalError(res);
      return res.output;
    }),
    watchScreen: guarded.terminals.watchScreen.handler(async ({ input, context, signal }) => {
      const deviceId = context.auth?.deviceId ?? null;
      const lease = options.authService.acquireDeviceStreamLease(deviceId, signal ?? context.signal);
      const dims = input.cols !== undefined && input.rows !== undefined ? { cols: input.cols, rows: input.rows } : undefined;
      try {
        const res = await options.boardService.watchTerminalScreen(input.terminalId, lease.signal, dims, deviceId);
        if (!res.ok) { lease.release(); throwReadTerminalError(res); }
        return attachLeaseToStream(res.stream, () => { lease.release(); });
      } catch (err: unknown) {
        lease.release();
        throw err;
      }
    }),
    resizeScreen: guarded.terminals.resizeScreen.handler(async ({ input, context }) => {
      if (options.boardService.resizeTerminalScreen === undefined) {
        throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
      }
      const res = await options.boardService.resizeTerminalScreen(
        input.terminalId, input.streamId, input.cols, input.rows, context.auth?.deviceId ?? null,
      );
      if (!res.ok) throwReadTerminalError(res);
      return res.output;
    }),
    sendScreenInput: guarded.terminals.sendScreenInput.handler(({ input, context }) =>
      dispatchTerminalScreenInput(options.boardService, requireAuth(context.auth), input),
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
      create: guarded.pairing.create.handler(({ input }) =>
        options.authService.createPairing(input, options.getPairingBoardUrl !== undefined ? { boardUrl: options.getPairingBoardUrl() } : undefined),
      ),
      exchange: guarded.pairing.exchange.handler(({ input, errors }) => {
        const exchanged = options.authService.exchangePairing(input);
        if (!exchanged.ok) {
          if (exchanged.code === "RATE_LIMITED") {
            throw errors.RATE_LIMITED({ data: { params: { retryAfterMs: exchanged.retryAfterMs }, retryable: true, aiHint: "retry_with_backoff" } });
          }
          throw errors.INVALID_ONE_TIME_CODE({ data: { params: {}, retryable: false, aiHint: "refresh_one_time_code" } });
        }
        return exchanged.output;
      }),
    },
    devices: {
      list: guarded.devices.list.handler(({ context }) => options.authService.listDevices(context.auth?.deviceId ?? null)),
      revoke: guarded.devices.revoke.handler(({ input, errors }) => {
        const revoked = options.authService.revokeDevice(input.deviceId);
        if (!revoked.ok) throw errors.DEVICE_NOT_FOUND({ data: { params: { deviceId: input.deviceId }, retryable: false, aiHint: "verify_device_id" } });
        options.boardService.closeDeviceSubscribers?.(input.deviceId);
        return revoked.output;
      }),
    },
  };
}

function buildWorkGroupAndSlotHandlers(guarded: GuardedImplementer, options: CreateOrpcRouterOptions) {
  const svc = () => requireWorkGroupService(options.workGroupService);
  const id = (ctx: { readonly identity: Parameters<typeof requireIdentity>[0] }) => requireIdentity(ctx.identity);
  return {
    workGroups: {
      start: guarded.workGroups.start.handler(({ input, context }) => runCheckedWorkGroupCall(context, { expectedTypes: { issueNumber: "number" } }, () => svc().startWorkGroup(id(context), input))),
      list: guarded.workGroups.list.handler(({ context }) => unwrapWorkGroupResult(svc().listWorkGroups(id(context)))),
      get: guarded.workGroups.get.handler(({ input, context }) => unwrapWorkGroupResult(svc().getWorkGroup(id(context), input))),
      checkDevice: guarded.workGroups.checkDevice.handler(({ input, context }) => runCheckedWorkGroupCall(context, CHECK_DEVICE_RAW_BODY_SPEC, () => svc().checkDevice(id(context), input))),
      spawn: guarded.workGroups.spawn.handler(({ input, context }) => runCheckedWorkGroupCall(context, SPAWN_RAW_BODY_SPEC, () => svc().spawnWorkGroup(id(context), input))),
      report: guarded.workGroups.report.handler(({ input, context }) => runCheckedWorkGroupCall(context, { expectedTypes: { seq: "number" } }, () => svc().reportWorkGroup(id(context), input))),
      wait: guarded.workGroups.wait.handler(({ input, context, signal }) => runCheckedWorkGroupCall(context, { expectedTypes: { timeoutSeconds: "number" } }, () => svc().waitWorkGroup(id(context), input, signal ?? context.signal))),
      disband: guarded.workGroups.disband.handler(({ input, context }) => runCheckedWorkGroupCall(context, DISBAND_RAW_BODY_SPEC, () => svc().disbandWorkGroup(id(context), input))),
    },
    slots: {
      acquire: guarded.slots.acquire.handler(({ input, context }) => runCheckedWorkGroupCall(context, { expectedTypes: { limit: "number" } }, () => svc().acquireSlot(id(context), input))),
      release: guarded.slots.release.handler(({ input, context }) => runCheckedWorkGroupCall(context, { expectedTypes: { force: "boolean" } }, () => svc().releaseSlot(id(context), input))),
      list: guarded.slots.list.handler(({ context }) => unwrapWorkGroupResult(svc().listSlots(id(context)))),
    },
  };
}

function buildAlertsHandlers(guarded: GuardedImplementer, options: CreateOrpcRouterOptions) {
  const svc = () => requireAlertsService(options.alertsService);
  return {
    getPushConfig: guarded.alerts.getPushConfig.handler(() => svc().getPushConfig()),
    subscribePush: guarded.alerts.subscribePush.handler(({ input, context }) => svc().subscribePush(context.auth?.deviceId ?? null, input)),
    unsubscribePush: guarded.alerts.unsubscribePush.handler(({ context }) => svc().unsubscribePush(context.auth?.deviceId ?? null)),
    sendTestPush: guarded.alerts.sendTestPush.handler(({ input }) => svc().sendTestPush(input)),
    rotateVapid: guarded.alerts.rotateVapid.handler(() => svc().rotateVapid()),
    reportPresence: guarded.alerts.reportPresence.handler(({ input, context }) => svc().reportPresence(context.auth?.deviceId ?? null, input)),
  };
}

function buildRouter(options: CreateOrpcRouterOptions) {
  const guarded = createGuardedImplementer(options);
  return guarded.router({
    agents: buildAgentHandlers(guarded, options),
    board: { getSettings: guarded.board.getSettings.handler(() => ({ defaultLocale: options.defaultLocale ?? null })) },
    conversations: buildConversationHandlers(guarded, options),
    questions: buildQuestionHandlers(guarded, options),
    alerts: buildAlertsHandlers(guarded, options),
    ...buildCiAndIssuesHandlers(guarded, options),
    ...buildWorkGroupAndSlotHandlers(guarded, options),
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
      subscribe: guarded.events.subscribe.handler(async function* ({ input, context, signal }): AsyncGenerator<Segment5BoardEvent, void, void> {
        const deviceId = context.auth?.deviceId ?? null;
        const lease = options.authService.acquireDeviceStreamLease(deviceId, signal ?? context.signal);
        try {
          for await (const event of options.boardService.subscribeEvents(parseOptionalAfterSeq(input.afterSeq, context.lastEventIdHeader), lease.signal, deviceId)) {
            yield withEventMeta(event, { id: String(event.seq) });
          }
        } finally { lease.release(); }
      }),
    },
    ...buildPairingAndDeviceHandlers(guarded, options),
  });
}

export type ServerOrpcRouter = ReturnType<typeof buildRouter>;

export function createOrpcRouter(options: CreateOrpcRouterOptions): ServerOrpcRouter {
  return buildRouter(options);
}
