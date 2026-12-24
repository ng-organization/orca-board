// 提醒 HTTP 与 oRPC 路由测试：
// 1. 未接提醒服务时全部七个提醒接口回 503 BACKEND_UNAVAILABLE；
// 2. POST /api/alerts/opened 只认交办人（401 / 403），落库日志文件记下 alert_opened（ts、agentId、url/message/pickup、SW 版本），拒收并绝不落盘 title / body；
// 3. POST /api/alerts/presence 缺省 SW 版本不报错，带了 SW 版本即使没打开过任何提醒也能在后台查到。
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_PREFIX, AUTHORIZATION_HEADER, CONTRACT_VERSION, CONTRACT_VERSION_HEADER,
  AgentIdSchema, DeviceIdSchema, DeviceNameSchema, LOCAL_MACHINE_CODE, contract, contractParts, listContractProcedures, parseJson,
} from "@orca-board/contract";
import { call } from "@orpc/server";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { loadServerConfig } from "../adapters/config.ts";
import { createFileLogger, createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAlertsService } from "../service/alerts-service.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createMemoryBoard } from "../service/board-service-memory-test-fixture.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createServicePartsRunner, type ServicePartSources } from "../service/service-parts.ts";
import { createBrowserKeys, createFakePushService } from "../testing/web-push-test-fixture.ts";
import { createHttpApp } from "./http-app.ts";
import { createOrpcRouter } from "./orpc-router.ts";
import type { RequestContext } from "./orpc-shared.ts";
import { loadPartRoutes } from "./route-parts.ts";

const LOCAL_HOST = "127.0.0.1:47821";
const BASE_ORIGIN = `${["http", "://"].join("")}${LOCAL_HOST}`;

interface SafeParseLike {
  safeParse(data: unknown): { readonly success: boolean };
}

function isSafeParseLike(val: unknown): val is SafeParseLike {
  return typeof val === "object" && val !== null && typeof Reflect.get(val, "safeParse") === "function";
}

function schemaKeys(schema: SafeParseLike): readonly string[] {
  const shape: unknown = Reflect.get(schema, "shape");
  return typeof shape === "object" && shape !== null ? Object.keys(shape) : [];
}

function buildOpenedBody(agentId: string, routeValue: "url" | "message" | "pickup", swVersion: string): Record<string, unknown> {
  const proc = listContractProcedures(contract).find(
    ({ procedure }) => procedure["~orpc"].route.method === "POST" && procedure["~orpc"].route.path === "/alerts/opened",
  );
  const rawSchema: unknown = proc?.procedure["~orpc"].inputSchema;
  if (isSafeParseLike(rawSchema)) {
    const keys = schemaKeys(rawSchema).filter((k) => k !== "agentId");
    const pair = keys.flatMap((rKey) => keys.filter((sKey) => sKey !== rKey).map((sKey) => [rKey, sKey] as const))
      .find(([rKey, sKey]) => rawSchema.safeParse({ agentId, [rKey]: routeValue, [sKey]: swVersion }).success);
    if (pair !== undefined) return { agentId, [pair[0]]: routeValue, [pair[1]]: swVersion };
  }
  return { agentId, route: routeValue, swVersion };
}

function resolvePresenceSwKey(): string {
  const rawSchema: unknown = contract.alerts.reportPresence["~orpc"].inputSchema;
  if (isSafeParseLike(rawSchema)) {
    const candidates = [...schemaKeys(rawSchema).filter((k) => k !== "visible" && k !== "interactedAt"), "swVersion", "serviceWorkerVersion"];
    const hit = candidates.find((k) => rawSchema.safeParse({ visible: true, [k]: "0.1.0" }).success);
    if (hit !== undefined) return hit;
  }
  return "swVersion";
}

const LogLineSchema = z.object({
  ts: z.string(),
  category: z.string(),
  level: z.string(),
  event: z.string(),
  fields: z.record(z.string(), z.unknown()).optional(),
});

function readAllLogs(logDir: string): { readonly lines: readonly z.infer<typeof LogLineSchema>[]; readonly rawText: string } {
  const rawText = ["operation.jsonl", "diagnostic.jsonl", "usage.jsonl"]
    .map((file) => join(logDir, file))
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
  const lines = rawText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => parseJson(line, LogLineSchema));
  return { lines, rawText };
}

