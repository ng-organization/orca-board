import {
  Segment5BoardEventSchema, SubscribeEventsInputSchema, boardSettingsContract, ciContract, contract,
  defineProcedure, issuesContract, pinTerminalProcedure, quotaContract, renameAgentProcedure,
  segment3Contract, segment5Contract, type BoardLocale, type Identity, type Segment5BoardEvent,
} from "@orca-board/contract";
import { ORPCError, eventIterator, implement, withEventMeta } from "@orpc/server";
import type { AgentActionService } from "../service/agent-action-service.ts";
import type { AuthenticatedCredential, AuthService } from "../service/auth-service.ts";
import type { BoardService } from "../service/board-service.ts";
import { CiProjectNotFoundError, type CiService } from "../service/ci-service.ts";
import type { ConversationService } from "../service/conversation-service.ts";
import type { IssuesService } from "../service/issues-service.ts";
import type { QuestionService } from "../service/question-service.ts";
import type { QuotaService } from "../service/quota-service.ts";
import { throwIssuesServiceError } from "./issues-handlers.ts";
import { createContractAuthMiddleware, type ApiLogger, type RequestContext } from "./orpc-shared.ts";
import {
  buildOrpcError, dispatchTerminalScreenInput, requireService, throwAgentActionError,
  throwConversationError, throwPinTerminalError, throwReadTerminalError, throwRenameAgentError,
  wrapConversationEventStream,
} from "./segment3-handlers.ts";
import { throwQuestionServiceError } from "./segment5-handlers.ts";

export interface CreateOrpcRouterOptions {
  readonly authService: AuthService;
  readonly boardService: BoardService;
  readonly defaultLocale?: BoardLocale | null;
  readonly ciService?: CiService;
  readonly issuesService?: IssuesService;
  readonly quotaService?: QuotaService;
  readonly conversationService?: ConversationService;
  readonly agentActionService?: AgentActionService;
  readonly questionService?: QuestionService;
  readonly getPairingBoardUrl?: () => string | null;
  readonly logger: ApiLogger;
}

const serverEventsSubscribeProcedure = defineProcedure({
  method: "GET", path: "/events", summary: "Subscribe to board events over SSE",
  description: "Streams sequenced board events via Server-Sent Events.", tags: ["events"],
  access: { auth: "bearer", allowedIdentities: ["owner"] }, cli: { exposeToAiCli: false },
}).input(SubscribeEventsInputSchema).output(eventIterator(Segment5BoardEventSchema));

const serverContract = {
  agents: { ...contract.agents, rename: renameAgentProcedure, uploadImage: segment3Contract.agents.uploadImage, interrupt: segment3Contract.agents.interrupt },
  board: boardSettingsContract.board,
  conversations: segment3Contract.conversations,
  terminals: { ...segment3Contract.terminals, pin: pinTerminalProcedure },
  questions: segment5Contract.questions, ci: ciContract.ci, issues: issuesContract.issues, quota: quotaContract.quota,
  events: { subscribe: serverEventsSubscribeProcedure }, pairing: contract.pairing, devices: contract.devices,
} as const;

function parseOptionalAfterSeq(explicitAfterSeq: number | undefined, lastEventIdHeader: string | undefined): number | undefined {
  if (explicitAfterSeq !== undefined) return explicitAfterSeq;
  if (lastEventIdHeader === undefined) return undefined;
  const trimmed = lastEventIdHeader.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function requireIdentity(identity: Identity | null): Identity {
  if (identity === null) throw new ORPCError("INTERNAL_ERROR", { status: 500, message: "INTERNAL_ERROR", data: { params: {}, retryable: false, aiHint: "report_internal_error" } });
  return identity;
}

function requireAuth(auth: AuthenticatedCredential | null): AuthenticatedCredential {
  if (auth === null) throw new ORPCError("INTERNAL_ERROR", { status: 500, message: "INTERNAL_ERROR", data: { params: {}, retryable: false, aiHint: "report_internal_error" } });
  return auth;
}

export function attachLeaseToStream<T>(stream: AsyncGenerator<T, void, void>, release: () => void): AsyncGenerator<T, void, void> {
  let released = false;
  const releaseOnce = (): void => { if (!released) { released = true; release(); } };
  const proxy: AsyncGenerator<T, void, void> = {
    [Symbol.asyncIterator]: () => proxy,
    [Symbol.asyncDispose]: async () => { try { await stream[Symbol.asyncDispose](); } finally { releaseOnce(); } },
    next: async (...args) => {
      try {
        const res = await stream.next(...args);
        if (res.done === true) releaseOnce();
        return res;
      } catch (err: unknown) { releaseOnce(); throw err; }
    },
    return: async (value) => { try { return await stream.return(value); } finally { releaseOnce(); } },
    throw: async (err?: unknown) => { try { return await stream.throw(err); } finally { releaseOnce(); } },
  };
  return proxy;
}

function createGuardedImplementer(options: CreateOrpcRouterOptions) {
  return implement(serverContract).$context<RequestContext>().use(createContractAuthMiddleware(options.authService, options.logger));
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
    rename: guarded.agents.rename.handler(async ({ input }) => {
      if (options.boardService.renameAgent === undefined) throwRenameAgentError({ ok: false, code: "BACKEND_UNAVAILABLE" });
      const res = await options.boardService.renameAgent(input.agentId, input.name);
      if (!res.ok) throwRenameAgentError(res);
      return res.output;
    }),
    uploadImage: guarded.agents.uploadImage.handler(async ({ input }) => {
      const res = await requireService(options.agentActionService).uploadImage(input);
      if (!res.ok) throwAgentActionError(res);
      return res.output;
    }),
    interrupt: guarded.agents.interrupt.handler(async ({ input }) => {
      const res = await requireService(options.agentActionService).interruptAgent(input);
      if (!res.ok) throwAgentActionError(res);
      return res.output;
    }),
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

function buildRouter(options: CreateOrpcRouterOptions) {
  const guarded = createGuardedImplementer(options);
  return guarded.router({
    agents: buildAgentHandlers(guarded, options),
    board: { getSettings: guarded.board.getSettings.handler(() => ({ defaultLocale: options.defaultLocale ?? null })) },
    conversations: buildConversationHandlers(guarded, options),
    questions: buildQuestionHandlers(guarded, options),
    ...buildCiAndIssuesHandlers(guarded, options),
    quota: { list: guarded.quota.list.handler(({ input }) => {
      if (options.quotaService === undefined) throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
      return options.quotaService.listQuota(input);
    }) },
    terminals: buildTerminalHandlers(guarded, options),
    events: {
      subscribe: guarded.events.subscribe.handler(async function* ({ input, context, signal }): AsyncGenerator<Segment5BoardEvent, void, void> {
        const deviceId = context.auth?.deviceId ?? null;
        const lease = options.authService.acquireDeviceStreamLease(deviceId, signal ?? context.signal);
        try {
          const afterSeq = parseOptionalAfterSeq(input.afterSeq, context.lastEventIdHeader);
          for await (const event of options.boardService.subscribeEvents(afterSeq, lease.signal, deviceId)) {
            yield withEventMeta(event, { id: String(event.seq) });
          }
        } finally {
          lease.release();
        }
      }),
    },
    ...buildPairingAndDeviceHandlers(guarded, options),
  });
}

export type ServerOrpcRouter = ReturnType<typeof buildRouter>;

export function createOrpcRouter(options: CreateOrpcRouterOptions): ServerOrpcRouter {
  return buildRouter(options);
}
