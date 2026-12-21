// 验收测试（#1039）：后台未预料出错时的短错误编号、出错步骤、简短原因、同因合并计数、诊断日志关联与最近出错记录接口。
// 只测外面看得到的行为：经 createHttpApp 发真实 HTTP 请求，配真实 createFileLogger 写进 mkdtempSync 临时目录下的 diagnostic.jsonl，
// 查响应状态码与 JSON 载荷、GET /api/board/recent-errors（契约路径 /board/recent-errors，前缀沿用现有 API_PREFIX）的返回，
// 以及 diagnostic.jsonl 里的记录。不导入尚未写出的模块：createHttpApp 只传现有选项，最近出错记录在不额外注入时也必须可用。
// 每个用例名标明对应验收标准第几条（[AC-1] 到 [AC-5]）。
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, SendAgentMessageOutputSchema, deriveLocalProjectId, parseJson,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createFileLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import type { ConversationService } from "../service/conversation-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import type { OwnerSendService } from "../service/owner-send-service.ts";
import { EmptyHerdrClient } from "../testing/http-app-tailscale-test-fixture.ts";
import { createHttpApp, type CreateHttpAppOptions } from "./http-app.ts";

const BASE = "http://127.0.0.1:47821";
const AGENT = "m1:t1";
const ERROR_ID_PATTERN = /^E-[0-9A-HJKMNP-TV-Z]{6}$/u;
const CONVERSATION_PATH = `${API_PREFIX}/agents/${AGENT}/conversation`;
const MESSAGES_PATH = `${API_PREFIX}/agents/${AGENT}/messages`;
const RECENT_ERRORS_PATH = `${API_PREFIX}/board/recent-errors`;
const SEND_BODY = JSON.stringify({ expectedStatus: "idle", text: "hello" });
// AC-3 的假造敏感样本拆开再拼，源码里不留完整的密钥与 Tailscale 域名原文（提交前的防泄露扫描会拦）。
const FAKE_TS_DOMAIN = ["demo", "tail1234", "ts", "net"].join(".");
const FAKE_BEARER_SECRET = ["tok", "secret", "1234567890"].join("_");
const FAKE_GH_TOKEN = ["ghp", "1234567890123456789012345"].join("_");

const ErrorBodySchema = z.object({
  code: z.string(),
  data: z.object({ params: z.record(z.string(), z.unknown()), retryable: z.boolean() }).optional(),
});
type ErrorBody = z.infer<typeof ErrorBodySchema>;
const TimestampSchema = z.union([z.string(), z.number()]);
const RecentErrorsSchema = z.object({
  items: z.array(z.object({
    errorId: z.string(), step: z.string(), summary: z.string(), retryable: z.boolean(), count: z.number(),
    firstSeenAt: TimestampSchema, lastSeenAt: TimestampSchema,
  })),
});
type RecentErrorItem = z.infer<typeof RecentErrorsSchema>["items"][number];
const DiagnosticRecordSchema = z.object({ ts: z.string(), level: z.string(), event: z.string() });