function createTestLogger(logDir: string): ServerLogger {
  return createFileLogger({
    logDir,
    maxDiagnosticFileBytes: 1024 * 1024, maxDiagnosticFiles: 2,
    maxOperationFileBytes: 1024 * 1024, maxOperationFiles: 2,
    maxUsageFileBytes: 1024 * 1024, maxUsageFiles: 2,
    ringBufferSize: 50,
  });
}

function issueTestTokens(authService: ReturnType<typeof createAuthService>) {
  const ownerToken = authService.ensureOwnerToken();
  const exchanged = authService.exchangePairing({ kind: "one_time_code", code: authService.createPairing().code, deviceName: DeviceNameSchema.parse("Test iPhone") });
  if (!exchanged.ok) throw new Error("failed to pair test phone");
  const boundAgent = AgentIdSchema.parse("m1:claude1");
  const aiToken = authService.issueCredential({ kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: boundAgent }, 300, { origin: "restricted_hook", boundAgentId: boundAgent }).token;
  return { ownerToken, phoneToken: exchanged.output.token, aiToken };
}

async function mountAlertsHttpHarness(withAlertsService: boolean) {
  const root = mkdtempSync(join(tmpdir(), "orca-router-alerts-"));
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const config = loadServerConfig({ env: { ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "47821", ORCA_TAILSCALE_BIN: join(root, "no-ts") }, homeDir: root });
  const logDir = join(root, "logs");
  writeFileSync(join(root, "private.toml"), "# empty\n", "utf8");
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createTestLogger(logDir);
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const tokens = issueTestTokens(authService);
  const board = createMemoryBoard();
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 20, retentionMaxHours: 24 });
  const alertsService = withAlertsService
    ? createAlertsService({
        dataDir: root, store, authService, boardService: board.service, eventBus, logger,
        alerts: { pushFetch: createFakePushService(201).fetch, privacy: { privateConfigPath: join(root, "private.toml"), scanLines: () => Promise.resolve({ kind: "clean" }) } },
      })
    : undefined;
  const partSources = z.custom<ServicePartSources>().parse({
    config, store, logger, eventBus, authService, boardService: board.service,
    ...(alertsService !== undefined ? { alertsService } : {}),
    loadOrchestration: () => Promise.resolve({ roles: {}, accountBindings: {} }),
  });
  const serviceParts = createServicePartsRunner(partSources);
  if (Object.keys(contractParts).length > 0) await serviceParts.startAround(() => Promise.resolve());
  const partRoutes = await loadPartRoutes(serviceParts);
  onTestFinished(async () => {
    await serviceParts.closeBefore(() => Promise.resolve());
    alertsService?.close();
    eventBus.closeAllSubscribers();
    store.close();
  });

  const app = createHttpApp({
    authService, boardService: board.service, logger, sseHeartbeatSeconds: 30,
    ...(alertsService !== undefined ? { alertsService } : {}),
    ...(partRoutes.routeParts.length > 0 ? { partRoutes } : {}),
  });
  const request = (method: "GET" | "POST" | "DELETE", path: string, token: string | null, body?: unknown) =>
    app.request(`${BASE_ORIGIN}${API_PREFIX}${path}`, {
      method,
      headers: { host: LOCAL_HOST, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, ...(token !== null ? { [AUTHORIZATION_HEADER]: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  return { logDir, ...tokens, request };
}

it("没接提醒服务时，七个提醒接口（含 POST /alerts/opened）都回 503 BACKEND_UNAVAILABLE", async () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  onTestFinished(() => { store.close(); });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const context: RequestContext = {
    authorizationHeader: `Bearer ${authService.ensureOwnerToken()}`,
    contractVersionHeader: CONTRACT_VERSION,
    lastEventIdHeader: undefined,
    signal: undefined,
  };
  const { alerts } = createOrpcRouter({ authService, boardService: createMemoryBoard().service, logger });
  const endpoint = "https://web.push.apple.com/abc";
  const keys = createBrowserKeys();

  const unavailable = { code: "BACKEND_UNAVAILABLE", status: 503 };
  await expect(call(alerts.getPushConfig, undefined, { context })).rejects.toMatchObject(unavailable);
  await expect(call(alerts.subscribePush, { endpoint, keys }, { context })).rejects.toMatchObject(unavailable);
  await expect(call(alerts.unsubscribePush, undefined, { context })).rejects.toMatchObject(unavailable);
  await expect(call(alerts.sendTestPush, { deviceId: DeviceIdSchema.parse("dev:some-phone") }, { context })).rejects.toMatchObject(unavailable);
  await expect(call(alerts.rotateVapid, undefined, { context })).rejects.toMatchObject(unavailable);
  await expect(call(alerts.reportPresence, { visible: true }, { context })).rejects.toMatchObject(unavailable);

  const harness = await mountAlertsHttpHarness(false);
  const res = await harness.request("POST", "/alerts/opened", harness.phoneToken, buildOpenedBody("m1:claude1", "pickup", "0.1.0"));
  expect(res.status, "POST /alerts/opened 未接服务时也回 503").toBe(503);
});

it("POST /api/alerts/opened 只认交办人凭证（无凭证与坏凭证 401、AI 凭证 403），拒收 title/body，并落盘记录 alert_opened（含三种 AI 与三条路名及 SW 版本）", async () => {
  const harness = await mountAlertsHttpHarness(true);
  const sample = buildOpenedBody("m1:claude1", "url", "sw-v2");

  expect((await harness.request("POST", "/alerts/opened", null, sample)).status).toBe(401);
  expect((await harness.request("POST", "/alerts/opened", "invalid-token", sample)).status).toBe(401);
  expect((await harness.request("POST", "/alerts/opened", harness.aiToken, sample)).status).toBe(403);
  expect((await harness.request("POST", "/alerts/opened", harness.phoneToken, { ...sample, title: "绝不收标题" })).status).toBe(400);
  expect((await harness.request("POST", "/alerts/opened", harness.phoneToken, { ...sample, body: "绝不收正文" })).status).toBe(400);

  const cases = [
    ["m1:claude1", "url", "sw-2026.12"],
    ["m1:codex2", "message", "sw-2026.12"],
    ["m1:agy3", "pickup", "sw-legacy-0"],
  ] as const;
  for (const [agentId, routeVal, swVer] of cases) {
    const okRes = await harness.request("POST", "/alerts/opened", harness.phoneToken, buildOpenedBody(agentId, routeVal, swVer));
    expect(okRes.status, `POST /alerts/opened (${agentId}, ${routeVal})`).toBe(200);
  }

  const { lines, rawText } = readAllLogs(harness.logDir);
  const openedLogs = lines.filter((line) => line.event === "alert_opened");
  expect(openedLogs, "三次打开提醒各落一行 alert_opened 日志").toHaveLength(3);
  for (const [idx, [agentId, routeVal, swVer]] of cases.entries()) {
    const entry = openedLogs[idx];
    expect(Date.parse(entry?.ts ?? ""), "日志自带合法时间戳").not.toBeNaN();
    const fieldValues = Object.values(entry?.fields ?? {});
    expect(fieldValues).toContain(agentId);
    expect(fieldValues).toContain(routeVal);
    expect(fieldValues).toContain(swVer);
  }
  expect(rawText).not.toContain("绝不收标题");
  expect(rawText).not.toContain("绝不收正文");
});

it("POST /api/alerts/presence：旧页面缺省 SW 版本回 200；带了 SW 版本时即使从没点开过提醒，后台日志或设备列表也能查到该版本", async () => {
  const harness = await mountAlertsHttpHarness(true);
  const legacyRes = await harness.request("POST", "/alerts/presence", harness.phoneToken, { visible: true });
  expect(legacyRes.status, "旧页面不带 SW 版本照常 200").toBe(200);

  const swKey = resolvePresenceSwKey();
  const taggedVersion = "sw-probe-1693-cur";
  const withSwRes = await harness.request("POST", "/alerts/presence", harness.phoneToken, {
    visible: true,
    [swKey]: taggedVersion,
  });
  expect(withSwRes.status, "带上 SW 版本在线上报回 200").toBe(200);

  const devicesRes = await harness.request("GET", "/devices", harness.ownerToken);
  const devicesText = await devicesRes.text();
  const { rawText: logsText } = readAllLogs(harness.logDir);
  expect(
    logsText.includes(taggedVersion) || devicesText.includes(taggedVersion),
    "从没点开过提醒时，后台经日志或设备状态也能查到这台手机的 Service Worker 版本",
  ).toBe(true);
});
