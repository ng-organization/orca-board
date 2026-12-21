import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_PREFIX, AgentIdSchema, CONTRACT_VERSION, CONTRACT_VERSION_HEADER,
  RECENT_ERROR_ID_PATTERN, TerminalIdSchema, contract, deriveLocalProjectId, parseJson,
} from "@orca-board/contract";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { ORPCError, call, implement } from "@orpc/server";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createFileLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import type { ConversationService } from "../service/conversation-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createRecentErrorsService } from "../service/recent-errors-service.ts";
import { EmptyHerdrClient } from "../testing/http-app-tailscale-test-fixture.ts";
import { createHttpApp, type CreateHttpAppOptions } from "./http-app.ts";
import { createOrpcRouter } from "./orpc-router.ts";
import {
  buildOpenApiHandlerOptions,
  createContractAuthMiddleware,
  requireAuth,
  requireIdentity,
  type RequestContext,
} from "./orpc-shared.ts";

const BASE = "http://127.0.0.1:47821";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createHarness(overrides: Partial<CreateHttpAppOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "orca-api-unexpected-"));
  const logDir = join(root, "logs");
  const logger = createFileLogger({
    logDir, ringBufferSize: 10, maxDiagnosticFileBytes: 1_048_576, maxDiagnosticFiles: 2,
    maxOperationFileBytes: 65_536, maxOperationFiles: 2, maxUsageFileBytes: 65_536, maxUsageFiles: 2,
  });
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const ownerToken = authService.ensureOwnerToken();
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 200, retentionMaxHours: 24 });
  const boardService = createBoardService({
    herdrClient: new EmptyHerdrClient(), store, eventBus, logger,
    projectResolver: {
      resolveProject: (input) => Promise.resolve({ kind: "local", id: deriveLocalProjectId(input.machineCode, input.cwd), machineCode: input.machineCode, name: "app" }),
      lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined,
    },
    activityThrottleMs: 100, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  const recentErrorsService = createRecentErrorsService({ logger });
  const app = createHttpApp({ authService, boardService, logger, recentErrorsService, sseHeartbeatSeconds: 20, ...overrides });
  cleanups.push(async () => { await boardService.stop(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { app, authService, boardService, logger, logDir, ownerToken, recentErrorsService };
}

function authHeaders(token: string): Record<string, string> {
  return { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${token}` };
}

function createFailingStream(err: Error): AsyncGenerator<never, void, void> {
  const stream: AsyncGenerator<never, void, void> = {
    [Symbol.asyncIterator]: () => stream,
    [Symbol.asyncDispose]: () => Promise.resolve(),
    next: () => Promise.reject(err),
    return: () => Promise.resolve({ value: undefined, done: true }),
    throw: (e?: unknown) => Promise.reject(e instanceof Error ? e : new Error(String(e))),
  };
  return stream;
}

function createEagerSubscribedFailingStream(
  err: Error,
  delta: (change: number) => void,
): AsyncGenerator<never, void, void> {
  delta(1);
  let cleaned = false;
  const cleanup = (): void => { if (!cleaned) { cleaned = true; delta(-1); } };
  const inner = createFailingStream(err);
  const wrapped: AsyncGenerator<never, void, void> = {
    [Symbol.asyncIterator]: () => wrapped,
    [Symbol.asyncDispose]: async () => { try { await inner[Symbol.asyncDispose](); } finally { cleanup(); } },
    next: async (...args) => { try { return await inner.next(...args); } finally { cleanup(); } },
    return: async (v) => { try { return await inner.return(v); } finally { cleanup(); } },
    throw: async (e?: unknown) => { try { return await inner.throw(e); } finally { cleanup(); } },
  };
  return wrapped;
}

function createStreamTestRouter(h: Awaited<ReturnType<typeof createHarness>>) {
  let activeLeases = 0;
  let activeSubscribers = 0;
  const bumpSubscribers = (change: number): void => { activeSubscribers += change; };
  let convStreamError: Error = new Error("conversation tail reader exploded");
  const spiedAuth = new Proxy(h.authService, {
    get(target, prop): unknown {
      if (prop === "acquireDeviceStreamLease") {
        return (...args: Parameters<typeof target.acquireDeviceStreamLease>) => {
          activeLeases += 1;
          const lease = target.acquireDeviceStreamLease(...args);
          return { signal: lease.signal, release: () => { activeLeases -= 1; lease.release(); } };
        };
      }
      const val: unknown = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  const spiedBoard = new Proxy(h.boardService, {
    get(target, prop): unknown {
      if (prop === "subscribeEvents") return () => createEagerSubscribedFailingStream(new Error("event bus cursor exploded"), bumpSubscribers);
      if (prop === "watchTerminalScreen") return () => Promise.resolve({ ok: true as const, stream: createFailingStream(new Error("screen attach decoder exploded")) });
      const val: unknown = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  const unused = (): never => { throw new Error("unused"); };
  const conversationService: ConversationService = {
    getConversation: unused, listSessions: unused, getOutput: unused,
    subscribeConversation: () => ({ ok: true, stream: createEagerSubscribedFailingStream(convStreamError, bumpSubscribers) }),
    capturePreSendWatermark: unused, registerPendingOutboundMessage: unused, untrackOutboundMessage: unused,
    nudgeAfterSend: unused, trackOutboundMessage: unused, close: () => undefined,
  };
  const router = createOrpcRouter({
    authService: spiedAuth, boardService: spiedBoard, conversationService, logger: h.logger, recentErrorsService: h.recentErrorsService,
  });
  return {
    router,
    getActiveLeases: () => activeLeases,
    getActiveSubscribers: () => activeSubscribers,
    setConvError: (err: Error) => { convStreamError = err; },
  };
}

it("tracks procedure_missing_access_metadata, requireIdentity, and requireAuth with errorId and diagnostic logs", async () => {
  const h = await createHarness();
  expect(() => requireIdentity(null, { step: "agents.list", logger: h.logger, recentErrors: h.recentErrorsService })).toThrow(ORPCError);
  expect(() => requireAuth(null, { step: "questions.register", logger: h.logger, recentErrors: h.recentErrorsService })).toThrow(ORPCError);

  const def = contract.board.getSettings["~orpc"];
  const brokenContract = {
    board: { getSettings: { "~orpc": { ...def, meta: Object.fromEntries(Object.entries(def.meta).filter(([k]) => k !== "access")) } } },
  };
  const guarded = implement(brokenContract).$context<RequestContext>().use(createContractAuthMiddleware(h.authService, h.logger, h.recentErrorsService));
  const handler = new OpenAPIHandler(guarded.router({ board: { getSettings: guarded.board.getSettings.handler(() => ({ defaultLocale: null })) } }));
  const res = await handler.handle(new Request(`${BASE}${API_PREFIX}/board/settings`, { headers: authHeaders(h.ownerToken) }), {
    prefix: API_PREFIX,
    context: { contractVersionHeader: CONTRACT_VERSION, authorizationHeader: `Bearer ${h.ownerToken}`, lastEventIdHeader: undefined, signal: undefined },
  });
  expect({ matched: res.matched, status: res.response?.status }).toEqual({ matched: true, status: 500 });

  const recorded = h.recentErrorsService.listRecentErrors().items;
  expect(recorded.map((item) => item.step)).toEqual(["board.getSettings", "questions.register", "agents.list"]);
  const diagText = readFileSync(join(h.logDir, "diagnostic.jsonl"), "utf8");
  for (const item of recorded) {
    expect(item.errorId).toMatch(RECENT_ERROR_ID_PATTERN);
    expect(diagText).toContain(item.errorId);
  }
});

it("records mid-stream unexpected errors for events.subscribe, conversations.subscribe, and terminals.watchScreen and ignores aborts", async () => {
  const h = await createHarness();
  const { router, getActiveLeases, setConvError } = createStreamTestRouter(h);
  const ctx: RequestContext = {
    contractVersionHeader: CONTRACT_VERSION, authorizationHeader: `Bearer ${h.ownerToken}`, lastEventIdHeader: undefined, signal: undefined,
  };

  await expect((await call(router.events.subscribe, {}, { context: ctx })).next()).rejects.toThrow("event bus cursor exploded");
  await expect((await call(router.conversations.subscribe, { agentId: AgentIdSchema.parse("m1:t1") }, { context: ctx })).next()).rejects.toThrow("conversation tail reader exploded");
  await expect((await call(router.terminals.watchScreen, { terminalId: TerminalIdSchema.parse("m1:t1") }, { context: ctx })).next()).rejects.toThrow("screen attach decoder exploded");

  const abortErr = new Error("stream aborted");
  abortErr.name = "AbortError";
  setConvError(abortErr);
  await expect((await call(router.conversations.subscribe, { agentId: AgentIdSchema.parse("m1:t1") }, { context: ctx })).next()).rejects.toThrow("stream aborted");

  expect(getActiveLeases()).toBe(0);
  const items = h.recentErrorsService.listRecentErrors().items;
  expect(items.map((item) => item.step)).toEqual(["terminals.watchScreen", "conversations.subscribe", "events.subscribe"]);
  const diagText = readFileSync(join(h.logDir, "diagnostic.jsonl"), "utf8");
  for (const item of items) expect(diagText).toContain(item.errorId);
});

it("releases stream leases without leaking eager tail subscribers when return() is called before first next()", async () => {
  const h = await createHarness();
  const { router, getActiveLeases, getActiveSubscribers } = createStreamTestRouter(h);
  const ctx: RequestContext = {
    contractVersionHeader: CONTRACT_VERSION, authorizationHeader: `Bearer ${h.ownerToken}`, lastEventIdHeader: undefined, signal: undefined,
  };

  const evStream = await call(router.events.subscribe, {}, { context: ctx });
  expect({ leases: getActiveLeases(), subscribers: getActiveSubscribers() }).toEqual({ leases: 1, subscribers: 0 });
  expect(await evStream.return(undefined)).toEqual({ value: undefined, done: true });
  expect({ leases: getActiveLeases(), subscribers: getActiveSubscribers() }).toEqual({ leases: 0, subscribers: 0 });

  // conversations.subscribe anchors the tail cursor eagerly (#1043), so one subscriber exists before the first next(); return() must still drop it.
  const convStream = await call(router.conversations.subscribe, { agentId: AgentIdSchema.parse("m1:t1") }, { context: ctx });
  expect({ leases: getActiveLeases(), subscribers: getActiveSubscribers() }).toEqual({ leases: 1, subscribers: 1 });
  expect(await convStream.return(undefined)).toEqual({ value: undefined, done: true });
  expect({ leases: getActiveLeases(), subscribers: getActiveSubscribers() }).toEqual({ leases: 0, subscribers: 0 });
  expect(h.recentErrorsService.listRecentErrors().items).toEqual([]);
});

it("tracks unregistered 5xx ORPCError such as output validation failure with errorId and diagnostic logs", async () => {
  const h = await createHarness();
  const miniContract = { board: { getSettings: contract.board.getSettings } };
  const guarded = implement(miniContract)
    .$context<RequestContext>()
    .use(createContractAuthMiddleware(h.authService, h.logger, h.recentErrorsService));
  const router = guarded.router({
    board: {
      // Extra key passes TypeScript assignability but fails BoardSettingsOutputSchema's strictObject validation at runtime.
      getSettings: guarded.board.getSettings.handler(() => Object.assign({ defaultLocale: null }, { extra: 1 })),
    },
  });
  const handler = new OpenAPIHandler(
    router,
    buildOpenApiHandlerOptions({ logger: h.logger, recentErrorsService: h.recentErrorsService }),
  );
  const res = await handler.handle(
    new Request(`${BASE}${API_PREFIX}/board/settings`, { headers: authHeaders(h.ownerToken) }),
    {
      prefix: API_PREFIX,
      context: { contractVersionHeader: CONTRACT_VERSION, authorizationHeader: `Bearer ${h.ownerToken}`, lastEventIdHeader: undefined, signal: undefined },
    },
  );
  expect(res.matched).toBe(true);
  expect(res.response?.status).toBe(500);
  const body = parseJson(
    await (res.response?.text() ?? Promise.resolve("")),
    z.object({ code: z.string(), data: z.object({ params: z.record(z.string(), z.unknown()) }) }),
  );
  expect(body.code).toBe("INTERNAL_ERROR");
  const errorId = String(body.data.params["errorId"]);
  expect(errorId).toMatch(RECENT_ERROR_ID_PATTERN);
  expect(body.data.params["step"]).toBe("board.getSettings");
  expect(body.data.params["summary"]).toBe("Output validation failed");
  expect(h.recentErrorsService.listRecentErrors().items).toHaveLength(1);
  expect(readFileSync(join(h.logDir, "diagnostic.jsonl"), "utf8")).toContain(errorId);
});

it("maps malformed multipart/form-data body to 400 INVALID_INPUT without polluting recent errors", async () => {
  const h = await createHarness();
  const res = await h.app.request(`${BASE}${API_PREFIX}/agents/m1:t1/images`, {
    method: "POST",
    headers: {
      ...authHeaders(h.ownerToken),
      "content-type": "multipart/form-data; boundary=---broken",
    },
    body: "not-a-valid-multipart-body",
  });
  expect(res.status).toBe(400);
  const body = parseJson(
    await res.text(),
    z.object({ code: z.string(), data: z.object({ retryable: z.boolean() }) }),
  );
  expect(body).toEqual({ code: "INVALID_INPUT", data: { retryable: false } });
  expect(h.recentErrorsService.listRecentErrors().items).toEqual([]);
});

it("enforces owner-only access on recent-errors, maps missing optional services to 503, and keeps internal SyntaxError as 500", async () => {
  const h = await createHarness({
    ownerSendService: { sendMessage: () => Promise.reject(new SyntaxError("corrupt internal json cache")) },
  });
  const agentCred = h.authService.issueCredential({ kind: "standalone_agent", machineCode: "m1", agentId: AgentIdSchema.parse("m1:t1") });
  const forbiddenRes = await h.app.request(`${BASE}${API_PREFIX}/board/recent-errors`, { headers: authHeaders(agentCred.token) });
  expect(forbiddenRes.status).toBe(403);

  const missingQuota = await h.app.request(`${BASE}${API_PREFIX}/quota`, { headers: authHeaders(h.ownerToken) });
  expect(missingQuota.status).toBe(503);
  expect(parseJson(await missingQuota.text(), z.object({ code: z.string() })).code).toBe("BACKEND_UNAVAILABLE");

  const internalSyntax = await h.app.request(`${BASE}${API_PREFIX}/agents/m1:t1/messages`, {
    method: "POST",
    headers: { ...authHeaders(h.ownerToken), "content-type": "application/json" },
    body: JSON.stringify({ expectedStatus: "idle", text: "hi" }),
  });
  expect(internalSyntax.status).toBe(500);
  const body = parseJson(await internalSyntax.text(), z.object({ code: z.string(), data: z.object({ params: z.record(z.string(), z.unknown()) }) }));
  expect(body.code).toBe("INTERNAL_ERROR");
  expect(body.data.params["step"]).toBe("agents.sendMessage");
  expect(String(body.data.params["errorId"])).toMatch(RECENT_ERROR_ID_PATTERN);
});
