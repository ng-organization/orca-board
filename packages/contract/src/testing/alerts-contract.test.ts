// 提醒功能的接口清单：推送地址白名单、七个 alerts 接口（含 POST /alerts/opened 与 presence 可选 SW 版本）、设备摘要里的 push、看板的三个非落库事件，以及跟着它走的文档和词表。
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  DeviceSummarySchema,
  ListDevicesOutputSchema,
  ProcedureAccessSchema,
  PushEndpointUrlSchema,
  Segment5BoardEventSchema,
  computeContractVersion,
  contract,
  isAllowedPushEndpointUrl,
  listContractProcedures,
  parseJson,
  shouldApplySegment5BoardEvent,
} from "../index.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

const ALLOWED_ENDPOINTS = [
  "https://web.push.apple.com/QGuYw2m0vB7xVqS1Lm9a",
  "https://sub.push.apple.com/QGuYw2m0vB7xVqS1Lm9b",
  "https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bH",
  "https://android.googleapis.com/gcm/send/dQw4w9WgXcQ:APA91bH",
  "https://updates.push.services.mozilla.com/wpush/v2/gAAAAABk",
  "https://foo.push.services.mozilla.com/wpush/v2/gAAAAABk",
  "https://wns2.notify.windows.com/w/AAQAAADkzZz",
] as const;

const REJECTED_ENDPOINTS = [
  "http://web.push.apple.com/QGuYw2m0vB7xVqS1Lm9a",
  "https://localhost/push/abc",
  "https://127.0.0.1/push/abc",
  "https://169.254.169.254/latest/meta-data",
  "https://my-host.ts.net/push/abc",
  "https://evil.com/web.push.apple.com",
  "https://web.push.apple.com.evil.com/QGuYw2m0vB7xVqS1Lm9a",
  "https://web.push.apple.com:8443/QGuYw2m0vB7xVqS1Lm9a",
  "https://user:pass@web.push.apple.com/QGuYw2m0vB7xVqS1Lm9a",
] as const;

it.each([
  ...ALLOWED_ENDPOINTS.map((url) => ({ url, allowed: true })),
  ...REJECTED_ENDPOINTS.map((url) => ({ url, allowed: false })),
])("推送地址白名单：$url → $allowed，函数与 Schema 结论一致", ({ url, allowed }) => {
  expect({ fn: isAllowedPushEndpointUrl(url), schema: PushEndpointUrlSchema.safeParse(url).success }).toEqual({ fn: allowed, schema: allowed });
});

const OWNER_BEARER_ACCESS = { auth: "bearer", allowedIdentities: ["owner"] };
const FIXED_ALERTS_ROUTES: Readonly<Record<string, readonly [string, string]>> = {
  "alerts.getPushConfig": ["GET", "/alerts/push/config"],
  "alerts.reportPresence": ["POST", "/alerts/presence"],
  "alerts.rotateVapid": ["POST", "/alerts/push/rotate-vapid"],
  "alerts.sendTestPush": ["POST", "/alerts/push/test"],
  "alerts.subscribePush": ["POST", "/alerts/push/subscribe"],
  "alerts.unsubscribePush": ["DELETE", "/alerts/push/subscribe"],
};
const EXPECTED_ROUTE_SIGNATURES = [
  "DELETE /alerts/push/subscribe",
  "GET /alerts/push/config",
  "POST /alerts/opened",
  "POST /alerts/presence",
  "POST /alerts/push/rotate-vapid",
  "POST /alerts/push/subscribe",
  "POST /alerts/push/test",
] as const;

const ProcedureMetaSchema = z.object({
  access: ProcedureAccessSchema,
  cli: z.object({ exposeToAiCli: z.boolean(), exposeToOwnerCli: z.boolean().optional() }).optional(),
});

function listAlertsProcedures() {
  return listContractProcedures(contract).filter((entry) => entry.keyPath.startsWith("alerts."));
}

it("契约里 alerts 恰好七个接口（含 POST /alerts/opened），方法、路径、鉴权照表且新接口不开给 AI", () => {
  const alertsEntries = listAlertsProcedures();
  const routeSignatures = alertsEntries
    .map(({ procedure }) => `${String(procedure["~orpc"].route.method)} ${String(procedure["~orpc"].route.path)}`)
    .sort();
  expect(routeSignatures).toEqual([...EXPECTED_ROUTE_SIGNATURES]);

  for (const [keyPath, expectedRoute] of Object.entries(FIXED_ALERTS_ROUTES)) {
    const found = alertsEntries.find((entry) => entry.keyPath === keyPath);
    expect(found, `保留原有接口名 ${keyPath}`).toBeDefined();
    expect([found?.procedure["~orpc"].route.method, found?.procedure["~orpc"].route.path]).toEqual(expectedRoute);
  }
  for (const { keyPath, procedure } of alertsEntries) {
    const meta = ProcedureMetaSchema.parse(procedure["~orpc"].meta);
    expect(meta.access, keyPath).toEqual(OWNER_BEARER_ACCESS);
    expect(meta.cli?.exposeToAiCli, `${keyPath} 不开给 AI`).toBe(false);
  }
});

