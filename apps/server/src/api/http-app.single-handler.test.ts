// 验收测试：后台把发消息、起 AI、列斜杠命令、列文件 4 个旁路接口并入主路由，只留 1 个 OpenAPIHandler。
// 只测外面看得到的行为：经 createHttpApp 发 HTTP 请求得到的状态码、错误码与载荷，源码里是否还有旁路文件与多处理器，
// 以及剥掉权限元数据后契约校验与统一鉴权中间件是否拒放行。每个用例名标明对应验收标准第几条。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentIdSchema, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, LaunchAgentOutputSchema, ListAgentFilesOutputSchema,
  ListAgentSlashCommandsOutputSchema, RemoteRepoProjectIdSchema, SendAgentMessageOutputSchema, agentFilesContract,
  deriveLocalProjectId, parseJson, segment3Contract, segment5Contract, slashCommandsContract, validateContractMetadata,
} from "@orca-board/contract";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { implement, type ContractProcedure, type ErrorMap, type Meta, type Schema } from "@orpc/server";
import { expect, it } from "vitest";
import { z } from "zod";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type { AgentFilesService } from "../service/agent-files-service.ts";
import type { AgentLaunchService } from "../service/agent-launch-service.ts";
import type { AgentSlashCommandsService } from "../service/agent-slash-commands-service.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import type { OwnerSendService } from "../service/owner-send-service.ts";
import { EmptyHerdrClient } from "../testing/http-app-tailscale-test-fixture.ts";
import { createHttpApp } from "./http-app.ts";
import { createContractAuthMiddleware, type RequestContext } from "./orpc-shared.ts";

const API_DIR = import.meta.dirname;
const BYPASS_ROUTE_FILES = ["owner-send-route.ts", "owner-launch-route.ts", "owner-slash-commands-route.ts", "owner-agent-files-route.ts"];
const AGENT = "m1:t1";
const AT = "2026-12-19T10:00:00.000Z";
const SEND_OUTPUT = SendAgentMessageOutputSchema.parse({ messageId: "msg:abcdefgh01", agentId: AGENT, deliveryState: "delivered", sentAt: AT, imageCount: 0 });
const LAUNCH_OUTPUT = LaunchAgentOutputSchema.parse({
  agentId: AGENT, terminalId: AGENT, machineCode: "m1", hcAddress: "t1", provider: "claude_code", hookInstalled: true, credentialExpiresAt: null,
});
const SLASH_OUTPUT = ListAgentSlashCommandsOutputSchema.parse({
  supported: true, commands: [{ name: "review", description: "Review code", argumentHint: null, aliases: [], builtin: false }], fetchedAt: AT,
});
const FILES_OUTPUT = ListAgentFilesOutputSchema.parse({ root: "/work/app", files: [{ path: "src/app.ts" }], truncated: false, indexTruncated: false, fetchedAt: AT });

interface Endpoint {
  readonly label: string;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly ok: unknown;
  readonly call: string;
  readonly fail: { readonly status: number; readonly code: string; readonly retryable: boolean; readonly params: Readonly<Record<string, unknown>> };
}

const ENDPOINTS: readonly Endpoint[] = [
  {
    label: "发消息 POST /api/agents/{agentId}/messages", method: "POST", path: `/api/agents/${AGENT}/messages`,
    body: { expectedStatus: "idle", text: "hello" }, ok: SEND_OUTPUT, call: `send:${AGENT}:hello`,
    fail: { status: 409, code: "AGENT_STATUS_NOT_SENDABLE", retryable: false, params: { agentId: AGENT, currentStatus: "waiting" } },
  },
  {
    label: "起 AI POST /api/agents/launch", method: "POST", path: "/api/agents/launch",
    body: { provider: "claude_code", machine: "box9" }, ok: LAUNCH_OUTPUT, call: "launch:claude_code:box9",
    fail: { status: 404, code: "MACHINE_NOT_FOUND", retryable: false, params: { machine: "box9" } },
  },
  {
    label: "列斜杠命令 GET /api/agents/{agentId}/slash-commands", method: "GET", path: `/api/agents/${AGENT}/slash-commands`,
    ok: SLASH_OUTPUT, call: `slash:${AGENT}`,
    fail: { status: 502, code: "SLASH_COMMANDS_UNAVAILABLE", retryable: true, params: { reason: "probe_failed" } },
  },
  {
    label: "列文件 GET /api/agents/{agentId}/files", method: "GET", path: `/api/agents/${AGENT}/files?query=app`,
    ok: FILES_OUTPUT, call: `files:${AGENT}:app`,
    fail: { status: 502, code: "AGENT_FILES_UNAVAILABLE", retryable: false, params: { reason: "not_in_git_repo" } },
  },
];