interface Harness {
  readonly app: ReturnType<typeof createHttpApp>;
  readonly logDir: string;
  readonly ownerToken: string;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(overrides: Partial<CreateHttpAppOptions> = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "orca-unexpected-errors-"));
  const logDir = join(root, "logs");
  const logger = createFileLogger({
    logDir, ringBufferSize: 10,
    maxDiagnosticFileBytes: 8 * 1024 * 1024, maxDiagnosticFiles: 2,
    maxOperationFileBytes: 65_536, maxOperationFiles: 2, maxUsageFileBytes: 65_536, maxUsageFiles: 2,
  });
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const ownerToken = authService.ensureOwnerToken();
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24 });
  const boardService = createBoardService({
    herdrClient: new EmptyHerdrClient(), store, eventBus, logger,
    projectResolver: {
      resolveProject: (input) => Promise.resolve({
        kind: "local", id: deriveLocalProjectId(input.machineCode, input.cwd), machineCode: input.machineCode, name: "app",
      }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    activityThrottleMs: 100, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  const app = createHttpApp({ authService, boardService, logger, sseHeartbeatSeconds: 20, ...overrides });
  cleanups.push(async () => {
    await boardService.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { app, logDir, ownerToken };
}

function failingConversationService(makeError: () => Error): ConversationService {
  const unused = (): never => {
    throw new Error("not exercised by these checks");
  };
  return {
    getConversation: () => Promise.reject(makeError()),
    listSessions: unused, getOutput: unused, subscribeConversation: unused, capturePreSendWatermark: unused,
    registerPendingOutboundMessage: unused, untrackOutboundMessage: unused, nudgeAfterSend: unused,
    trackOutboundMessage: unused, close: () => undefined,
  };
}

function failingOwnerSendService(makeError: () => Error): OwnerSendService {
  return { sendMessage: () => Promise.reject(makeError()) };
}

function throwOnce(message: string): () => void {
  let armed = true;
  return () => {
    if (!armed) return;
    armed = false;
    throw new Error(message);
  };
}

function apiHeaders(token: string | null): Record<string, string> {
  return { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, ...(token !== null ? { authorization: `Bearer ${token}` } : {}) };
}

async function getConversation(h: Harness): Promise<Response> {
  return h.app.request(`${BASE}${CONVERSATION_PATH}`, { headers: apiHeaders(h.ownerToken) });
}

async function postMessage(h: Harness, body: string): Promise<Response> {
  return h.app.request(`${BASE}${MESSAGES_PATH}`, {
    method: "POST", headers: { ...apiHeaders(h.ownerToken), "content-type": "application/json" }, body,
  });
}

async function readErrorBody(res: Response): Promise<ErrorBody> {
  return parseJson(await res.text(), ErrorBodySchema);
}

function readParam(body: ErrorBody, key: string): string {
  const value = body.data?.params[key];
  return typeof value === "string" ? value : "";
}

async function listRecentErrors(h: Harness): Promise<readonly RecentErrorItem[]> {
  const res = await h.app.request(`${BASE}${RECENT_ERRORS_PATH}`, { headers: apiHeaders(h.ownerToken) });
  expect(res.status, `GET ${RECENT_ERRORS_PATH}`).toBe(200);
  return parseJson(await res.text(), RecentErrorsSchema).items;
}

function diagnosticRecordsMentioning(h: Harness, errorId: string): readonly string[] {
  const file = join(h.logDir, "diagnostic.jsonl");
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.includes(errorId));
  return lines.map((line) => parseJson(line, DiagnosticRecordSchema).event);
}

function toMs(value: string | number): number {
  return typeof value === "number" ? value : Date.parse(value);
}

function single<T>(list: readonly T[], label: string): T {
  expect(list, label).toHaveLength(1);
  const [first] = list;
  if (first === undefined) throw new Error(label);
  return first;
}

/** 断言一次未预料出错的 500 响应带齐 errorId/step/summary，并且同一 errorId 在最近出错记录与 diagnostic.jsonl 里都查得到。 */
async function expectTracedUnexpectedError(h: Harness, res: Response, step: string): Promise<string> {
  expect(res.status, step).toBe(500);
  const body = await readErrorBody(res);
  expect(body.code, step).toBe("INTERNAL_ERROR");
  const errorId = readParam(body, "errorId");
  expect(errorId, `${step} 的 data.params.errorId`).toMatch(ERROR_ID_PATTERN);
  expect(readParam(body, "step"), `${step} 的 data.params.step`).toBe(step);
  expect(readParam(body, "summary"), `${step} 的 data.params.summary`).toMatch(/\S/u);
  expect(readParam(body, "summary"), step).not.toMatch(/[\r\n]/u);
  const listed = (await listRecentErrors(h)).filter((item) => item.errorId === errorId);
  expect(single(listed, `${step} 在最近出错记录里`)).toMatchObject({ errorId, step });
  expect(diagnosticRecordsMentioning(h, errorId).length, `${step} 的 errorId 写进 diagnostic.jsonl`).toBeGreaterThan(0);
  return errorId;
}

it("[AC-1] conversations.get 与 agents.sendMessage 抛未预料异常：500 带合规 errorId、准确 step、单行 summary，同一 errorId 在 diagnostic.jsonl 与最近出错记录里都查得到", async () => {
  const h = await setup({
    conversationService: failingConversationService(() => new Error("process list command failed: ps exited with status 1")),
    ownerSendService: failingOwnerSendService(() => new Error("terminal dispatch crashed: socket hang up")),
  });
  const readId = await expectTracedUnexpectedError(h, await getConversation(h), "conversations.get");
  const sendId = await expectTracedUnexpectedError(h, await postMessage(h, SEND_BODY), "agents.sendMessage");
  expect(readId).not.toBe(sendId);
});

it("[AC-2] 同一步骤同一原因连抛 10 次：最近出错记录只有 1 条、count 为 10、firstSeenAt <= lastSeenAt，10 次响应的 errorId 都与该条一致", async () => {
  const h = await setup({
    conversationService: failingConversationService(() => new Error("conversation index read failed: spawn ps EAGAIN")),
  });
  const bodies: ErrorBody[] = [];
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const res = await getConversation(h);
    expect(res.status, `第 ${String(attempt + 1)} 次`).toBe(500);
    bodies.push(await readErrorBody(res));
  }
  const ids = bodies.map((body) => readParam(body, "errorId"));
  expect(new Set(ids).size, "10 次响应的 errorId 必须相同").toBe(1);
  const [errorId = ""] = ids;
  expect(errorId).toMatch(ERROR_ID_PATTERN);
  const summary = readParam(bodies[0] ?? { code: "" }, "summary");
  const sameCause = (await listRecentErrors(h)).filter((item) => item.step === "conversations.get" && item.summary === summary);
  const merged = single(sameCause, "同因只显示 1 条");
  expect(merged).toMatchObject({ errorId, count: 10 });
  expect(Number.isFinite(toMs(merged.firstSeenAt)) && Number.isFinite(toMs(merged.lastSeenAt)), "时间可解析").toBe(true);
  expect(toMs(merged.firstSeenAt)).toBeLessThanOrEqual(toMs(merged.lastSeenAt));
});

it("[AC-2] 不同原因或不同步骤各自独立成条、errorId 互不相同", async () => {
  const sharedCause = "alpha cause: session registry unreadable";
  let conversationCause = sharedCause;
  const h = await setup({
    conversationService: failingConversationService(() => new Error(conversationCause)),
    ownerSendService: failingOwnerSendService(() => new Error(sharedCause)),
  });
  const firstId = readParam(await readErrorBody(await getConversation(h)), "errorId");
  conversationCause = "beta cause: terminal attach refused by multiplexer";
  const otherCauseId = readParam(await readErrorBody(await getConversation(h)), "errorId");
  const otherStepId = readParam(await readErrorBody(await postMessage(h, SEND_BODY)), "errorId");
  for (const id of [firstId, otherCauseId, otherStepId]) expect(id).toMatch(ERROR_ID_PATTERN);
  expect(new Set([firstId, otherCauseId, otherStepId]).size).toBe(3);
  const byId = new Map((await listRecentErrors(h)).map((item) => [item.errorId, item]));
  expect(byId.get(firstId)).toMatchObject({ step: "conversations.get", count: 1 });
  expect(byId.get(otherCauseId)).toMatchObject({ step: "conversations.get", count: 1 });
  expect(byId.get(otherStepId)).toMatchObject({ step: "agents.sendMessage", count: 1 });
});

it("[AC-3] 异常消息带本机路径、邮箱、主机名、Tailscale 域名与密钥时，响应 summary 与最近出错记录 summary 都不含这些原文且不含换行与堆栈", async () => {
  const localHost = hostname();
  const leakyMessage = [
    `open /Users/alice/private/doc.txt failed for alice@example.com on ${localHost} via ${FAKE_TS_DOMAIN}`,
    `auth Bearer ${FAKE_BEARER_SECRET} and ${FAKE_GH_TOKEN} rejected; fallback /home/bob/.ssh/id_rsa`,
  ].join("\n");
  const h = await setup({ conversationService: failingConversationService(() => new Error(leakyMessage)) });
  const res = await getConversation(h);
  expect(res.status).toBe(500);
  const body = await readErrorBody(res);
  const errorId = readParam(body, "errorId");
  expect(errorId).toMatch(ERROR_ID_PATTERN);
  const listed = single((await listRecentErrors(h)).filter((item) => item.errorId === errorId), "最近出错记录里有这一条");
  const forbidden = [
    "/Users/alice/private/doc.txt", "/Users/alice", "/home/bob/.ssh/id_rsa", "/home/bob", "alice@example.com",
    FAKE_TS_DOMAIN, "tail1234", `Bearer ${FAKE_BEARER_SECRET}`, FAKE_BEARER_SECRET,
    FAKE_GH_TOKEN, "unexpected-errors.test",
    ...(localHost.length >= 4 && localHost.toLowerCase() !== "localhost" ? [localHost] : []),
  ];
  for (const [where, summary] of [["响应 data.params.summary", readParam(body, "summary")], ["最近出错记录 summary", listed.summary]] as const) {
    expect(summary, where).toMatch(/\S/u);
    expect(summary, where).not.toMatch(/[\r\n]/u);
    expect(forbidden.filter((fragment) => summary.includes(fragment)), where).toEqual([]);
  }
});

it("[AC-4] 未注入 conversationService 时 conversations.get 返回 503 BACKEND_UNAVAILABLE（retryable: true），不再是 500", async () => {
  const h = await setup();
  const res = await getConversation(h);
  const body = await readErrorBody(res);
  expect({ status: res.status, code: body.code, retryable: body.data?.retryable })
    .toEqual({ status: 503, code: "BACKEND_UNAVAILABLE", retryable: true });
});

it("[AC-4] 向 POST JSON 接口提交畸形 JSON 请求体返回 400 INVALID_INPUT（retryable: false），不掉进 500 兜底", async () => {
  const h = await setup({
    ownerSendService: { sendMessage: (input) => Promise.resolve({ ok: true, output: SendAgentMessageOutputSchema.parse({
      messageId: "msg:abcdefgh01", agentId: input.agentId, deliveryState: "delivered", sentAt: "2026-12-20T10:00:00.000Z", imageCount: 0,
    }) }) },
  });
  const res = await postMessage(h, "{not-json");
  const body = await readErrorBody(res);
  expect({ status: res.status, code: body.code, retryable: body.data?.retryable })
    .toEqual({ status: 400, code: "INVALID_INPUT", retryable: false });
});

it("[AC-4] Hono 路由层（OpenAPIHandler 之外）抛未预料异常：API 路径返回 500 JSON 带合规 errorId，并写进最近出错记录与 diagnostic.jsonl", async () => {
  const cases: ReadonlyArray<{ readonly label: string; readonly options: (trip: () => void) => Partial<CreateHttpAppOptions> }> = [
    { label: "isShuttingDown 回调抛错", options: (trip) => ({ isShuttingDown: () => { trip(); return false; } }) },
    { label: "getAllowedHosts 回调抛错", options: (trip) => ({ getAllowedHosts: () => { trip(); return new Set<string>(); } }) },
  ];
  for (const { label, options } of cases) {
    const h = await setup(options(throwOnce(`router layer exploded during ${label}`)));
    const res = await h.app.request(`${BASE}${API_PREFIX}/agents`, { headers: apiHeaders(h.ownerToken) });
    expect(res.status, label).toBe(500);
    expect(res.headers.get("content-type") ?? "", label).toMatch(/application\/json/u);
    const errorId = readParam(await readErrorBody(res), "errorId");
    expect(errorId, label).toMatch(ERROR_ID_PATTERN);
    const listed = (await listRecentErrors(h)).filter((item) => item.errorId === errorId);
    expect(listed.length, `${label} 写进最近出错记录`).toBe(1);
    expect(diagnosticRecordsMentioning(h, errorId).length, `${label} 写进 diagnostic.jsonl`).toBeGreaterThan(0);
  }
});

it("[AC-5] GET /api/board/recent-errors 无凭证返回 401 UNAUTHORIZED", async () => {
  const h = await setup();
  const res = await h.app.request(`${BASE}${RECENT_ERRORS_PATH}`, { headers: apiHeaders(null) });
  const body = await readErrorBody(res);
  expect({ status: res.status, code: body.code }).toEqual({ status: 401, code: "UNAUTHORIZED" });
});