const OpenApiDocSchema = z.object({
  info: z.object({ version: z.string() }),
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
});
const OpenApiOperationSchema = z.object({ operationId: z.string().startsWith("alerts."), "x-orca-access": z.unknown() });

it("docs/reference/openapi.json 的版本号和七个 alerts 接口跟契约一致", () => {
  const doc = parseJson(readFileSync(resolve(REPO_ROOT, "docs/reference/openapi.json"), "utf8"), OpenApiDocSchema);
  const expectedFromContract = Object.fromEntries(
    listAlertsProcedures().map(({ keyPath, procedure }) => [
      keyPath,
      {
        route: [procedure["~orpc"].route.method, procedure["~orpc"].route.path],
        access: ProcedureMetaSchema.parse(procedure["~orpc"].meta).access,
      },
    ]),
  );
  const operations = Object.entries(doc.paths).flatMap(([path, methods]) =>
    Object.entries(methods).flatMap(([method, raw]) => {
      const op = OpenApiOperationSchema.safeParse(raw);
      return op.success ? [[op.data.operationId, { route: [method.toUpperCase(), path], access: op.data["x-orca-access"] }] as const] : [];
    }),
  );
  expect(Object.keys(expectedFromContract)).toHaveLength(7);
  expect({ version: doc.info.version, operations: Object.fromEntries(operations) }).toEqual({
    version: computeContractVersion(contract),
    operations: expectedFromContract,
  });
});

it("alerts.rotateVapid 只开给交办人的命令行，不开给 AI", () => {
  expect(contract.alerts.rotateVapid["~orpc"].meta.cli).toEqual({ exposeToAiCli: false, exposeToOwnerCli: true });
});

it("alerts.sendTestPush 找不到设备或订阅时都是 404", () => {
  const { DEVICE_NOT_FOUND, PUSH_SUBSCRIPTION_NOT_FOUND } = contract.alerts.sendTestPush["~orpc"].errorMap;
  expect([DEVICE_NOT_FOUND.status, PUSH_SUBSCRIPTION_NOT_FOUND.status]).toEqual([404, 404]);
});

interface SafeParseLike {
  safeParse(data: unknown): { readonly success: boolean };
}

function isSafeParseLike(val: unknown): val is SafeParseLike {
  return typeof val === "object" && val !== null && typeof Reflect.get(val, "safeParse") === "function";
}

function readSchemaKeys(schema: SafeParseLike): readonly string[] {
  const shape: unknown = Reflect.get(schema, "shape");
  return typeof shape === "object" && shape !== null ? Object.keys(shape) : [];
}

it("POST /alerts/opened 接收 AI 编号、三种落点路名（url / message / pickup）和 Service Worker 版本，严禁带 title 或 body", () => {
  const openedEntry = listAlertsProcedures().find(
    ({ procedure }) => procedure["~orpc"].route.method === "POST" && procedure["~orpc"].route.path === "/alerts/opened",
  );
  expect(openedEntry, "契约中必须定义 POST /alerts/opened").toBeDefined();
  const rawSchema: unknown = openedEntry?.procedure["~orpc"].inputSchema;
  expect(isSafeParseLike(rawSchema)).toBe(true);
  if (!isSafeParseLike(rawSchema)) return;

  const keys = readSchemaKeys(rawSchema);
  expect(keys).toContain("agentId");
  expect(keys, "绝不声明提醒标题字段").not.toContain("title");
  expect(keys, "绝不声明提醒正文字段").not.toContain("body");

  const routeCand = keys.filter((k) => k !== "agentId");
  const pair = routeCand.flatMap((rKey) => routeCand.filter((sKey) => sKey !== rKey).map((sKey) => [rKey, sKey] as const))
    .find(([rKey, sKey]) =>
      rawSchema.safeParse({ agentId: "m1:t1", [rKey]: "url", [sKey]: "0.1.0" }).success &&
      rawSchema.safeParse({ agentId: "m1:t1", [rKey]: "message", [sKey]: "0.1.0" }).success &&
      rawSchema.safeParse({ agentId: "m1:t1", [rKey]: "pickup", [sKey]: "0.1.0" }).success &&
      !rawSchema.safeParse({ agentId: "m1:t1", [rKey]: "bogus_route", [sKey]: "0.1.0" }).success);
  expect(pair, `必须有落点途径（url|message|pickup）与 SW 版本字段，当前字段：${keys.join(",")}`).toBeDefined();
  if (pair === undefined) return;
  const [routeKey, swKey] = pair;
  const validBase = { agentId: "m1:t1", [routeKey]: "pickup", [swKey]: "0.1.0" };
  expect(rawSchema.safeParse({ ...validBase, title: "机密标题" }).success, "拒绝夹带 title").toBe(false);
  expect(rawSchema.safeParse({ ...validBase, body: "机密正文" }).success, "拒绝夹带 body").toBe(false);
  expect(rawSchema.safeParse({ ...validBase, agentId: "bad id" }).success, "校验合法 AgentId").toBe(false);
});