const ErrorBodySchema = z.object({
  code: z.string(),
  data: z.object({ params: z.record(z.string(), z.unknown()), retryable: z.boolean() }).optional(),
});

type Mode = "ok" | "fail";

function createFakeServices(mode: Mode) {
  const calls: string[] = [];
  const ownerSendService: OwnerSendService = {
    sendMessage: (input) => {
      calls.push(`send:${input.agentId}:${input.text}`);
      return Promise.resolve(mode === "ok"
        ? { ok: true, output: SEND_OUTPUT }
        : { ok: false, code: "AGENT_STATUS_NOT_SENDABLE", agentId: input.agentId, currentStatus: "waiting" });
    },
  };
  const agentLaunchService: AgentLaunchService = {
    launchAgent: (input) => {
      calls.push(`launch:${input.provider}:${input.machine ?? "local"}`);
      return Promise.resolve(mode === "ok" ? { ok: true, output: LAUNCH_OUTPUT } : { ok: false, code: "MACHINE_NOT_FOUND", machine: input.machine ?? "local" });
    },
    close: () => undefined,
  };
  const agentSlashCommandsService: AgentSlashCommandsService = {
    listSlashCommands: (input) => {
      calls.push(`slash:${input.agentId}`);
      return Promise.resolve(mode === "ok" ? { ok: true, output: SLASH_OUTPUT } : { ok: false, code: "SLASH_COMMANDS_UNAVAILABLE", reason: "probe_failed" });
    },
  };
  const agentFilesService: AgentFilesService = {
    listFiles: (input) => {
      calls.push(`files:${input.agentId}:${input.query ?? ""}`);
      return Promise.resolve(mode === "ok" ? { ok: true, output: FILES_OUTPUT } : { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "not_in_git_repo" });
    },
  };
  return { calls, services: { ownerSendService, agentLaunchService, agentSlashCommandsService, agentFilesService } };
}