it("alerts.reportPresence 可选携带 Service Worker 版本：旧页面缺省不报错，带了能过，未知字段拒收", () => {
  const rawSchema: unknown = contract.alerts.reportPresence["~orpc"].inputSchema;
  expect(isSafeParseLike(rawSchema)).toBe(true);
  if (!isSafeParseLike(rawSchema)) return;

  expect(rawSchema.safeParse({ visible: true }).success, "旧页面不带 SW 版本不报错").toBe(true);
  const extraKeys = readSchemaKeys(rawSchema).filter((k) => k !== "visible" && k !== "interactedAt");
  const swKey = [...extraKeys, "swVersion", "serviceWorkerVersion"].find(
    (k) => rawSchema.safeParse({ visible: true, [k]: "0.1.0" }).success,
  );
  expect(swKey, "reportPresence 必须支持附带可选的 Service Worker 版本字段").toBeDefined();
  expect(rawSchema.safeParse({ visible: true, title: "不该收" }).success).toBe(false);
});

// 假值按真实订阅的形状拼：p256dh 是 65 字节未压缩 P-256 公钥（首字节 0x04）、auth 是 16 字节，base64url 无填充且末位规范。
const P256DH_KEY = `BA${"orcakey".repeat(12)}A`;
const AUTH_SECRET = `${"authkey".repeat(3)}w`;

it("alerts.subscribePush 的输入接上了同一张地址白名单，clientKind 可不填", () => {
  const { inputSchema } = contract.alerts.subscribePush["~orpc"];
  const accepts = (endpoint: string, extra = {}): boolean | undefined =>
    inputSchema?.safeParse({ endpoint, keys: { p256dh: P256DH_KEY, auth: AUTH_SECRET }, ...extra }).success;
  expect({
    withClientKind: accepts(ALLOWED_ENDPOINTS[0], { clientKind: "mobile" }),
    withoutClientKind: accepts(ALLOWED_ENDPOINTS[2]),
    outsideAllowlist: accepts("https://evil.com/web.push.apple.com"),
  }).toEqual({ withClientKind: true, withoutClientKind: true, outsideAllowlist: false });
});

const BASE_DEVICE = {
  id: "dev:0194b8c2a1f04e7a", name: "Kitchen Phone",
  pairedAt: "2026-12-20T09:00:00.000Z", lastUsedAt: "2026-12-20T10:00:00.000Z",
};
const PUSH_OK = {
  subscribed: true, vapidPublicKeyMatches: true, lastPushStatus: "ok",
  lastPushAt: "2026-12-20T10:00:00.000Z", lastSuccessAt: "2026-12-20T10:00:00.000Z",
  consecutiveFailures: 0, needsReenableAlert: false, staleReminderSuggested: false,
};
const PUSH_EXPIRED = { ...PUSH_OK, subscribed: false, lastPushStatus: "expired", lastPushAt: "2026-12-20T11:00:00.000Z", consecutiveFailures: 1, needsReenableAlert: true };
const PUSH_NEVER = { ...PUSH_OK, subscribed: false, vapidPublicKeyMatches: false, lastPushStatus: null, lastPushAt: null, lastSuccessAt: null };

it("设备摘要不带 push 能过；成功、过期、从没推过三种 push 原样保留，设备列表也收", () => {
  expect(DeviceSummarySchema.parse(BASE_DEVICE).push).toBeUndefined();
  for (const push of [PUSH_OK, PUSH_EXPIRED, PUSH_NEVER]) {
    expect(DeviceSummarySchema.parse({ ...BASE_DEVICE, push }).push).toEqual(push);
  }
  const listed = { serverTime: "2026-12-20T12:00:00.000Z", currentDeviceId: null, devices: [{ ...BASE_DEVICE, push: PUSH_EXPIRED }] };
  expect(ListDevicesOutputSchema.safeParse(listed).success).toBe(true);
});

it.each([
  { label: "缺字段", value: Object.fromEntries(Object.entries(PUSH_OK).filter(([key]) => key !== "needsReenableAlert")) },
  { label: "多字段", value: { ...PUSH_OK, extra: true } },
  { label: "未知状态", value: { ...PUSH_OK, lastPushStatus: "bogus" } },
  { label: "失败次数为负", value: { ...PUSH_OK, consecutiveFailures: -1 } },
  { label: "失败次数是小数", value: { ...PUSH_OK, consecutiveFailures: 1.5 } },
  { label: "坏时间", value: { ...PUSH_OK, lastPushAt: "not-a-time" } },
  { label: "类型不对", value: { ...PUSH_OK, subscribed: "yes" } },
])("设备摘要的 push 结构严格：$label拒收", ({ value: push }) => {
  expect(DeviceSummarySchema.safeParse({ ...BASE_DEVICE, push }).success).toBe(false);
});

const SERVER_TIME = "2026-12-20T10:00:00.000Z";

function alertItem(terminal: string): Record<string, unknown> {
  return {
    agentId: `m1:${terminal}`, agentName: "Claude", provider: "claude_code",
    projectId: "local:m1:0123456789abcdef", projectName: "orca-board",
    status: "waiting", waitingKind: "approval", questionId: `q:${terminal}abcdef12`,
  };
}

const ALERT_TRIGGERED = {
  kind: "alert_triggered", seq: 5, serverTime: SERVER_TIME, tag: "m1:t1", severity: "waiting", waitingKind: "approval",
  merged: false, agentCount: 1, items: [alertItem("t1")], unreadCounts: { total: 1, waiting: 1, error: 0, newReply: 0 },
};
const ALERT_TRIGGERED_MERGED = {
  ...ALERT_TRIGGERED, tag: "m1:t2", merged: true, agentCount: 2,
  items: [alertItem("t1"), alertItem("t2")], unreadCounts: { total: 2, waiting: 2, error: 0, newReply: 0 },
};
const VAPID_ROTATED = { kind: "vapid_rotated", seq: 5, serverTime: SERVER_TIME, vapidPublicKey: P256DH_KEY };
const PUSH_DELIVERY_ALERT = {
  kind: "push_delivery_alert", seq: 5, serverTime: SERVER_TIME,
  deviceId: "dev:0194b8c2a1f04e7a", deviceName: "Kitchen Phone", reason: "consecutive_failures", consecutiveFailures: 3,
};
const ALERT_EVENTS = [
  { label: "单个提醒", value: ALERT_TRIGGERED },
  { label: "合并提醒", value: ALERT_TRIGGERED_MERGED },
  { label: "换钥", value: VAPID_ROTATED },
  { label: "推送连续失败", value: PUSH_DELIVERY_ALERT },
  { label: "推送过期", value: { ...PUSH_DELIVERY_ALERT, reason: "expired", consecutiveFailures: 1 } },
] as const;

it.each(ALERT_EVENTS)("看板事件（$label）能解析，且只在序号等于已应用序号时应用、不推进 durable seq", ({ value: sample }) => {
  const decide = (seq: number, applied: number | null): unknown => shouldApplySegment5BoardEvent(Segment5BoardEventSchema.parse({ ...sample, seq }), applied);
  expect({ same: decide(5, 5), older: decide(4, 5), newer: decide(6, 5), noBase: decide(5, null) }).toEqual({
    same: { apply: true, nextDurableSeq: 5, resync: false },
    older: { apply: false, nextDurableSeq: 5, resync: false },
    newer: { apply: false, nextDurableSeq: 5, resync: true },
    noBase: { apply: false, nextDurableSeq: null, resync: true },
  });
});

it.each([
  { label: "severity 取值之外", value: { ...ALERT_TRIGGERED, severity: "bogus" } },
  { label: "agentCount 小于 1", value: { ...ALERT_TRIGGERED, agentCount: 0 } },
  { label: "merged 不是布尔", value: { ...ALERT_TRIGGERED, merged: "no" } },
  { label: "reason 取值之外", value: { ...PUSH_DELIVERY_ALERT, reason: "bogus" } },
  { label: "失败次数为负", value: { ...PUSH_DELIVERY_ALERT, consecutiveFailures: -1 } },
  { label: "换钥缺公钥", value: { kind: "vapid_rotated", seq: 5, serverTime: SERVER_TIME } },
])("看板事件拒收坏值：$label", ({ value: event }) => {
  expect(Segment5BoardEventSchema.safeParse(event).success).toBe(false);
});

it("目录词表登记 alerts 对应「提醒」，接口清单源码放在 packages/contract/src/alerts/", () => {
  expect(readFileSync(resolve(REPO_ROOT, "tools/layout/vocabulary.ts"), "utf8")).toMatch(/\{\s*name:\s*"alerts",\s*glossaryTerm:\s*"提醒",/u);
  const sources = readdirSync(resolve(REPO_ROOT, "packages/contract/src/alerts")).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  expect(sources.length).toBeGreaterThan(0);
});