async function setup(withServices: boolean, mode: Mode = "ok") {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const ownerToken = authService.ensureOwnerToken();
  const boardService = createBoardService({
    herdrClient: new EmptyHerdrClient(),
    projectResolver: {
      resolveProject: (input) => Promise.resolve({ kind: "local", id: deriveLocalProjectId(input.machineCode, input.cwd), machineCode: input.machineCode, name: "app" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24 }),
    logger, activityThrottleMs: 100, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  const fakes = createFakeServices(mode);
  const base = { authService, boardService, logger, sseHeartbeatSeconds: 20 };
  // 四个 service 直接交给 createHttpApp（不传 extraHandlers）；变量而非字面量，改前类型上还没有这四个字段时也能编译。
  const options = withServices ? { ...base, ...fakes.services } : base;
  const app = createHttpApp(options);
  const cleanup = async (): Promise<void> => {
    await boardService.stop();
    store.close();
  };
  return { app, ownerToken, authService, logger, calls: fakes.calls, cleanup };
}

function requestInit(endpoint: Endpoint, token: string | null): RequestInit {
  const headers: Record<string, string> = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION };
  if (token !== null) headers["authorization"] = `Bearer ${token}`;
  if (endpoint.body === undefined) return { method: endpoint.method, headers };
  headers["content-type"] = "application/json";
  return { method: endpoint.method, headers, body: JSON.stringify(endpoint.body) };
}

function readSource(...segments: readonly string[]): string {
  return readFileSync(join(API_DIR, ...segments), "utf8");
}

it("第 1 条：4 个旁路路由文件 owner-{send,launch,slash-commands,agent-files}-route.ts 均已删除", () => {
  expect(BYPASS_ROUTE_FILES.filter((name) => existsSync(join(API_DIR, name)))).toEqual([]);
});

it("第 1 条：http-app.ts 不再有 extraHandlers 与多处理器遍历，api/ 下全部源码只创建 1 个 OpenAPIHandler", () => {
  const httpApp = readSource("http-app.ts");
  expect(httpApp).not.toMatch(/\bextraHandlers\b/u);
  expect(httpApp).not.toMatch(/\bdispatchApiHandlers\b/u);
  const sources = readdirSync(API_DIR).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
  const creations = sources.flatMap((name) => (readSource(name).match(/new\s+OpenAPIHandler\b/gu) ?? []).map(() => name));
  expect(creations).toHaveLength(1);
});

it("第 1 条：index.ts 直接把 4 个 service 传给 createHttpApp，不再构造 extraHandlers 或旁路路由处理器", () => {
  const index = readSource("..", "index.ts");
  expect(index).not.toMatch(/\bextraHandlers\b/u);
  expect(index).not.toMatch(/createOwner(Send|Launch|SlashCommands|AgentFiles)RouteHandler/u);
  const start = index.indexOf("createHttpApp({");
  expect(start).toBeGreaterThan(-1);
  const createCall = index.slice(start, index.indexOf("});", start));
  for (const service of ["ownerSendService", "agentLaunchService", "agentSlashCommandsService", "agentFilesService"]) {
    expect(createCall).toMatch(new RegExp(`\\b${service}\\b`, "u"));
  }
});

it("第 2 条：注入 4 个 service、不传 extraHandlers 时，4 个接口由主 OpenAPIHandler 正常响应（200 + 原载荷，入参照传）", async () => {
  const { app, ownerToken, calls, cleanup } = await setup(true);
  for (const endpoint of ENDPOINTS) {
    const res = await app.request(`http://127.0.0.1:47821${endpoint.path}`, requestInit(endpoint, ownerToken));
    expect({ label: endpoint.label, status: res.status }).toEqual({ label: endpoint.label, status: 200 });
    expect(parseJson(await res.text(), z.unknown())).toEqual(endpoint.ok);
  }
  expect(calls).toEqual(ENDPOINTS.map((endpoint) => endpoint.call));
  await cleanup();
});

it("第 2 条：4 个接口的错误映射与改前一致（返回码、错误码、retryable、params）", async () => {
  const { app, ownerToken, cleanup } = await setup(true, "fail");
  for (const endpoint of ENDPOINTS) {
    const res = await app.request(`http://127.0.0.1:47821${endpoint.path}`, requestInit(endpoint, ownerToken));
    const body = parseJson(await res.text(), ErrorBodySchema);
    expect({ label: endpoint.label, status: res.status, code: body.code, retryable: body.data?.retryable, params: body.data?.params }).toEqual({
      label: endpoint.label, status: endpoint.fail.status, code: endpoint.fail.code, retryable: endpoint.fail.retryable, params: endpoint.fail.params,
    });
  }
  await cleanup();
});

it("第 2 条：未注入对应 service 时 4 个接口都返回 503 BACKEND_UNAVAILABLE", async () => {
  const { app, ownerToken, cleanup } = await setup(false);
  for (const endpoint of ENDPOINTS) {
    const res = await app.request(`http://127.0.0.1:47821${endpoint.path}`, requestInit(endpoint, ownerToken));
    const body = parseJson(await res.text(), z.object({ code: z.string() }));
    expect({ label: endpoint.label, status: res.status, code: body.code }).toEqual({ label: endpoint.label, status: 503, code: "BACKEND_UNAVAILABLE" });
  }
  await cleanup();
});

it("第 3 条：无凭证调 4 个接口被主路由统一鉴权拒绝，返回 401 UNAUTHORIZED，service 一次都没被调", async () => {
  const { app, calls, cleanup } = await setup(true);
  for (const endpoint of ENDPOINTS) {
    const res = await app.request(`http://127.0.0.1:47821${endpoint.path}`, requestInit(endpoint, null));
    const body = parseJson(await res.text(), z.object({ code: z.string() }));
    expect({ label: endpoint.label, status: res.status, code: body.code }).toEqual({ label: endpoint.label, status: 401, code: "UNAUTHORIZED" });
  }
  expect(calls).toEqual([]);
  await cleanup();
});

it("第 3 条：role 与 standalone_agent 身份调 4 个接口被主路由拒绝，返回 403 FORBIDDEN，service 一次都没被调", async () => {
  const { app, authService, calls, cleanup } = await setup(true);
  const roleToken = authService.issueCredential({
    kind: "role", role: "liaison", machineCode: "m1",
    projectId: RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567"), workGroupId: null, issueNumber: null,
  }).token;
  const agentToken = authService.issueCredential({ kind: "standalone_agent", machineCode: "m1", agentId: AgentIdSchema.parse(AGENT) }).token;
  for (const [identity, token] of [["role", roleToken], ["standalone_agent", agentToken]] as const) {
    for (const endpoint of ENDPOINTS) {
      const res = await app.request(`http://127.0.0.1:47821${endpoint.path}`, requestInit(endpoint, token));
      const body = parseJson(await res.text(), z.object({ code: z.string() }));
      expect({ identity, label: endpoint.label, status: res.status, code: body.code }).toEqual({ identity, label: endpoint.label, status: 403, code: "FORBIDDEN" });
    }
  }
  expect(calls).toEqual([]);
  await cleanup();
});

// oRPC 按结构认契约过程（带 "~orpc" 且含 route/meta/errorMap 即可），这里原样复制定义、只去掉 meta.access。
function withoutAccess<TIn extends Schema<unknown, unknown>, TOut extends Schema<unknown, unknown>, TErr extends ErrorMap, TMeta extends Meta>(
  procedure: ContractProcedure<TIn, TOut, TErr, TMeta>,
) {
  const def = procedure["~orpc"];
  const meta: Meta = Object.fromEntries(Object.entries(def.meta).filter(([key]) => key !== "access"));
  return { "~orpc": { ...def, meta } };
}

const BROKEN_CONTRACT = {
  agents: {
    sendMessage: withoutAccess(segment3Contract.agents.sendMessage),
    launch: withoutAccess(segment5Contract.agents.launch),
    listSlashCommands: withoutAccess(slashCommandsContract.agents.listSlashCommands),
    listFiles: withoutAccess(agentFilesContract.agents.listFiles),
  },
};

it("第 3 条（埋错）：把 4 个接口的 access 元数据从契约里剥掉，契约校验必须逐个报缺权限元数据", () => {
  const flagged = validateContractMetadata(BROKEN_CONTRACT)
    .filter((violation) => violation.message.includes("missing valid access metadata"))
    .map((violation) => violation.procedure);
  expect([...flagged].sort()).toEqual(["agents.launch", "agents.listFiles", "agents.listSlashCommands", "agents.sendMessage"]);
});

it("第 3 条（埋错）：缺 access 元数据的接口经统一鉴权中间件 createContractAuthMiddleware 调用必须拒放行（非 200），handler 不被执行", async () => {
  const { ownerToken, authService, logger, cleanup } = await setup(false);
  let reached = 0;
  const guarded = implement(BROKEN_CONTRACT).$context<RequestContext>().use(createContractAuthMiddleware(authService, logger));
  const router = guarded.router({
    agents: {
      sendMessage: guarded.agents.sendMessage.handler(() => { reached += 1; return SEND_OUTPUT; }),
      launch: guarded.agents.launch.handler(() => { reached += 1; return LAUNCH_OUTPUT; }),
      listSlashCommands: guarded.agents.listSlashCommands.handler(() => { reached += 1; return SLASH_OUTPUT; }),
      listFiles: guarded.agents.listFiles.handler(() => { reached += 1; return FILES_OUTPUT; }),
    },
  });
  const handler = new OpenAPIHandler(router);
  const context: RequestContext = {
    contractVersionHeader: CONTRACT_VERSION, authorizationHeader: `Bearer ${ownerToken}`, lastEventIdHeader: undefined, signal: undefined,
  };
  for (const endpoint of ENDPOINTS) {
    const result = await handler.handle(new Request(`http://127.0.0.1:47821${endpoint.path}`, requestInit(endpoint, ownerToken)), { prefix: "/api", context });
    const status = result.matched ? result.response.status : 404;
    expect({ label: endpoint.label, matched: result.matched, rejected: status !== 200 }).toEqual({ label: endpoint.label, matched: true, rejected: true });
  }
  expect(reached).toBe(0);
  await cleanup();
});
